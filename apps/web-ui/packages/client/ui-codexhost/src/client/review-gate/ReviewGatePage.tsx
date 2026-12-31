import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { PropsRenderSlots, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import {
  harnessIdSchema,
  harnessThinkingOptionIdSchema,
  type ReviewGateRun,
} from "@codexhost/shared-contracts";
import { loadReviewGateDefaults, saveReviewGateDefaults } from "./api.ts";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import type { ReviewGateStore } from "./store.ts";
import css from "./ReviewGatePage.module.css";

export interface ReviewGateAgentCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly defaultModelId?: string | undefined;
  readonly defaultModelLabel?: string | undefined;
  readonly models: readonly {
    readonly id: string;
    readonly name: string;
    readonly defaultEffort?: string | undefined;
    readonly efforts: readonly { readonly id: string; readonly name: string }[];
  }[];
}

export interface ReviewGatePageFace {
  readonly reviewGateStore: ReviewGateStore;
  readonly getKnownWorkspaces: () => readonly string[];
  readonly getAgentOptions: () => readonly ReviewGateAgentCatalogEntry[];
  readonly subscribeCatalog: (listener: () => void) => () => void;
  readonly retainSession: (threadId: string) => SessionReference;
  readonly onOpenThread: (threadId: string) => void;
  readonly onClose: () => void;
}

