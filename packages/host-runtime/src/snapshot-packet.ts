import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type { GitSnapshotMetadata } from "@codexhost/shared-contracts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_PATCH_BYTES = 2_400;
const DEFAULT_MAX_SECTION_BYTES = 3_200;
const MAX_UNTRACKED_HASH_FILES = 64;
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;

export interface GitSnapshotPacket {
  metadata: GitSnapshotMetadata;
  cwd: string;
  diffStat: string;
  diffPatch: string;
  diffTruncated: boolean;
  untrackedFiles: string[];
}

export interface CaptureGitSnapshotOptions {
  maxPatchBytes?: number;
  nowMs?: number;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  } catch {
    return null;
  }
}

function cutStartUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

function parsePorcelainStatus(porcelain: string): {
  changedFilesCount: number;
  untrackedFiles: string[];
} {
  const lines = porcelain
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  const untrackedFiles: string[] = [];
  for (const line of lines) {
    if (line.startsWith("?? ")) {
      const filePath = line.slice(3).trim();
      if (filePath.length > 0) untrackedFiles.push(filePath);
    }
  }
  return { changedFilesCount: lines.length, untrackedFiles };
}

async function hashUntrackedFiles(
  cwd: string,
  untrackedFiles: readonly string[],
  hasher: ReturnType<typeof createHash>,
): Promise<void> {
  const sorted = [...untrackedFiles].sort().slice(0, MAX_UNTRACKED_HASH_FILES);
  for (const relPath of sorted) {
    hasher.update(`untracked:${relPath}\0`);
    const absPath = path.resolve(cwd, relPath);
    try {
      const info = await stat(absPath);
      if (!info.isFile()) {
        hasher.update("non-file\0");
        continue;
      }
      hasher.update(`size:${info.size}\0`);
      if (info.size <= MAX_UNTRACKED_FILE_BYTES) {
        const content = await readFile(absPath);
        hasher.update(content);
      } else {
        hasher.update(`mtime:${Math.trunc(info.mtimeMs)}\0`);
      }
      hasher.update("\0");
    } catch {
      hasher.update("unreadable\0");
    }
  }
}

/**
 * Captures a deterministic local Git working-tree snapshot (`baseCommit`, `snapshotHash`,
 * `diffStat`, bounded `diffPatch`, and untracked files). Returns `null` when `cwd` is not
 * inside a Git work tree.
 */
export async function captureGitSnapshot(
  cwd: string,
  options: CaptureGitSnapshotOptions = {},
): Promise<GitSnapshotPacket | null> {
  if (!cwd || cwd.trim().length === 0) return null;
  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside?.trim() !== "true") return null;

  const headRaw = await runGit(cwd, ["rev-parse", "HEAD"]);
  const baseCommit = headRaw?.trim() || "UNBORN";
  const hasHead = baseCommit !== "UNBORN";

  const porcelain = (await runGit(cwd, ["status", "--porcelain=v1", "-uall"])) ?? "";
  const { changedFilesCount, untrackedFiles } = parsePorcelainStatus(porcelain);
  const dirty = changedFilesCount > 0;

  const diffStatRaw =
    (await runGit(cwd, hasHead ? ["diff", "HEAD", "--stat"] : ["diff", "--stat"])) ?? "";
  const fullDiffRaw = (await runGit(cwd, hasHead ? ["diff", "HEAD"] : ["diff"])) ?? "";

  const hasher = createHash("sha256");
  hasher.update(`base:${baseCommit}\0`);
  hasher.update(`status:${porcelain}\0`);
  hasher.update(`diff:${fullDiffRaw}\0`);
  if (untrackedFiles.length > 0) {
    await hashUntrackedFiles(cwd, untrackedFiles, hasher);
  }
  const snapshotHash = hasher.digest("hex");

  const maxPatchBytes = Math.max(0, options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES);
  const patchCut = cutStartUtf8(fullDiffRaw.trim(), maxPatchBytes);

  return {
    cwd,
    diffStat: diffStatRaw.trim(),
    diffPatch: patchCut.text,
    diffTruncated: patchCut.truncated,
    untrackedFiles,
    metadata: {
      baseCommit,
      snapshotHash,
      dirty,
      changedFilesCount,
      capturedAtMs: Math.max(0, Math.trunc(options.nowMs ?? Date.now())),
    },
  };
}

/**
 * Formats a `GitSnapshotPacket` into a bounded Markdown section suitable for embedding
 * inside `<handoff_context>`.
 */
export function formatGitSnapshotSection(
  snapshot: GitSnapshotPacket,
  maxBytes = DEFAULT_MAX_SECTION_BYTES,
): string {
  const { metadata, diffStat, diffPatch, diffTruncated, untrackedFiles } = snapshot;
  const shortCommit =
    metadata.baseCommit === "UNBORN" ? "UNBORN" : metadata.baseCommit.slice(0, 12);
  const shortHash = metadata.snapshotHash.slice(0, 16);
  const lines: string[] = [
    "## Git Working Tree Snapshot",
    `- Base commit: ${shortCommit}`,
    `- Snapshot hash: ${shortHash}`,
    `- Working tree: ${metadata.dirty ? `dirty (${metadata.changedFilesCount} changed)` : "clean"}`,
  ];

  if (untrackedFiles.length > 0) {
    const shown = untrackedFiles.slice(0, 10);
    const extra =
      untrackedFiles.length > shown.length
        ? ` (+${untrackedFiles.length - shown.length} more)`
        : "";
    lines.push(`- Untracked files: ${shown.join(", ")}${extra}`);
  }

  let body = lines.join("\n");
  if (diffStat.length > 0) {
    body += `\n\n### Diff Stat\n\`\`\`text\n${diffStat}\n\`\`\``;
  }
  if (diffPatch.length > 0) {
    const notice = diffTruncated ? "\n... [diff truncated]" : "";
    body += `\n\n### Diff Patch\n\`\`\`diff\n${diffPatch}${notice}\n\`\`\``;
  }

  if (Buffer.byteLength(body, "utf8") <= maxBytes) return body;
  const suffix = "\n... [snapshot truncated]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  return `${cutStartUtf8(body, budget).text}${suffix}`;
}
