import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ConversationViewsProps } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { PropsRenderFactories, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { REVIEW_GATE_UPDATED_EVENT } from "@codexhost/shared-contracts";
import {
  REVIEW_GATE_PANEL_ID,
  ReviewGateAction,
  type ReviewGateActionFace,
} from "./ReviewGateAction.tsx";
import {
  ReviewGatePage,
  type ReviewGateAgentCatalogEntry,
  type ReviewGatePageFace,
} from "./ReviewGatePage.tsx";
import {
  SessionReviewGateButton,
  type SessionReviewGateButtonInjected,
} from "./SessionReviewGateButton.tsx";
import { createReviewGateStore, type ReviewGateStore } from "./store.ts";

declare module "@deepseek-ai/dsh-api-session-controller/client" {
  interface SessionReferenceSourceMap {
    reviewGateSplit: unknown;
  }
}

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface SlotMap {
    /** Session-scoped embedded Conversation hosted in the Review Gate split pane. */
    "reviewgate.chat.conversation": { kind: "single"; scope: "session" };
  }
}

function FixedChatConversationView(props: ConversationViewsProps) {
  return props.renderSlot("conversation.session", { view: "chat" });
}

function ReviewGateEmbeddedConversation({
  sessionId,
  useSession,
  useConversation,
  useSessions,
  renderFactorySlot,
}: PropsRuntime<"reviewgate.chat.conversation"> & PropsRenderFactories) {
  const session = useSession((value) => value);
  const conversation = useConversation((value) => value);
  const active =
    conversation.activeTargets.size > 0 ||
    (!session.blank && !session.awaitingFirstTurn) ||
    session.running;
  const shellPhase = active ? "active" : session.promptAttempted ? "engaging" : "blank";
  const summaryBlank = useSessions((state) => state.byId[sessionId]?.blank);
  const settling =
    shellPhase === "blank" && session.openState === "loading" && summaryBlank !== true;
  const hero = shellPhase === "blank" && (session.openState === "open" || summaryBlank === true);
  const phase = settling ? "settling" : hero ? "hero" : "active";
  return renderFactorySlot(
    "conversation.content",
    { variant: "embedded", phase, hero },
    {
      slots: { views: FixedChatConversationView },
    },
  );
}

export { REVIEW_GATE_PANEL_ID };

export interface ReviewGateRegistration {
  readonly store: ReviewGateStore;
  readonly registerSurfaces: (scope: ClientContext) => void;
}

const FALLBACK_AGENTS: readonly ReviewGateAgentCatalogEntry[] = [
  { id: "claude-code", name: "Claude Code", models: [] },
  { id: "antigravity", name: "Antigravity CLI", models: [] },
  { id: "codex", name: "Codex", models: [] },
  { id: "kimi-code", name: "Kimi Code", models: [] },
];

