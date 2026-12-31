import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { harnessIdSchema, hostThreadIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReviewGateOrchestrator } from "../src/review-gate.js";
import type { GitSnapshotPacket } from "../src/snapshot-packet.js";

const CLAUDE_ID = harnessIdSchema.parse("claude-code");
const AGY_ID = harnessIdSchema.parse("antigravity");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeSnapshot(hash: string): GitSnapshotPacket {
  return {
    cwd: "/tmp/fake-repo",
    diffStat: "src/app.ts | 4 ++--",
    diffPatch: "+export const ok = true;",
    diffTruncated: false,
    untrackedFiles: [],
    metadata: {
      baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      snapshotHash: hash,
      dirty: true,
      changedFilesCount: 1,
      capturedAtMs: 1_000,
    },
  };
}

describe("ReviewGateOrchestrator", () => {
  it("runs worker -> harness checks -> fresh read-only reviewer -> fix round -> approved -> human accept", async () => {
    const storageDir = mkdtempSync(path.join(os.tmpdir(), "codexhost-rg-test-"));
    tempDirs.push(storageDir);

    const workerCalls: Array<{
      round: number;
      existingThreadId?: string | undefined;
      prompt: string;
    }> = [];
    const reviewerCalls: Array<{ round: number; permissionModeId: string }> = [];
    let currentHash = "hash-round-1";

    const orchestrator = new ReviewGateOrchestrator({
      storageDir,
      captureSnapshot: async () => makeSnapshot(currentHash),
      runChecks: async () => ({
        allPassed: true,
        results: [
          {
            command: "npm test",
            exitCode: 0,
            passed: true,
            stdoutTail: "13 pass",
            stderrTail: "",
            durationMs: 120,
          },
        ],
      }),
      runWorkerTurn: async (input) => {
        workerCalls.push({
          round: input.round,
          existingThreadId: input.existingThreadId,
          prompt: input.prompt,
        });
        if (input.round === 2) currentHash = "hash-round-2";
        return {
          threadId: hostThreadIdSchema.parse("worker-thread-1"),
          assistantText: `Completed round ${input.round}`,
        };
      },
      runReviewerTurn: async (input) => {
        reviewerCalls.push({ round: input.round, permissionModeId: input.permissionModeId });
        if (input.round === 1) {
          return {
            threadId: hostThreadIdSchema.parse("reviewer-fresh-1"),
            assistantText: [
              "Found one P1 issue:",
              "```json",
              JSON.stringify({
                decision: "CHANGES_REQUESTED",
                summary: "Null config throws TypeError instead of RangeError",
                findings: [
                  {
                    severity: "P1",
                    file: "src/rateLimiter.mjs",
                    line: 9,
                    summary: "Unguarded destructuring on null config",
                    evidence: "createTokenBucket(null) throws TypeError",
                  },
                ],
              }),
              "```",
            ].join("\n"),
          };
        }
        return {
          threadId: hostThreadIdSchema.parse("reviewer-fresh-2"),
          assistantText: JSON.stringify({
            decision: "APPROVED",
            summary: "All findings fixed and tests pass.",
            findings: [],
          }),
        };
      },
    });

    const started = await orchestrator.startRun({
      workspacePath: "/tmp/fake-repo",
      goal: "Implement token bucket rate limiter",
      workerHarnessId: CLAUDE_ID,
      reviewerHarnessId: AGY_ID,
      checkCommands: ["npm test"],
      maxRounds: 2,
    });

    const finished = await orchestrator.waitForRun(started.runId);
    expect(finished?.phase).toBe("human_gate");
    expect(finished?.rounds).toHaveLength(2);
    expect(finished?.rounds[0]?.verdict?.decision).toBe("CHANGES_REQUESTED");
    expect(finished?.rounds[1]?.verdict?.decision).toBe("APPROVED");

    // Worker resumed same thread in round 2; reviewer got read-only "plan" mode on both fresh rounds
    expect(workerCalls[0]?.existingThreadId).toBeUndefined();
    expect(workerCalls[1]?.existingThreadId).toBe("worker-thread-1");
    expect(workerCalls[1]?.prompt).toContain("Unguarded destructuring on null config");
    expect(reviewerCalls).toEqual([
      { round: 1, permissionModeId: "plan" },
      { round: 2, permissionModeId: "plan" },
    ]);

    // Human accepts
    const accepted = await orchestrator.decide(started.runId, "accept", "Looks great");
    expect(accepted.phase).toBe("accepted");
    expect(accepted.humanDecision).toBe("accept");

    // JSONL event log and Markdown report were persisted
    const logLines = readFileSync(accepted.logPath!, "utf8").trim().split("\n");
    expect(logLines.length).toBeGreaterThan(5);
    const report = readFileSync(accepted.reportPath!, "utf8");
    expect(report).toContain("# Review Gate Report");
    expect(report).toContain("APPROVED");
  });

  it("loops back to worker when harness checks fail without calling the reviewer", async () => {
    const storageDir = mkdtempSync(path.join(os.tmpdir(), "codexhost-rg-checks-"));
    tempDirs.push(storageDir);

    const reviewerSpy = vi.fn();
    let checkAttempt = 0;

    const orchestrator = new ReviewGateOrchestrator({
      storageDir,
      captureSnapshot: async () => makeSnapshot("hash-fixed"),
      runChecks: async () => {
        checkAttempt += 1;
        if (checkAttempt === 1) {
          return {
            allPassed: false,
            results: [
              {
                command: "npm test",
                exitCode: 1,
                passed: false,
                stdoutTail: "",
                stderrTail: "AssertionError: expected 2 to equal 3",
                durationMs: 45,
              },
            ],
          };
        }
        return {
          allPassed: true,
          results: [
            {
              command: "npm test",
              exitCode: 0,
              passed: true,
              stdoutTail: "ok",
              stderrTail: "",
              durationMs: 40,
            },
          ],
        };
      },
      runWorkerTurn: async () => ({
        threadId: hostThreadIdSchema.parse("worker-1"),
        assistantText: "fixed",
      }),
      runReviewerTurn: async (input) => {
        reviewerSpy(input.round);
        return {
          threadId: hostThreadIdSchema.parse("reviewer-2"),
          assistantText: JSON.stringify({ decision: "APPROVED", summary: "Clean.", findings: [] }),
        };
      },
    });

    const started = await orchestrator.startRun({
      workspacePath: "/tmp/fake-repo",
      goal: "Fix failing test",
      workerHarnessId: CLAUDE_ID,
      reviewerHarnessId: AGY_ID,
      checkCommands: ["npm test"],
      maxRounds: 2,
    });

    const finished = await orchestrator.waitForRun(started.runId);
    expect(finished?.phase).toBe("human_gate");
    expect(finished?.rounds[0]?.allChecksPassed).toBe(false);
    expect(finished?.rounds[0]?.verdict).toBeUndefined();
    expect(reviewerSpy).toHaveBeenCalledTimes(1);
    expect(reviewerSpy).toHaveBeenCalledWith(2);
  });

  it("voids APPROVED verdict as STALE_SNAPSHOT if files change on disk during review", async () => {
    const storageDir = mkdtempSync(path.join(os.tmpdir(), "codexhost-rg-stale-"));
    tempDirs.push(storageDir);

    let captureCall = 0;
    const orchestrator = new ReviewGateOrchestrator({
      storageDir,
      captureSnapshot: async () => {
        captureCall += 1;
        return makeSnapshot(captureCall === 1 ? "hash-before" : "hash-mutated-out-of-band");
      },
      runChecks: async () => ({ allPassed: true, results: [] }),
      runWorkerTurn: async () => ({
        threadId: hostThreadIdSchema.parse("worker-1"),
        assistantText: "done",
      }),
      runReviewerTurn: async () => ({
        threadId: hostThreadIdSchema.parse("reviewer-1"),
        assistantText: JSON.stringify({ decision: "APPROVED", summary: "LGTM", findings: [] }),
      }),
    });

    const started = await orchestrator.startRun({
      workspacePath: "/tmp/fake-repo",
      goal: "Test stale snapshot",
      workerHarnessId: CLAUDE_ID,
      reviewerHarnessId: AGY_ID,
      checkCommands: [],
      maxRounds: 2,
    });

    const finished = await orchestrator.waitForRun(started.runId);
    expect(finished?.phase).toBe("human_gate");
    expect(finished?.rounds[0]?.verdict?.decision).toBe("STALE_SNAPSHOT");
    expect(finished?.rounds[0]?.verdict?.verifiedSnapshotHash).toBe("hash-mutated-out-of-band");
  });

  it("flags findings missing file or evidence as low-signal and does not auto-trigger another fix round", async () => {
    const storageDir = mkdtempSync(path.join(os.tmpdir(), "codexhost-rg-lowsig-"));
    tempDirs.push(storageDir);

    const workerSpy = vi.fn();
    const orchestrator = new ReviewGateOrchestrator({
      storageDir,
      captureSnapshot: async () => makeSnapshot("hash-1"),
      runChecks: async () => ({ allPassed: true, results: [] }),
      runWorkerTurn: async (input) => {
        workerSpy(input.round);
        return {
          threadId: hostThreadIdSchema.parse("worker-1"),
          assistantText: "done",
        };
      },
      runReviewerTurn: async () => ({
        threadId: hostThreadIdSchema.parse("reviewer-1"),
        assistantText: JSON.stringify({
          decision: "CHANGES_REQUESTED",
          summary: "Code feels messy",
          findings: [{ severity: "P2", summary: "Refactor this please" }],
        }),
      }),
    });

    const started = await orchestrator.startRun({
      workspacePath: "/tmp/fake-repo",
      goal: "Test low-signal guard",
      workerHarnessId: CLAUDE_ID,
      reviewerHarnessId: AGY_ID,
      checkCommands: [],
      maxRounds: 3,
    });

    const finished = await orchestrator.waitForRun(started.runId);
    expect(finished?.phase).toBe("human_gate");
    expect(workerSpy).toHaveBeenCalledTimes(1);
    expect(finished?.rounds[0]?.verdict?.findings).toHaveLength(0);
    expect(finished?.rounds[0]?.verdict?.lowSignalFindings).toHaveLength(1);
  });
});
