import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { ReviewGateRun, ReviewGateStartParams } from "@codexhost/shared-contracts";
import { reviewGateApi } from "./api.ts";

export interface ReviewGateStoreState {
  readonly runs: readonly ReviewGateRun[];
  readonly pendingDecisionCount: number;
  readonly activeCount: number;
  readonly presetWorkspacePath: string | null;
  readonly loading: boolean;
  readonly error: string | null;
}

const ACTIVE_PHASES = new Set<ReviewGateRun["phase"]>([
  "worker_run",
  "harness_checks",
  "reviewer_run",
  "verdict_check",
  "worker_fix",
]);

function summarize(
  runs: readonly ReviewGateRun[],
  presetWorkspacePath: string | null,
  loading: boolean,
  error: string | null,
): ReviewGateStoreState {
  return {
    runs,
    pendingDecisionCount: runs.filter((r) => r.phase === "human_gate").length,
    activeCount: runs.filter((r) => ACTIVE_PHASES.has(r.phase)).length,
    presetWorkspacePath,
    loading,
    error,
  };
}

export interface ReviewGateStore {
  readonly observable: HostObservable<ReviewGateStoreState>;
  setPresetWorkspace(cwd: string | null): void;
  refresh(): Promise<void>;
  start(params: ReviewGateStartParams): Promise<ReviewGateRun>;
  decide(runId: string, decision: "accept" | "reject", note?: string): Promise<ReviewGateRun>;
  cancel(runId: string): Promise<ReviewGateRun>;
  dispose(): void;
}

export function createReviewGateStore(): ReviewGateStore {
  const store = createSnapshotStore<ReviewGateStoreState>(summarize([], null, false, null));
  let disposed = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const syncPolling = (state: ReviewGateStoreState): void => {
    const needsPoll = state.activeCount > 0 || state.pendingDecisionCount > 0;
    const intervalMs = state.activeCount > 0 ? 2_500 : 12_000;
    if (needsPoll && pollTimer === null) {
      pollTimer = setInterval(() => {
        void refresh();
      }, intervalMs);
    } else if (!needsPoll && pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const refresh = async (): Promise<void> => {
    if (disposed) return;
    try {
      const runs = await reviewGateApi.list();
      if (disposed) return;
      const next = summarize(runs, store.getSnapshot().presetWorkspacePath, false, null);
      store.set(next);
      syncPolling(next);
    } catch {
      // Silently ignore when connected to a Host that does not expose review-gate yet.
    }
  };

  return {
    observable: store,
    setPresetWorkspace(cwd: string | null): void {
      const current = store.getSnapshot();
      store.set({ ...current, presetWorkspacePath: cwd && cwd.trim() ? cwd.trim() : null });
    },
    refresh,
    async start(params: ReviewGateStartParams): Promise<ReviewGateRun> {
      const run = await reviewGateApi.start(params);
      await refresh();
      return run;
    },
    async decide(
      runId: string,
      decision: "accept" | "reject",
      note?: string,
    ): Promise<ReviewGateRun> {
      const run = await reviewGateApi.decide(runId, decision, note);
      await refresh();
      return run;
    },
    async cancel(runId: string): Promise<ReviewGateRun> {
      const run = await reviewGateApi.cancel(runId);
      await refresh();
      return run;
    },
    dispose(): void {
      disposed = true;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },
  };
}
