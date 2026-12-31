import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { UpdateStatus } from "@codexhost/shared-contracts";

export interface ForkUpdaterConfig {
  readonly scriptPath: string;
}

export function loadForkUpdaterConfig(dataDir: string): ForkUpdaterConfig | null {
  const configPath = path.join(dataDir, "fork-updater.json");
  if (!existsSync(configPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as { scriptPath?: unknown };
    if (typeof raw.scriptPath !== "string" || !raw.scriptPath.trim()) return null;
    const scriptPath = path.resolve(raw.scriptPath.trim());
    if (!existsSync(scriptPath)) return null;
    return { scriptPath };
  } catch {
    return null;
  }
}

export function launchForkUpdater(input: {
  readonly scriptPath: string;
  readonly targetVersion: string;
  readonly installation: UpdateStatus["installation"];
  readonly stateDirectory: string;
  readonly dataDir: string;
  readonly now: () => number;
}): { readonly status: UpdateStatus; readonly statusPath: string } {
  mkdirSync(input.stateDirectory, { recursive: true });
  const statusPath = path.join(input.stateDirectory, `fork-update-${input.now()}.json`);
  const logPath = path.join(input.dataDir, "fork-updater.log");
  const status: UpdateStatus = {
    version: input.targetVersion,
    installation: input.installation,
    phase: "downloading",
    updatedAt: input.now(),
    error: null,
  };
  writeFileSync(statusPath, JSON.stringify(status, null, 2), "utf8");

  const logFd = openSync(logPath, "a");
  try {
    const child = spawn(
      "bash",
      [input.scriptPath, `v${input.targetVersion}`, "--status-file", statusPath],
      {
        detached: true,
        stdio: ["ignore", logFd, logFd],
      },
    );
    child.unref();
  } finally {
    closeSync(logFd);
  }

  return { status, statusPath };
}
