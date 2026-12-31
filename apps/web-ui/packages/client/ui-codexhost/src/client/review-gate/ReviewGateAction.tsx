/** Primary sidebar action that opens the Enforced Review Gate page with a live pending badge. */
import { useSyncExternalStore, type ReactNode } from "react";
import { ShieldCheckIcon } from "@solar-icons/react/linear";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type { ReviewGateStore } from "./store.ts";

export const REVIEW_GATE_PANEL_ID = "codexhost-review-gate" as MainPanelId;

const TERMINAL_PHASES = new Set(["accepted", "rejected", "failed", "cancelled"]);

export interface ReviewGateActionFace {
  readonly reviewGateStore: ReviewGateStore;
  readonly openReviewGate: () => void;
  readonly closeReviewGate?: (() => void) | undefined;
}

export function ReviewGateAction({
  size,
  renderAction,
  usePanelInfo,
  useSessionStatus,
  reviewGateStore,
  openReviewGate,
  closeReviewGate,
}: PropsRuntime<"sidebar.primary.action"> & ReviewGateActionFace): ReactNode {
  const active = usePanelInfo((info) => info.activePanelId === REVIEW_GATE_PANEL_ID);
  const statuses = useSessionStatus((snapshot) => snapshot);
  const state = useSyncExternalStore(
    reviewGateStore.observable.subscribe,
    reviewGateStore.observable.getSnapshot,
    reviewGateStore.observable.getSnapshot,
  );

  let pendingApprovalCount = 0;
  for (const run of state.runs) {
    if (TERMINAL_PHASES.has(run.phase)) continue;
    const workerPending =
      run.workerThreadId !== undefined &&
      statuses.get(run.workerThreadId as SessionId)?.pendingInteraction !== undefined;
    const latestReviewerId = run.rounds.at(-1)?.reviewerThreadId;
    const reviewerPending =
      latestReviewerId !== undefined &&
      statuses.get(latestReviewerId as SessionId)?.pendingInteraction !== undefined;
    if (workerPending || reviewerPending) {
      pendingApprovalCount += 1;
    }
  }

  const totalPending = pendingApprovalCount + state.pendingDecisionCount;
  const label =
    totalPending > 0
      ? totalPending > 1
        ? `Review Gate · Pending (${totalPending})`
        : "Review Gate · Pending"
      : state.activeCount > 0
        ? "Review Gate · Running"
        : "Review Gate";

  const icon = (
    <span style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
      <UiIcon icon={ShieldCheckIcon} size={size <= 16 ? 16 : 17} />
      {totalPending > 0 && (
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            top: -1,
            right: -2,
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: "#f59e0b",
            boxShadow: "0 0 0 1.5px var(--dsw-specific-sidebar-fill, #18181b)",
          }}
        />
      )}
    </span>
  );

  return renderAction({
    label,
    active,
    onClick: active && closeReviewGate !== undefined ? closeReviewGate : openReviewGate,
    icon,
  });
}
