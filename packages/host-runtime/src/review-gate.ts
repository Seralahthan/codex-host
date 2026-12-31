import { randomUUID } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  reviewGateStartParamsSchema,
  type HarnessId,
  type HarnessThinkingOptionId,
  type HostThreadId,
  type ReviewCheckResult,
  type ReviewFinding,
  type ReviewGatePhase,
  type ReviewGateRoundRecord,
  type ReviewGateRun,
  type ReviewGateStartParams,
  type ReviewVerdict,
} from "@codexhost/shared-contracts";

import { runReviewGateChecks } from "./review-gate-checks.js";
import { parseReviewerVerdict } from "./review-gate-verdict.js";
import { captureGitSnapshot, type GitSnapshotPacket } from "./snapshot-packet.js";

export interface ReviewGateWorkerTurnInput {
  readonly runId: string;
  readonly round: number;
  readonly workspacePath: string;
  readonly harnessId: HarnessId;
  readonly model?: string | undefined;
  readonly thinkingOptionId?: HarnessThinkingOptionId | undefined;
  readonly existingThreadId?: HostThreadId | undefined;
  readonly prompt: string;
  readonly onThreadReady?: (threadId: HostThreadId) => void;
}

export interface ReviewGateWorkerTurnOutput {
  readonly threadId: HostThreadId;
  readonly assistantText: string;
}

export interface ReviewGateReviewerTurnInput {
  readonly runId: string;
  readonly round: number;
  readonly workspacePath: string;
  readonly harnessId: HarnessId;
  readonly model?: string | undefined;
  readonly thinkingOptionId?: HarnessThinkingOptionId | undefined;
  /** Enforced read-only permission mode so the reviewer cannot mutate the worker's tree. */
  readonly permissionModeId: "plan";
  readonly prompt: string;
  readonly onThreadReady?: (threadId: HostThreadId) => void;
}

export interface ReviewGateReviewerTurnOutput {
  readonly threadId: HostThreadId;
  readonly assistantText: string;
}

export interface ReviewGateOrchestratorOptions {
  /** Directory outside the user's git repo where JSONL logs and Markdown reports are persisted. */
  readonly storageDir: string;
  readonly runWorkerTurn: (input: ReviewGateWorkerTurnInput) => Promise<ReviewGateWorkerTurnOutput>;
  readonly runReviewerTurn: (
    input: ReviewGateReviewerTurnInput,
  ) => Promise<ReviewGateReviewerTurnOutput>;
  readonly captureSnapshot?: (cwd: string) => Promise<GitSnapshotPacket | null>;
  readonly runChecks?: (
    cwd: string,
    commands: readonly string[],
    options?: { signal?: AbortSignal | undefined },
  ) => Promise<{ readonly results: ReviewCheckResult[]; readonly allPassed: boolean }>;
  readonly onRunUpdated?: (run: ReviewGateRun) => void;
  readonly onRunFinalized?: (run: ReviewGateRun) => Promise<void> | void;
  readonly nowMs?: () => number;
}

function buildWorkerFixPrompt(
  goal: string,
  round: number,
  failedChecks: readonly ReviewCheckResult[],
  findings: readonly ReviewFinding[],
): string {
  const parts: string[] = [
    `Review Gate Fix Round ${round}. Original goal:\n${goal}`,
    "Address every issue below in the current workspace, then stop so the harness can re-run verification checks.",
  ];
  if (failedChecks.length > 0) {
    parts.push(
      "### Harness Verification Failures\n" +
        failedChecks
          .map(
            (c) =>
              `- Command: \`${c.command}\` (exit ${c.exitCode})\n  stderr:\n  \`\`\`\n  ${c.stderrTail || "(empty)"}\n  \`\`\`\n  stdout:\n  \`\`\`\n  ${c.stdoutTail || "(empty)"}\n  \`\`\``,
          )
          .join("\n"),
    );
  }
  if (findings.length > 0) {
    parts.push(
      "### Independent Reviewer Findings (Actionable)\n" +
        findings
          .map(
            (f, idx) =>
              `${idx + 1}. [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} — ${f.summary}\n   Evidence: ${f.evidence}`,
          )
          .join("\n"),
    );
  }
  return parts.join("\n\n");
}

