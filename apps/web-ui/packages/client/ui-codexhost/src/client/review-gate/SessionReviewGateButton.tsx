/**
 * 1-click Review Gate shortcut in the conversation session header (`conversation.session.header.utilities`).
 * Pre-fills the active session's workspace cwd and opens the Review Gate main panel.
 */
import type { ReactNode } from "react";
import { ShieldCheckIcon } from "@solar-icons/react/linear";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { InjectFace, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ReviewGateStore } from "./store.ts";

export interface SessionReviewGateButtonInjected {
  readonly reviewGateStore: ReviewGateStore;
  readonly onOpenReviewGate: () => void;
}

type SessionReviewGateButtonProps = PropsRuntime<"conversation.session.header.utilities"> &
  InjectFace<SessionReviewGateButtonInjected>;

export function SessionReviewGateButton({
  sessionId,
  useSession,
  useSessions,
  reviewGateStore,
  onOpenReviewGate,
}: SessionReviewGateButtonProps): ReactNode {
  const sessionBlank = useSession((s) => s.blank);
  const summary = useSessions((s) => s.byId[sessionId]);

  if (sessionBlank) return null;

  const cwd = summary?.projectionValues?.remoteHost ? null : (summary?.cwd ?? null);

  return (
    <button
      type="button"
      aria-label="Run Review Gate on this workspace"
      title={cwd ? `Run Review Gate (${cwd})` : "Run Review Gate"}
      onClick={() => {
        if (cwd) reviewGateStore.setPresetWorkspace(cwd);
        onOpenReviewGate();
      }}
      style={{
        appearance: "none",
        border: 0,
        background: "transparent",
        color: "inherit",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 28,
        height: 28,
        borderRadius: 6,
        cursor: "pointer",
        opacity: 0.8,
      }}
    >
      <UiIcon icon={ShieldCheckIcon} size={16} />
    </button>
  );
}