export function registerReviewGate(ctx: ClientContext): ReviewGateRegistration {
  const store = createReviewGateStore();

  ctx.effect(() => () => store.dispose(), "ui-codexhost: dispose review gate store");
  ctx.effect(
    () =>
      ctx.remote.$on(REVIEW_GATE_UPDATED_EVENT, () => {
        void store.refresh();
      }),
    "ui-codexhost: review gate updated event",
  );
  ctx.effect(
    () =>
      ctx.on("connection/reset", () => {
        void store.refresh();
      }),
    "ui-codexhost: refresh review gate on reconnect",
  );
  void store.refresh();

  const openPanel = (): void => {
    ctx.layout.selectPanel(REVIEW_GATE_PANEL_ID);
  };

  ctx.inject(["conversation"], (scope) => {
    scope.slots.inject("conversation.session.header.utilities", () =>
      scope.slots.register(
        {
          name: "conversation.session.header.utilities",
          id: "codexhost.session-review-gate",
          order: 82,
          inject: (): SessionReviewGateButtonInjected => ({
            reviewGateStore: store,
            onOpenReviewGate: openPanel,
          }),
        },
        SessionReviewGateButton,
      ),
    );
  });

  const registerSurfaces = (scope: ClientContext): void => {
    const openThread = (threadId: string): void => {
      scope.layout.selectPanel(null);
      scope.uiWorkspace.openSession(threadId as SessionId);
    };

    const getKnownWorkspaces = (): readonly string[] => {
      const seen = new Set<string>();
      const list = scope.sessions.list.getSnapshot().items ?? [];
      for (const item of list) {
        const cwd = (item as { cwd?: unknown }).cwd;
        if (typeof cwd === "string" && cwd.trim()) seen.add(cwd.trim());
      }
      return [...seen];
    };

    const getAgentOptions = (): readonly ReviewGateAgentCatalogEntry[] => {
      const catalog = scope.modelDirectories?.harnessCatalog?.getSnapshot?.() as
        | {
            value?: {
              groups?: ReadonlyArray<{
                id: string;
                name?: string;
                defaultModelId?: string;
                defaultModelLabel?: string;
                models?: ReadonlyArray<{
                  id: string;
                  name?: string;
                  efforts?: ReadonlyArray<{ id: string; name?: string }>;
                  reasoning?: {
                    efforts?: ReadonlyArray<{ id: string; name?: string }>;
                    defaultEffort?: string;
                  };
                }>;
              }>;
            };
          }
        | undefined;
      const groups = catalog?.value?.groups;
      if (Array.isArray(groups) && groups.length > 0) {
        return groups.map((g) => ({
          id: g.id,
          name: g.name || g.id,
          defaultModelId: g.defaultModelId,
          defaultModelLabel: g.defaultModelLabel,
          models: (g.models ?? []).map((m) => {
            const rawEfforts = m.reasoning?.efforts ?? m.efforts ?? [];
            return {
              id: m.id,
              name: m.name || m.id,
              defaultEffort: m.reasoning?.defaultEffort,
              efforts: rawEfforts.map((e) => ({
                id: e.id,
                name: e.name || e.id,
              })),
            };
          }),
        }));
      }
      return FALLBACK_AGENTS;
    };

    const subscribeCatalog = (listener: () => void): (() => void) => {
      const catalog = scope.modelDirectories?.harnessCatalog as
        { subscribe?: (cb: () => void) => () => void } | undefined;
      return catalog?.subscribe?.(listener) ?? (() => {});
    };

    const retainSession = (threadId: string): SessionReference =>
      scope.sessions.retain(threadId as SessionId, { source: "reviewGateSplit" });

    scope.slots.inject("reviewgate.chat.conversation", () =>
      scope.slots.register(
        {
          name: "reviewgate.chat.conversation",
        },
        ReviewGateEmbeddedConversation,
      ),
    );

    scope.slots.inject("main", () =>
      scope.slots.register(
        {
          name: "main",
          key: REVIEW_GATE_PANEL_ID,
          children: { "reviewgate.chat.conversation": { kind: "single", scope: "session" } },
          inject: (): ReviewGatePageFace => ({
            reviewGateStore: store,
            getKnownWorkspaces,
            getAgentOptions,
            subscribeCatalog,
            retainSession,
            onOpenThread: openThread,
            onClose: () => scope.layout.selectPanel(null),
          }),
        },
        ReviewGatePage,
      ),
    );

    scope.slots.inject("sidebar.primary.action", () =>
      scope.slots.register(
        {
          name: "sidebar.primary.action",
          id: REVIEW_GATE_PANEL_ID,
          order: 38,
          label: () => "Review Gate",
          inject: (): ReviewGateActionFace => ({
            reviewGateStore: store,
            openReviewGate: openPanel,
            closeReviewGate: () => scope.layout.selectPanel(null),
          }),
        },
        ReviewGateAction,
      ),
    );
  };

  return { store, registerSurfaces };
}