function buildReviewerPrompt(
  goal: string,
  round: number,
  snapshot: GitSnapshotPacket | null,
  checks: readonly ReviewCheckResult[],
): string {
  const checkSummary =
    checks.length === 0
      ? "No verification commands were configured."
      : checks
          .map(
            (c) =>
              `- \`${c.command}\`: exit ${c.exitCode} (${c.durationMs}ms)${c.passed ? " PASS" : " FAIL"}`,
          )
          .join("\n");

  const snapshotBlock = snapshot
    ? [
        `Base commit: ${snapshot.metadata.baseCommit}`,
        `Snapshot hash: ${snapshot.metadata.snapshotHash}`,
        `Changed files: ${snapshot.metadata.changedFilesCount} (dirty=${snapshot.metadata.dirty})`,
        snapshot.untrackedFiles.length > 0
          ? `Untracked files: ${snapshot.untrackedFiles.join(", ")}`
          : "",
        snapshot.diffStat ? `Diff stat:\n${snapshot.diffStat}` : "",
        snapshot.diffPatch ? `Diff patch:\n\`\`\`diff\n${snapshot.diffPatch}\n\`\`\`` : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "Workspace is not a Git repository (no snapshot diff available).";

  return [
    `You are an independent, READ-ONLY code reviewer (Round ${round}). Do NOT edit or create any files.`,
    `### Original Goal\n${goal}`,
    `### Harness-Verified Check Results\n${checkSummary}`,
    `### Working Tree Snapshot\n${snapshotBlock}`,
    `### Required Output Format\nRespond with a single fenced \`\`\`json block matching:\n\`\`\`json\n{\n  "decision": "APPROVED" | "CHANGES_REQUESTED",\n  "summary": "Concise review summary",\n  "findings": [\n    {\n      "severity": "P0" | "P1" | "P2" | "P3",\n      "file": "relative/path.ts",\n      "line": 42,\n      "summary": "Concrete defect description",\n      "evidence": "Exact code defect or failing behavior"\n    }\n  ]\n}\n\`\`\`\nEvery finding MUST include a non-empty \`file\` and \`evidence\`; findings without concrete evidence will be ignored as low-signal.`,
  ].join("\n\n");
}

function renderMarkdownReport(run: ReviewGateRun): string {
  const lines: string[] = [
    `# Review Gate Report — \`${run.runId}\``,
    "",
    `- **Status**: \`${run.phase}\``,
    `- **Workspace**: \`${run.config.workspacePath}\``,
    `- **Worker**: \`${run.config.workerHarnessId}\` → **Reviewer**: \`${run.config.reviewerHarnessId}\``,
    `- **Max rounds**: ${run.config.maxRounds}`,
    `- **Goal**: ${run.config.goal}`,
    ...(run.humanDecision
      ? [
          `- **Human decision**: \`${run.humanDecision}\`${run.humanNote ? ` (${run.humanNote})` : ""}`,
        ]
      : []),
    ...(run.error ? [`- **Error**: ${run.error}`] : []),
    "",
  ];

  for (const round of run.rounds) {
    lines.push(`## Round ${round.round}`);
    if (round.snapshot) {
      lines.push(
        `- **Snapshot**: \`${round.snapshot.snapshotHash.slice(0, 12)}\` (base \`${round.snapshot.baseCommit.slice(0, 8)}\`, dirty=${round.snapshot.dirty}, changed=${round.snapshot.changedFilesCount})`,
      );
    }
    if (round.checks.length > 0) {
      lines.push("### Harness Checks");
      for (const c of round.checks) {
        lines.push(`- \`${c.command}\` → exit **${c.exitCode}** (${c.durationMs}ms)`);
      }
    }
    if (round.verdict) {
      lines.push(`### Reviewer Verdict: \`${round.verdict.decision}\``);
      lines.push(round.verdict.summary);
      if (round.verdict.findings.length > 0) {
        lines.push("#### Actionable Findings");
        for (const f of round.verdict.findings) {
          lines.push(
            `- **[${f.severity}]** \`${f.file}${f.line ? `:${f.line}` : ""}\` — ${f.summary} *(evidence: ${f.evidence})*`,
          );
        }
      }
      if (round.verdict.lowSignalFindings.length > 0) {
        lines.push("#### Low-Signal Findings (Did Not Trigger Loop)");
        for (const lf of round.verdict.lowSignalFindings) {
          lines.push(`- ${lf.summary} *(${lf.reason})*`);
        }
      }
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

export class ReviewGateOrchestrator {
  readonly #storageDir: string;
  readonly #runWorkerTurn: ReviewGateOrchestratorOptions["runWorkerTurn"];
  readonly #runReviewerTurn: ReviewGateOrchestratorOptions["runReviewerTurn"];
  readonly #captureSnapshot: (cwd: string) => Promise<GitSnapshotPacket | null>;
  readonly #runChecks: NonNullable<ReviewGateOrchestratorOptions["runChecks"]>;
  readonly #onRunUpdated?: ReviewGateOrchestratorOptions["onRunUpdated"];
  readonly #onRunFinalized?: ReviewGateOrchestratorOptions["onRunFinalized"];
  readonly #nowMs: () => number;
  readonly #runs = new Map<string, ReviewGateRun>();
  readonly #abortControllers = new Map<string, AbortController>();
  readonly #activePromises = new Map<string, Promise<ReviewGateRun>>();

  constructor(options: ReviewGateOrchestratorOptions) {
    this.#storageDir = options.storageDir;
    this.#runWorkerTurn = options.runWorkerTurn;
    this.#runReviewerTurn = options.runReviewerTurn;
    this.#captureSnapshot = options.captureSnapshot ?? ((cwd) => captureGitSnapshot(cwd));
    this.#runChecks =
      options.runChecks ?? ((cwd, commands, opts) => runReviewGateChecks(cwd, commands, opts));
    this.#onRunUpdated = options.onRunUpdated;
    this.#onRunFinalized = options.onRunFinalized;
    this.#nowMs = options.nowMs ?? (() => Date.now());
  }

  getRun(runId: string): ReviewGateRun | null {
    const run = this.#runs.get(runId);
    return run ? structuredClone(run) : null;
  }

  listRuns(): ReviewGateRun[] {
    return [...this.#runs.values()]
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .map((run) => structuredClone(run));
  }

  async waitForRun(runId: string): Promise<ReviewGateRun | null> {
    const active = this.#activePromises.get(runId);
    if (active) await active;
    return this.getRun(runId);
  }

  async startRun(rawParams: ReviewGateStartParams): Promise<ReviewGateRun> {
    const config = reviewGateStartParamsSchema.parse(rawParams);
    const runId = `rg-${randomUUID().slice(0, 12)}`;
    const now = this.#nowMs();
    await mkdir(this.#storageDir, { recursive: true });
    const logPath = path.join(this.#storageDir, `${runId}.jsonl`);
    const reportPath = path.join(this.#storageDir, `${runId}.md`);

    const run: ReviewGateRun = {
      runId,
      phase: "worker_run",
      config,
      currentRound: 1,
      ...(config.workerThreadId ? { workerThreadId: config.workerThreadId } : {}),
      rounds: [],
      logPath,
      reportPath,
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.#runs.set(runId, run);
    const controller = new AbortController();
    this.#abortControllers.set(runId, controller);

    await this.#appendEvent(run, "run_started", { config });
    this.#emit(run);

    const execution = this.#executeStateMachine(run, controller.signal).finally(() => {
      this.#abortControllers.delete(runId);
      this.#activePromises.delete(runId);
    });
    this.#activePromises.set(runId, execution);
    return structuredClone(run);
  }

  async decide(
    runId: string,
    decision: "accept" | "reject",
    note?: string,
  ): Promise<ReviewGateRun> {
    const run = this.#runs.get(runId);
    if (!run) throw new Error(`Review Gate run not found: ${runId}`);
    if (run.phase !== "human_gate") {
      throw new Error(`Review Gate run ${runId} is in phase "${run.phase}", not "human_gate"`);
    }
    run.humanDecision = decision;
    if (note?.trim()) run.humanNote = note.trim();
    run.phase = decision === "accept" ? "accepted" : "rejected";
    run.updatedAtMs = this.#nowMs();
    await this.#appendEvent(run, "human_decision", { decision, note: run.humanNote });
    await this.#writeReport(run);
    this.#emit(run);
    try {
      await this.#onRunFinalized?.(structuredClone(run));
    } catch {
      // Best-effort cleanup of temporary review-gate threads.
    }
    return structuredClone(run);
  }

  async cancel(runId: string): Promise<ReviewGateRun> {
    const run = this.#runs.get(runId);
    if (!run) throw new Error(`Review Gate run not found: ${runId}`);
    this.#abortControllers.get(runId)?.abort();
    if (run.phase !== "accepted" && run.phase !== "rejected" && run.phase !== "cancelled") {
      run.phase = "cancelled";
      run.updatedAtMs = this.#nowMs();
      await this.#appendEvent(run, "run_cancelled", {});
      await this.#writeReport(run);
      this.#emit(run);
      try {
        await this.#onRunFinalized?.(structuredClone(run));
      } catch {
        // Best-effort cleanup of temporary review-gate threads.
      }
    }
    return structuredClone(run);
  }

  async #executeStateMachine(run: ReviewGateRun, signal: AbortSignal): Promise<ReviewGateRun> {
    const { config } = run;
    try {
      let nextWorkerPrompt = config.goal;

      for (let round = 1; round <= config.maxRounds; round += 1) {
        if (signal.aborted) return run;
        run.currentRound = round;
        const roundRecord: ReviewGateRoundRecord = {
          round,
          checks: [],
          allChecksPassed: false,
          startedAtMs: this.#nowMs(),
        };
        run.rounds.push(roundRecord);

        // 1. WorkerRun / WorkerFix
        await this.#transition(run, round === 1 ? "worker_run" : "worker_fix", { round });
        const workerOut = await this.#runWorkerTurn({
          runId: run.runId,
          round,
          workspacePath: config.workspacePath,
          harnessId: config.workerHarnessId,
          model: config.workerModel,
          thinkingOptionId: config.workerThinkingOptionId,
          existingThreadId: run.workerThreadId,
          prompt: nextWorkerPrompt,
          onThreadReady: (threadId) => {
            if (run.workerThreadId !== threadId) {
              run.workerThreadId = threadId;
              run.updatedAtMs = this.#nowMs();
              this.#emit(run);
            }
          },
        });
        run.workerThreadId = workerOut.threadId;
        if (signal.aborted) return run;

        // 2. HarnessChecks (executed directly by the harness, never self-reported)
        await this.#transition(run, "harness_checks", {
          round,
          commands: config.checkCommands,
        });
        const checkOutcome = await this.#runChecks(config.workspacePath, config.checkCommands, {
          signal,
        });
        roundRecord.checks = checkOutcome.results;
        roundRecord.allChecksPassed = checkOutcome.allPassed;
        await this.#appendEvent(run, "checks_completed", {
          round,
          allPassed: checkOutcome.allPassed,
          results: checkOutcome.results.map((r) => ({
            command: r.command,
            exitCode: r.exitCode,
            durationMs: r.durationMs,
          })),
        });
        if (signal.aborted) return run;

        if (!checkOutcome.allPassed) {
          roundRecord.completedAtMs = this.#nowMs();
          if (round < config.maxRounds) {
            nextWorkerPrompt = buildWorkerFixPrompt(
              config.goal,
              round + 1,
              checkOutcome.results.filter((c) => !c.passed),
              [],
            );
            continue;
          }
          await this.#transition(run, "human_gate", {
            reason: "max_rounds_reached_with_failing_checks",
          });
          await this.#writeReport(run);
          return run;
        }

        // 3. Capture deterministic Git SnapshotPacket before invoking fresh read-only reviewer
        const beforeSnapshot = await this.#captureSnapshot(config.workspacePath);
        if (beforeSnapshot) {
          roundRecord.snapshot = beforeSnapshot.metadata;
        }
        const expectedHash = beforeSnapshot?.metadata.snapshotHash ?? `non-git-${round}`;

        // 4. ReviewerRun (ALWAYS fresh session, read-only "plan" permission mode)
        await this.#transition(run, "reviewer_run", {
          round,
          snapshotHash: expectedHash,
        });
        const reviewerOut = await this.#runReviewerTurn({
          runId: run.runId,
          round,
          workspacePath: config.workspacePath,
          harnessId: config.reviewerHarnessId,
          model: config.reviewerModel,
          thinkingOptionId: config.reviewerThinkingOptionId,
          permissionModeId: "plan",
          prompt: buildReviewerPrompt(config.goal, round, beforeSnapshot, checkOutcome.results),
          onThreadReady: (threadId) => {
            if (roundRecord.reviewerThreadId !== threadId) {
              roundRecord.reviewerThreadId = threadId;
              run.updatedAtMs = this.#nowMs();
              this.#emit(run);
            }
          },
        });
        roundRecord.reviewerThreadId = reviewerOut.threadId;
        if (signal.aborted) return run;

        // 5. VerdictCheck + Snapshot Integrity Re-Hash
        await this.#transition(run, "verdict_check", { round });
        let verdict: ReviewVerdict = parseReviewerVerdict(reviewerOut.assistantText, expectedHash);
        const afterSnapshot = await this.#captureSnapshot(config.workspacePath);
        const afterHash = afterSnapshot?.metadata.snapshotHash ?? expectedHash;

        if (beforeSnapshot && afterSnapshot && afterHash !== expectedHash) {
          verdict = {
            ...verdict,
            decision: "STALE_SNAPSHOT",
            summary: `Snapshot changed during review (${expectedHash.slice(0, 12)} -> ${afterHash.slice(0, 12)}); verdict voided.`,
            verifiedSnapshotHash: afterHash,
          };
        } else {
          verdict = { ...verdict, verifiedSnapshotHash: afterHash };
        }

        roundRecord.verdict = verdict;
        roundRecord.completedAtMs = this.#nowMs();
        await this.#appendEvent(run, "verdict_recorded", {
          round,
          decision: verdict.decision,
          actionableCount: verdict.findings.length,
          lowSignalCount: verdict.lowSignalFindings.length,
          snapshotHash: verdict.snapshotHash,
          verifiedSnapshotHash: verdict.verifiedSnapshotHash,
        });

        if (verdict.decision === "APPROVED") {
          await this.#transition(run, "human_gate", { reason: "approved" });
          await this.#writeReport(run);
          return run;
        }

        // Only actionable evidence-backed findings trigger another fix round.
        const shouldLoop =
          verdict.decision === "CHANGES_REQUESTED" &&
          verdict.findings.length > 0 &&
          round < config.maxRounds;

        if (shouldLoop) {
          nextWorkerPrompt = buildWorkerFixPrompt(config.goal, round + 1, [], verdict.findings);
          continue;
        }

        await this.#transition(run, "human_gate", {
          reason:
            verdict.decision === "STALE_SNAPSHOT"
              ? "stale_snapshot"
              : verdict.findings.length === 0
                ? "no_actionable_findings"
                : "max_rounds_reached",
        });
        await this.#writeReport(run);
        return run;
      }

      return run;
    } catch (error) {
      if (!signal.aborted) {
        run.phase = "failed";
        run.error = error instanceof Error ? error.message : String(error);
        run.updatedAtMs = this.#nowMs();
        await this.#appendEvent(run, "run_failed", { error: run.error });
        await this.#writeReport(run);
        this.#emit(run);
      }
      return run;
    }
  }

  async #transition(
    run: ReviewGateRun,
    phase: ReviewGatePhase,
    details: Record<string, unknown>,
  ): Promise<void> {
    run.phase = phase;
    run.updatedAtMs = this.#nowMs();
    await this.#appendEvent(run, "phase_changed", { phase, ...details });
    this.#emit(run);
  }

  async #appendEvent(
    run: ReviewGateRun,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!run.logPath) return;
    const entry = JSON.stringify({
      ts: this.#nowMs(),
      runId: run.runId,
      type,
      ...payload,
    });
    await appendFile(run.logPath, `${entry}\n`, "utf8");
  }

  async #writeReport(run: ReviewGateRun): Promise<void> {
    if (!run.reportPath) return;
    await writeFile(run.reportPath, renderMarkdownReport(run), "utf8");
  }

  #emit(run: ReviewGateRun): void {
    this.#onRunUpdated?.(structuredClone(run));
  }
}
