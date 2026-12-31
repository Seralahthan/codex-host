import { execFile } from "node:child_process";

import type { ReviewCheckResult } from "@codexhost/shared-contracts";

const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TAIL_CHARS = 8_192;

function tailText(text: string, maxChars = MAX_OUTPUT_TAIL_CHARS): string {
  if (text.length <= maxChars) return text;
  return `…[truncated]\n${text.slice(-maxChars)}`;
}

export interface RunCheckOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Executes a single verification shell command directly inside `cwd` on behalf of the harness
 * (never trusting self-reported agent test claims).
 */
export async function runReviewGateCheck(
  cwd: string,
  command: string,
  options: RunCheckOptions = {},
): Promise<ReviewCheckResult> {
  const startedAtMs = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command];

  return await new Promise<ReviewCheckResult>((resolve) => {
    execFile(
      shell,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        const durationMs = Math.max(0, Date.now() - startedAtMs);
        const exitCode =
          error === null
            ? 0
            : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
              ? ((error as unknown as { code: number }).code ?? 1)
              : 1;
        resolve({
          command,
          exitCode,
          passed: exitCode === 0,
          stdoutTail: tailText(String(stdout ?? "")),
          stderrTail: tailText(String(stderr ?? "") || (error ? error.message : "")),
          durationMs,
        });
      },
    );
  });
}

/**
 * Executes all configured verification commands sequentially in `cwd`.
 */
export async function runReviewGateChecks(
  cwd: string,
  commands: readonly string[],
  options: RunCheckOptions = {},
): Promise<{ readonly results: ReviewCheckResult[]; readonly allPassed: boolean }> {
  const results: ReviewCheckResult[] = [];
  for (const command of commands) {
    if (options.signal?.aborted) break;
    const result = await runReviewGateCheck(cwd, command, options);
    results.push(result);
  }
  return {
    results,
    allPassed: results.every((r) => r.passed),
  };
}
