import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { captureGitSnapshot, formatGitSnapshotSection } from "../src/snapshot-packet.js";

const tempDirs: string[] = [];

function createTempGitRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-snapshot-test-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  writeFileSync(path.join(dir, "app.ts"), "export const value = 1;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("snapshot-packet", () => {
  it("returns null for a non-git directory", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-nongit-"));
    tempDirs.push(dir);
    expect(await captureGitSnapshot(dir)).toBeNull();
  });

  it("captures clean and dirty snapshots with deterministic hashes that change on edits", async () => {
    const repo = createTempGitRepo();
    const clean1 = await captureGitSnapshot(repo, { nowMs: 1_000 });
    const clean2 = await captureGitSnapshot(repo, { nowMs: 2_000 });
    expect(clean1).not.toBeNull();
    expect(clean2).not.toBeNull();
    expect(clean1!.metadata.dirty).toBe(false);
    expect(clean1!.metadata.changedFilesCount).toBe(0);
    expect(clean1!.metadata.snapshotHash).toBe(clean2!.metadata.snapshotHash);

    writeFileSync(path.join(repo, "app.ts"), "export const value = 2;\n", "utf8");
    writeFileSync(path.join(repo, "notes.txt"), "unfinished work\n", "utf8");

    const dirty = await captureGitSnapshot(repo, { nowMs: 3_000 });
    expect(dirty).not.toBeNull();
    expect(dirty!.metadata.dirty).toBe(true);
    expect(dirty!.metadata.changedFilesCount).toBe(2);
    expect(dirty!.metadata.snapshotHash).not.toBe(clean1!.metadata.snapshotHash);
    expect(dirty!.untrackedFiles).toEqual(["notes.txt"]);
    expect(dirty!.diffPatch).toContain("export const value = 2;");

    const formatted = formatGitSnapshotSection(dirty!, 1_200);
    expect(Buffer.byteLength(formatted, "utf8")).toBeLessThanOrEqual(1_200);
    expect(formatted).toContain("## Git Working Tree Snapshot");
    expect(formatted).toContain("dirty (2 changed)");
    expect(formatted).toContain("notes.txt");
  });
});