function phaseLabel(phase: ReviewGateRun["phase"]): string {
  switch (phase) {
    case "worker_run":
      return "Worker running";
    case "harness_checks":
      return "Running checks";
    case "reviewer_run":
      return "Reviewer auditing";
    case "verdict_check":
      return "Verifying snapshot";
    case "worker_fix":
      return "Worker fixing";
    case "human_gate":
      return "Awaiting human decision";
    case "accepted":
      return "Accepted";
    case "rejected":
      return "Rejected";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

export function ReviewGatePage({
  useSessions,
  useSessionStatus,
  useWorkspaces,
  SessionProvider,
  renderSlot,
  reviewGateStore,
  getKnownWorkspaces,
  getAgentOptions,
  subscribeCatalog,
  retainSession,
  onOpenThread,
}: PropsRuntime<"main"> &
  PropsRenderSlots<"reviewgate.chat.conversation"> &
  ReviewGatePageFace): ReactNode {
  const sessionsById = useSessions((snapshot) => snapshot.byId);
  const archivedSessionIds = useWorkspaces((snapshot) => snapshot.archivedSessionIds);
  const statuses = useSessionStatus((snapshot) => snapshot);
  const state = useSyncExternalStore(
    reviewGateStore.observable.subscribe,
    reviewGateStore.observable.getSnapshot,
    reviewGateStore.observable.getSnapshot,
  );
  const [, setCatalogVersion] = useState(0);
  useEffect(() => subscribeCatalog(() => setCatalogVersion((v) => v + 1)), [subscribeCatalog]);

  const mainPaneRef = useRef<HTMLDivElement | null>(null);
  const [splitTarget, setSplitTarget] = useState<{
    threadId: string;
    harnessId: string;
    label: string;
  } | null>(null);
  const [splitRef, setSplitRef] = useState<SessionReference | null>(null);

  const isThreadAvailable = (threadId: string, runPhase: ReviewGateRun["phase"]): boolean => {
    if (runPhase === "accepted" || runPhase === "rejected") return false;
    if (archivedSessionIds.includes(threadId as SessionId)) return false;
    return sessionsById[threadId as SessionId] !== undefined;
  };

  useEffect(() => {
    if (!splitTarget) return;
    const ownerRun = state.runs.find(
      (r) =>
        r.workerThreadId === splitTarget.threadId ||
        r.rounds.some((rd) => rd.reviewerThreadId === splitTarget.threadId),
    );
    const archived = archivedSessionIds.includes(splitTarget.threadId as SessionId);
    const finalized =
      ownerRun !== undefined && (ownerRun.phase === "accepted" || ownerRun.phase === "rejected");
    const removed =
      Object.keys(sessionsById).length > 0 &&
      sessionsById[splitTarget.threadId as SessionId] === undefined;
    if (archived || finalized || removed) {
      setSplitTarget(null);
    }
  }, [splitTarget, state.runs, archivedSessionIds, sessionsById]);

  useEffect(() => {
    if (!splitTarget) {
      setSplitRef(null);
      return;
    }
    const ref = retainSession(splitTarget.threadId);
    setSplitRef(ref);
    return () => {
      ref.release();
    };
  }, [splitTarget?.threadId, retainSession]);

  const getThreadPendingLabel = (threadId: string): string | null => {
    const kind = statuses.get(threadId as SessionId)?.pendingInteraction?.kind;
    if (kind === "approval") return "Pending approval";
    if (kind === "plan-review") return "Pending plan review";
    if (kind === "question") return "Waiting for answer";
    return null;
  };

  const defaults = loadReviewGateDefaults();
  const workspaces = getKnownWorkspaces();
  const agents = getAgentOptions();

  const [workerId, setWorkerId] = useState(defaults.workerHarnessId);
  const [workerModel, setWorkerModel] = useState(defaults.workerModel);
  const [workerThinking, setWorkerThinking] = useState(defaults.workerThinking);
  const [reviewerId, setReviewerId] = useState(defaults.reviewerHarnessId);
  const [reviewerModel, setReviewerModel] = useState(defaults.reviewerModel);
  const [reviewerThinking, setReviewerThinking] = useState(defaults.reviewerThinking);
  const [maxRounds, setMaxRounds] = useState(defaults.maxRounds);
  const [checksText, setChecksText] = useState(defaults.defaultChecks);

  useEffect(() => {
    saveReviewGateDefaults({
      workerHarnessId: workerId,
      workerModel,
      workerThinking,
      reviewerHarnessId: reviewerId,
      reviewerModel,
      reviewerThinking,
      maxRounds,
      defaultChecks: checksText,
    });
  }, [
    workerId,
    workerModel,
    workerThinking,
    reviewerId,
    reviewerModel,
    reviewerThinking,
    maxRounds,
    checksText,
  ]);

  const workerAgent = agents.find((a) => a.id === workerId);
  const reviewerAgent = agents.find((a) => a.id === reviewerId);
  const workerModels = workerAgent?.models ?? [];
  const reviewerModels = reviewerAgent?.models ?? [];
  const workerSelectedModel =
    workerModels.find((m) => m.id === workerModel) ??
    workerModels.find((m) => m.id === workerAgent?.defaultModelId) ??
    workerModels[0];
  const reviewerSelectedModel =
    reviewerModels.find((m) => m.id === reviewerModel) ??
    reviewerModels.find((m) => m.id === reviewerAgent?.defaultModelId) ??
    reviewerModels[0];
  const workerEfforts = workerSelectedModel?.efforts ?? [];
  const reviewerEfforts = reviewerSelectedModel?.efforts ?? [];
  const workerDefaultEffortName = workerEfforts.find(
    (e) => e.id === workerSelectedModel?.defaultEffort,
  )?.name;
  const reviewerDefaultEffortName = reviewerEfforts.find(
    (e) => e.id === reviewerSelectedModel?.defaultEffort,
  )?.name;
  const [workspacePath, setWorkspacePath] = useState(
    state.presetWorkspacePath ?? workspaces[0] ?? "",
  );
  const [goal, setGoal] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state.presetWorkspacePath) {
      setWorkspacePath(state.presetWorkspacePath);
    }
  }, [state.presetWorkspacePath]);

  useEffect(() => {
    void reviewGateStore.refresh();
  }, [reviewGateStore]);

  const handleStart = async (): Promise<void> => {
    const trimmedWorkspace = workspacePath.trim();
    const trimmedGoal = goal.trim();
    if (!trimmedWorkspace || !trimmedGoal) {
      setError("Workspace path and task goal are required.");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const checkCommands = checksText
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      await reviewGateStore.start({
        workspacePath: trimmedWorkspace,
        goal: trimmedGoal,
        workerHarnessId: harnessIdSchema.parse(workerId),
        ...(workerModel ? { workerModel } : {}),
        ...(workerThinking
          ? { workerThinkingOptionId: harnessThinkingOptionIdSchema.parse(workerThinking) }
          : {}),
        reviewerHarnessId: harnessIdSchema.parse(reviewerId),
        ...(reviewerModel ? { reviewerModel } : {}),
        ...(reviewerThinking
          ? { reviewerThinkingOptionId: harnessThinkingOptionIdSchema.parse(reviewerThinking) }
          : {}),
        checkCommands,
        maxRounds,
      });
      setGoal("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start Review Gate");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDecide = async (runId: string, decision: "accept" | "reject"): Promise<void> => {
    setError(null);
    try {
      await reviewGateStore.decide(runId, decision);
      const decidedRun = state.runs.find((r) => r.runId === runId);
      if (
        splitTarget &&
        decidedRun &&
        (decidedRun.workerThreadId === splitTarget.threadId ||
          decidedRun.rounds.some((rd) => rd.reviewerThreadId === splitTarget.threadId))
      ) {
        setSplitTarget(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to record decision");
    }
  };

  const handleReuseConfig = (run: ReviewGateRun): void => {
    setWorkerId(run.config.workerHarnessId);
    setWorkerModel(run.config.workerModel ?? "");
    setWorkerThinking(run.config.workerThinkingOptionId ?? "");
    setReviewerId(run.config.reviewerHarnessId);
    setReviewerModel(run.config.reviewerModel ?? "");
    setReviewerThinking(run.config.reviewerThinkingOptionId ?? "");
    setWorkspacePath(run.config.workspacePath);
    setChecksText(run.config.checkCommands.join(", "));
    setMaxRounds(run.config.maxRounds);
    setGoal(run.config.goal);
    setError(null);
    mainPaneRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <div className={css.splitShell}>
      <div className={css.mainPane} ref={mainPaneRef}>
        <div className={css.page}>
          <header className={css.header}>
            <div>
              <h1 className={css.title}>Enforced Review Gate</h1>
              <p className={css.subtitle}>
                Worker implements changes → Harness executes verification checks → Fresh read-only
                reviewer audits the hashed Git snapshot → You Accept or Reject.
              </p>
            </div>
            <button
              type="button"
              className={css.btn}
              onClick={() => void reviewGateStore.refresh()}
            >
              Refresh
            </button>
          </header>

          <section className={css.card}>
            <div className={css.formGrid}>
              <label className={css.field}>
                <span className={css.label}>Worker</span>
                <select
                  className={css.select}
                  value={workerId}
                  onChange={(e) => {
                    setWorkerId(e.target.value);
                    setWorkerModel("");
                    setWorkerThinking("");
                  }}
                >
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={css.field}>
                <span className={css.label}>Worker model</span>
                <select
                  className={css.select}
                  value={workerModel}
                  onChange={(e) => {
                    setWorkerModel(e.target.value);
                    setWorkerThinking("");
                  }}
                >
                  <option value="">
                    {workerAgent?.defaultModelLabel
                      ? `Default (${workerAgent.defaultModelLabel})`
                      : "Default model"}
                  </option>
                  {workerModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={css.field}>
                <span className={css.label}>Worker thinking</span>
                <select
                  className={css.select}
                  value={workerThinking}
                  disabled={workerEfforts.length === 0}
                  onChange={(e) => setWorkerThinking(e.target.value)}
                >
                  <option value="">
                    {workerDefaultEffortName
                      ? `Default (${workerDefaultEffortName})`
                      : workerEfforts.length === 0
                        ? "Not configurable for model"
                        : "Default thinking"}
                  </option>
                  {workerEfforts.map((eff) => (
                    <option key={eff.id} value={eff.id}>
                      {eff.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={css.field}>
                <span className={css.label}>Read-only Reviewer</span>
                <select
                  className={css.select}
                  value={reviewerId}
                  onChange={(e) => {
                    setReviewerId(e.target.value);
                    setReviewerModel("");
                    setReviewerThinking("");
                  }}
                >
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={css.field}>
                <span className={css.label}>Reviewer model</span>
                <select
                  className={css.select}
                  value={reviewerModel}
                  onChange={(e) => {
                    setReviewerModel(e.target.value);
                    setReviewerThinking("");
                  }}
                >
                  <option value="">
                    {reviewerAgent?.defaultModelLabel
                      ? `Default (${reviewerAgent.defaultModelLabel})`
                      : "Default model"}
                  </option>
                  {reviewerModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={css.field}>
                <span className={css.label}>Reviewer thinking</span>
                <select
                  className={css.select}
                  value={reviewerThinking}
                  disabled={reviewerEfforts.length === 0}
                  onChange={(e) => setReviewerThinking(e.target.value)}
                >
                  <option value="">
                    {reviewerDefaultEffortName
                      ? `Default (${reviewerDefaultEffortName})`
                      : reviewerEfforts.length === 0
                        ? "Not configurable for model"
                        : "Default thinking"}
                  </option>
                  {reviewerEfforts.map((eff) => (
                    <option key={eff.id} value={eff.id}>
                      {eff.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className={css.formBody}>
              <div
                className={css.formGrid}
                style={{ padding: 0, gridTemplateColumns: "2fr 2fr 1fr" }}
              >
                <label className={css.field}>
                  <span className={css.label}>Workspace (Git repository)</span>
                  <input
                    type="text"
                    list="review-gate-workspaces"
                    className={css.input}
                    value={workspacePath}
                    onChange={(e) => setWorkspacePath(e.target.value)}
                    placeholder="/path/to/git/workspace"
                  />
                  <datalist id="review-gate-workspaces">
                    {workspaces.map((ws) => (
                      <option key={ws} value={ws} />
                    ))}
                  </datalist>
                </label>
                <label className={css.field}>
                  <span className={css.label}>Harness verification commands</span>
                  <input
                    type="text"
                    className={css.input}
                    value={checksText}
                    onChange={(e) => setChecksText(e.target.value)}
                    placeholder="node --test, npm run typecheck"
                  />
                </label>
                <label className={css.field}>
                  <span className={css.label}>Max fix rounds</span>
                  <select
                    className={css.select}
                    value={String(maxRounds)}
                    onChange={(e) => setMaxRounds(Number(e.target.value) || 2)}
                  >
                    <option value="1">1 round</option>
                    <option value="2">2 rounds</option>
                    <option value="3">3 rounds</option>
                  </select>
                </label>
              </div>
              <label className={css.field}>
                <span className={css.label}>Task goal</span>
                <textarea
                  className={css.textarea}
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  placeholder="Describe what the worker should implement and what the reviewer should verify…"
                />
              </label>
            </div>

            <div className={css.formFooter}>
              <span className={css.errorText}>{error ?? ""}</span>
              <button
                type="button"
                className={`${css.btn} ${css.btnPrimary}`}
                disabled={submitting}
                onClick={() => void handleStart()}
              >
                {submitting ? "Starting…" : "Run Review Gate"}
              </button>
            </div>
          </section>

          <div className={css.runsHeader}>
            <h2 className={css.runsTitle}>Review Gate Runs ({state.runs.length})</h2>
          </div>

          <section className={css.card}>
            {state.runs.length === 0 ? (
              <div className={css.empty}>
                No Review Gate runs yet. Launch one above to run an enforced cross-vendor review
                loop.
              </div>
            ) : (
              state.runs.map((run, index) => {
                const isTerminal =
                  run.phase === "accepted" ||
                  run.phase === "rejected" ||
                  run.phase === "failed" ||
                  run.phase === "cancelled";
                const prevRun = index > 0 ? state.runs[index - 1] : undefined;
                const prevWasActive =
                  prevRun !== undefined &&
                  prevRun.phase !== "accepted" &&
                  prevRun.phase !== "rejected" &&
                  prevRun.phase !== "failed" &&
                  prevRun.phase !== "cancelled";
                const showPastDivider = isTerminal && prevWasActive;
                const cardClass = isTerminal
                  ? `${css.runCard} ${css.runCardPast}`
                  : run.phase === "human_gate"
                    ? `${css.runCard} ${css.runCardWaiting}`
                    : `${css.runCard} ${css.runCardActive}`;
                const badgeClass =
                  run.phase === "human_gate"
                    ? `${css.badge} ${css.badgeWaiting}`
                    : run.phase === "accepted"
                      ? `${css.badge} ${css.badgeAccepted}`
                      : run.phase === "rejected" || run.phase === "failed"
                        ? `${css.badge} ${css.badgeRejected}`
                        : css.badge;
                return (
                  <div key={run.runId} className={css.runItem}>
                    {showPastDivider && <div className={css.runsDivider}>Previous runs</div>}
                    <article className={cardClass}>
                      <div className={css.runTop}>
                        <div className={css.runMeta}>
                          <span className={css.mono}>{run.runId}</span>
                          <span className={css.harnessPair}>
                            <RoleHarnessIcon harnessId={run.config.workerHarnessId} size={14} />
                            <span>{run.config.workerHarnessId}</span>
                            <span>→</span>
                            <RoleHarnessIcon harnessId={run.config.reviewerHarnessId} size={14} />
                            <span>{run.config.reviewerHarnessId}</span>
                          </span>
                          <span className={css.mono}>
                            Round {run.currentRound}/{run.config.maxRounds}
                          </span>
                        </div>
                        <div className={css.linkRow}>
                          <button
                            type="button"
                            className={css.linkBtn}
                            onClick={() => handleReuseConfig(run)}
                            title="Copy workspace, models, thinking, checks, and goal into the form above"
                          >
                            Reuse config
                          </button>
                          <span className={badgeClass}>{phaseLabel(run.phase)}</span>
                        </div>
                      </div>

                      <p className={css.runGoal}>{run.config.goal}</p>

                      <div className={css.linkRow}>
                        <span className={css.mono}>{run.config.workspacePath}</span>
                        {run.workerThreadId &&
                          isThreadAvailable(run.workerThreadId, run.phase) &&
                          (() => {
                            const pending = getThreadPendingLabel(run.workerThreadId);
                            const isOpen = splitTarget?.threadId === run.workerThreadId;
                            return (
                              <button
                                type="button"
                                className={
                                  pending ? `${css.linkBtn} ${css.badgeWaiting}` : css.linkBtn
                                }
                                onClick={() =>
                                  setSplitTarget({
                                    threadId: run.workerThreadId!,
                                    harnessId: run.config.workerHarnessId,
                                    label: `Worker · ${run.config.workerHarnessId}`,
                                  })
                                }
                              >
                                <RoleHarnessIcon harnessId={run.config.workerHarnessId} size={13} />
                                <span>
                                  {pending
                                    ? `● ${pending} — Open Worker chat`
                                    : isOpen
                                      ? "Worker chat (open)"
                                      : "Open Worker chat"}
                                </span>
                              </button>
                            );
                          })()}
                        {run.rounds.at(-1)?.reviewerThreadId &&
                          isThreadAvailable(run.rounds.at(-1)!.reviewerThreadId!, run.phase) &&
                          (() => {
                            const revId = run.rounds.at(-1)!.reviewerThreadId!;
                            const pending = getThreadPendingLabel(revId);
                            const isOpen = splitTarget?.threadId === revId;
                            return (
                              <button
                                type="button"
                                className={
                                  pending ? `${css.linkBtn} ${css.badgeWaiting}` : css.linkBtn
                                }
                                onClick={() =>
                                  setSplitTarget({
                                    threadId: revId,
                                    harnessId: run.config.reviewerHarnessId,
                                    label: `Reviewer · ${run.config.reviewerHarnessId}`,
                                  })
                                }
                              >
                                <RoleHarnessIcon
                                  harnessId={run.config.reviewerHarnessId}
                                  size={13}
                                />
                                <span>
                                  {pending
                                    ? `● ${pending} — Open Reviewer chat`
                                    : isOpen
                                      ? "Reviewer chat (open)"
                                      : "Open Reviewer chat"}
                                </span>
                              </button>
                            );
                          })()}
                      </div>

                      {run.phase === "human_gate" && (
                        <div className={css.decisionBar}>
                          <span>
                            Ready for your decision — review the checks and findings below before
                            accepting.
                          </span>
                          <div className={css.decisionActions}>
                            <button
                              type="button"
                              className={`${css.btn} ${css.btnPrimary}`}
                              onClick={() => void handleDecide(run.runId, "accept")}
                            >
                              Accept
                            </button>
                            <button
                              type="button"
                              className={`${css.btn} ${css.btnDanger}`}
                              onClick={() => void handleDecide(run.runId, "reject")}
                            >
                              Reject
                            </button>
                          </div>
                        </div>
                      )}

                      {run.rounds.map((round) => (
                        <div key={round.round} className={css.roundBox}>
                          <div className={css.roundHead}>
                            <span>Round {round.round}</span>
                            {round.snapshot && (
                              <span className={css.mono}>
                                snapshot {round.snapshot.snapshotHash.slice(0, 10)} ·{" "}
                                {round.snapshot.changedFilesCount} changed
                              </span>
                            )}
                          </div>
                          {round.checks.length > 0 && (
                            <div className={css.checksList}>
                              {round.checks.map((c, idx) => {
                                const hasLogs = Boolean(c.stdoutTail.trim() || c.stderrTail.trim());
                                const label = `${c.command} — ${c.passed ? "PASS" : `FAIL (exit ${c.exitCode})`} · ${c.durationMs}ms`;
                                if (!hasLogs) {
                                  return (
                                    <div key={idx} className={css.checkLine}>
                                      {label}
                                    </div>
                                  );
                                }
                                return (
                                  <details key={idx} className={css.checkDetails}>
                                    <summary className={css.checkSummary}>{label}</summary>
                                    {c.stdoutTail.trim() && (
                                      <pre className={css.checkLog}>{c.stdoutTail.trim()}</pre>
                                    )}
                                    {c.stderrTail.trim() && (
                                      <pre className={`${css.checkLog} ${css.checkLogErr}`}>
                                        {c.stderrTail.trim()}
                                      </pre>
                                    )}
                                  </details>
                                );
                              })}
                            </div>
                          )}
                          {round.verdict && (
                            <div>
                              <strong>Verdict: {round.verdict.decision}</strong> —{" "}
                              {round.verdict.summary}
                              {round.verdict.findings.length > 0 && (
                                <ul className={css.findingList}>
                                  {round.verdict.findings.map((f, idx) => (
                                    <li key={idx}>
                                      <strong>[{f.severity}]</strong>{" "}
                                      <span className={css.mono}>
                                        {f.file}
                                        {f.line ? `:${f.line}` : ""}
                                      </span>{" "}
                                      — {f.summary} ({f.evidence})
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          )}
                        </div>
                      ))}

                      {run.error && <div className={css.errorText}>Error: {run.error}</div>}
                    </article>
                  </div>
                );
              })
            )}
          </section>
        </div>
      </div>

      {splitTarget && splitRef && (
        <aside className={css.splitPane} aria-label={splitTarget.label}>
          <div className={css.splitHeader}>
            <span className={css.splitTitle}>
              <RoleHarnessIcon harnessId={splitTarget.harnessId} size={15} />
              <span>{splitTarget.label}</span>
              {getThreadPendingLabel(splitTarget.threadId) && (
                <span className={`${css.badge} ${css.badgeWaiting}`}>
                  {getThreadPendingLabel(splitTarget.threadId)}
                </span>
              )}
            </span>
            <div className={css.splitHeaderActions}>
              <button
                type="button"
                className={css.linkBtn}
                onClick={() => onOpenThread(splitTarget.threadId)}
              >
                Full screen ↗
              </button>
              <button type="button" className={css.linkBtn} onClick={() => setSplitTarget(null)}>
                Close
              </button>
            </div>
          </div>
          <div className={css.splitBody}>
            <SessionProvider session={splitRef}>
              {renderSlot("reviewgate.chat.conversation", {})}
            </SessionProvider>
          </div>
        </aside>
      )}
    </div>
  );
}
