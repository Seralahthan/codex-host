import {
  DEFAULT_QUOTA_FAILOVER_POLICY,
  harnessIdSchema,
  resolveQuotaFailoverMode,
  resolveQuotaFailoverTarget,
  type HarnessPluginDescriptor,
  type QuotaFailoverFallbackMap,
  type QuotaFailoverMode,
  type QuotaFailoverModeMap,
  type QuotaFailoverPolicy,
} from "@codexhost/shared-contracts";
import { createRendererAgentIcon } from "../renderer-agent-icon.js";
import type { RendererModelClient } from "../renderer-model-client.js";
import { delegationAgentDotColor } from "./delegation-diagram.js";
import {
  createSettingsSelect,
  type SettingsSelectControl,
  type SettingsSelectOption,
} from "./settings-select.js";

export type QuotaFailoverSettingsClient = Pick<
  RendererModelClient,
  "getQuotaFailoverPolicy" | "setQuotaFailoverPolicy"
>;

export interface QuotaFailoverAgentOption {
  readonly id: string;
  readonly name: string;
  readonly plugin?: HarnessPluginDescriptor | undefined;
}

export interface QuotaFailoverSectionHandle {
  readonly element: HTMLElement;
  updateAgents(agents: readonly QuotaFailoverAgentOption[]): void;
  dispose(): void;
}

interface RouteRowControls {
  readonly targetSelect: SettingsSelectControl;
  readonly modeSelect: SettingsSelectControl;
}

const FALLBACK_NONE_VALUE = "__none__";

const DEFAULT_AGENT_OPTIONS: readonly QuotaFailoverAgentOption[] = [
  { id: "codex", name: "Codex" },
  { id: "claude-code", name: "Claude Code" },
  { id: "antigravity", name: "Antigravity CLI" },
];

const MODE_OPTIONS: readonly SettingsSelectOption[] = [
  { value: "auto", label: "Auto-continue" },
  { value: "prompt", label: "Prompt first" },
];

function createAppleSwitch(
  doc: Document,
  ariaLabel: string,
  onChange: (checked: boolean) => void,
): {
  readonly label: HTMLLabelElement;
  readonly input: HTMLInputElement;
  dispose(): void;
} {
  const label = doc.createElement("label");
  label.className = "settings-failover__switch";

  const input = doc.createElement("input");
  input.type = "checkbox";
  input.className = "settings-failover__switch-input";
  input.setAttribute("aria-label", ariaLabel);

  const track = doc.createElement("span");
  track.className = "settings-failover__switch-track";
  track.setAttribute("aria-hidden", "true");

  const thumb = doc.createElement("span");
  thumb.className = "settings-failover__switch-thumb";
  track.append(thumb);
  label.append(input, track);

  const handleChange = () => onChange(input.checked);
  input.addEventListener("change", handleChange);

  return {
    label,
    input,
    dispose() {
      input.removeEventListener("change", handleChange);
    },
  };
}

export function createQuotaFailoverSection(
  doc: Document,
  getClient: () => QuotaFailoverSettingsClient | null | undefined,
  initialAgents?: readonly QuotaFailoverAgentOption[],
): QuotaFailoverSectionHandle {
  let disposed = false;
  let policy: QuotaFailoverPolicy = { ...DEFAULT_QUOTA_FAILOVER_POLICY };
  let agents: readonly QuotaFailoverAgentOption[] =
    initialAgents && initialAgents.length > 0 ? [...initialAgents] : DEFAULT_AGENT_OPTIONS;
  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  const routeControls = new Map<string, RouteRowControls>();

  const section = doc.createElement("section");
  section.className = "settings-failover";
  section.dataset.quotaFailoverSettings = "true";
  const headingId = "codexhost-delegation-failover-title";
  section.setAttribute("aria-labelledby", headingId);

  // Header matching "Default models when delegated"
  const sectionHead = doc.createElement("div");
  sectionHead.className = "settings-delegation__section-head settings-failover__section-head";

  const heading = doc.createElement("h2");
  heading.id = headingId;
  heading.textContent = "Quota auto-failover";

  const headRight = doc.createElement("div");
  headRight.className = "settings-failover__head-right";

  const statusPill = doc.createElement("span");
  statusPill.className = "settings-failover__status";
  statusPill.setAttribute("role", "status");
  statusPill.setAttribute("aria-live", "polite");

  const setStatus = (text: string, tone: "idle" | "saving" | "saved" | "error") => {
    if (statusTimer !== null) {
      clearTimeout(statusTimer);
      statusTimer = null;
    }
    statusPill.textContent = text;
    statusPill.dataset.tone = tone;
    if (tone === "saved") {
      statusTimer = setTimeout(() => {
        if (disposed) return;
        statusPill.textContent = "";
        statusPill.dataset.tone = "idle";
        statusTimer = null;
      }, 2_200);
    }
  };

  const savePatch = async (patch: {
    [K in keyof QuotaFailoverPolicy]?: QuotaFailoverPolicy[K] | undefined;
  }): Promise<void> => {
    const client = getClient();
    if (!client?.setQuotaFailoverPolicy) {
      setStatus("Host unavailable", "error");
      return;
    }
    setStatus("Saving…", "saving");
    try {
      const updated = await client.setQuotaFailoverPolicy(patch);
      if (disposed) return;
      policy = updated;
      syncDom();
      setStatus("Saved", "saved");
    } catch {
      if (disposed) return;
      syncDom();
      setStatus("Failed to save", "error");
    }
  };

  const enabledSwitch = createAppleSwitch(
    doc,
    "Enable automatic failover on quota or rate limit",
    (checked) => void savePatch({ enabled: checked }),
  );
  const enabledWrap = doc.createElement("div");
  enabledWrap.className = "settings-failover__master-toggle";
  const enabledLabel = doc.createElement("span");
  enabledLabel.className = "settings-failover__master-label";
  enabledLabel.textContent = "Automatic failover";
  enabledWrap.append(enabledLabel, enabledSwitch.label);

  headRight.append(statusPill, enabledWrap);
  sectionHead.append(heading, headRight);

  // Unified card matching .settings-delegation__group
  const group = doc.createElement("div");
  group.className = "settings-delegation__group settings-failover__group";

  const routesContainer = doc.createElement("div");
  routesContainer.className = "settings-failover__routes";

  // Compact footer bar inside the same card for Preserve permissions
  const preserveSwitch = createAppleSwitch(
    doc,
    "Preserve safe permission mode on fallback",
    (checked) => void savePatch({ preservePermissions: checked }),
  );
  const footerBar = doc.createElement("div");
  footerBar.className = "settings-failover__footer-row";
  const footerCopy = doc.createElement("div");
  footerCopy.className = "settings-failover__footer-copy";
  const footerTitle = doc.createElement("span");
  footerTitle.className = "settings-failover__footer-title";
  footerTitle.textContent = "Preserve safe permissions";
  const footerDesc = doc.createElement("span");
  footerDesc.className = "settings-failover__footer-desc";
  footerDesc.textContent =
    "Map safe permission modes onto the fallback agent instead of escalating to Skip permissions.";
  footerCopy.append(footerTitle, footerDesc);
  footerBar.append(footerCopy, preserveSwitch.label);

  group.append(routesContainer, footerBar);

  const footnote = doc.createElement("div");
  footnote.className = "settings-delegation__footnote";
  footnote.textContent =
    "Freezes a local Git snapshot when a provider hits a 5-hour or rate limit. Loop guard prevents back-and-forth ping-ponging.";

  section.append(sectionHead, group, footnote);

  const updateProviderFallback = (sourceId: string, selectedValue: string): void => {
    const nextMap: QuotaFailoverFallbackMap = { ...(policy.fallbackByHarness ?? {}) };
    for (const agent of agents) {
      if (!Object.hasOwn(nextMap, agent.id)) {
        nextMap[agent.id] = resolveQuotaFailoverTarget(policy, agent.id);
      }
    }
    nextMap[sourceId] =
      selectedValue === FALLBACK_NONE_VALUE ? null : harnessIdSchema.parse(selectedValue);
    void savePatch({ fallbackByHarness: nextMap });
  };

  const updateProviderMode = (sourceId: string, mode: QuotaFailoverMode): void => {
    const nextModes: QuotaFailoverModeMap = { ...(policy.modeByHarness ?? {}) };
    for (const agent of agents) {
      if (!Object.hasOwn(nextModes, agent.id)) {
        nextModes[agent.id] = resolveQuotaFailoverMode(policy, agent.id);
      }
    }
    nextModes[sourceId] = mode;
    void savePatch({ modeByHarness: nextModes });
  };

  const renderRoutes = (): void => {
    for (const controls of routeControls.values()) {
      controls.targetSelect.dispose();
      controls.modeSelect.dispose();
    }
    routeControls.clear();
    routesContainer.replaceChildren();

    const agentNameById = new Map(agents.map((a) => [a.id, a.name]));

    for (const agent of agents) {
      const resolvedTarget = resolveQuotaFailoverTarget(policy, agent.id);
      const resolvedMode = resolveQuotaFailoverMode(policy, agent.id);
      const targetOptions: SettingsSelectOption[] = [
        { value: FALLBACK_NONE_VALUE, label: "None (disabled)" },
        ...agents
          .filter((candidate) => candidate.id !== agent.id)
          .map((candidate) => ({ value: candidate.id, label: candidate.name })),
      ];
      const selectedTarget =
        resolvedTarget && targetOptions.some((opt) => opt.value === resolvedTarget)
          ? resolvedTarget
          : FALLBACK_NONE_VALUE;
      const hasFallback = selectedTarget !== FALLBACK_NONE_VALUE;

      const row = doc.createElement("div");
      row.className = "settings-delegation__row settings-failover__route-row";
      if (hasFallback) row.classList.add("is-overridden");
      row.dataset.harnessId = agent.id;

      // Column 1: Agent icon + colored dot + name & id (exact match to Default models)
      const agentCell = doc.createElement("div");
      agentCell.className = "settings-delegation__agent-cell";

      const markWrap = doc.createElement("span");
      markWrap.className = "settings-delegation__agent-mark";
      markWrap.setAttribute("aria-hidden", "true");
      markWrap.replaceChildren(createRendererAgentIcon(agent.id, 18, doc, agent.plugin));

      const dotEl = doc.createElement("span");
      dotEl.className = "settings-delegation__dot";
      dotEl.setAttribute("aria-hidden", "true");
      dotEl.style.background = delegationAgentDotColor(agent.id);

      const meta = doc.createElement("div");
      meta.className = "settings-delegation__agent-meta";
      const nameEl = doc.createElement("div");
      nameEl.className = "settings-delegation__agent-name";
      nameEl.textContent = agent.name;
      const idEl = doc.createElement("div");
      idEl.className = "settings-delegation__agent-id";
      idEl.textContent = agent.id;
      meta.append(nameEl, idEl);

      agentCell.append(markWrap, dotEl, meta);

      // Column 2: Arrow + Fallback target select + Per-provider Handoff mode select
      const controlsCell = doc.createElement("div");
      controlsCell.className = "settings-delegation__controls-cell";

      const selects = doc.createElement("div");
      selects.className = "settings-delegation__selects";

      const arrow = doc.createElement("span");
      arrow.className = "settings-failover__arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "→";

      const targetWrap = doc.createElement("div");
      targetWrap.className =
        "settings-delegation__select-wrap settings-delegation__select-wrap--model";
      const targetSelect = createSettingsSelect(doc, {
        className: "settings-delegation__select",
        minPopoverWidth: 185,
        onChange: (value) => updateProviderFallback(agent.id, value),
      });
      targetSelect.setAriaLabel(`Fallback agent for ${agent.name}`);
      targetSelect.setOptions(targetOptions, selectedTarget);
      targetWrap.append(targetSelect.trigger);

      const modeWrap = doc.createElement("div");
      modeWrap.className = "settings-delegation__select-wrap settings-failover__select-wrap--mode";
      const modeSelect = createSettingsSelect(doc, {
        className: "settings-delegation__select",
        minPopoverWidth: 150,
        onChange: (value) => updateProviderMode(agent.id, value as QuotaFailoverMode),
      });
      modeSelect.setAriaLabel(`Handoff behavior for ${agent.name}`);
      modeSelect.setOptions(MODE_OPTIONS, resolvedMode);
      modeSelect.setDisabled(!hasFallback);
      modeWrap.append(modeSelect.trigger);

      routeControls.set(agent.id, { targetSelect, modeSelect });
      selects.append(arrow, targetWrap, modeWrap);
      controlsCell.append(selects);

      // Column 3: Effective summary + Reset link (exact match to Default models)
      const effectiveCell = doc.createElement("div");
      effectiveCell.className = "settings-delegation__effective-cell";

      const valSpan = doc.createElement("span");
      valSpan.className = "settings-delegation__effective-val";
      if (hasFallback) {
        const targetName = agentNameById.get(selectedTarget) ?? selectedTarget;
        const modeTag = resolvedMode === "auto" ? "Auto" : "Prompt";
        const bold = doc.createElement("b");
        bold.textContent = `${targetName} · ${modeTag}`;
        valSpan.append(bold);
        valSpan.title = `${agent.name} → ${targetName} (${modeTag})`;
      } else {
        valSpan.textContent = "Disabled";
        valSpan.title = "Failover disabled for this provider";
      }

      const effectiveChildren: HTMLElement[] = [valSpan];
      if (hasFallback) {
        const resetBtn = doc.createElement("button");
        resetBtn.type = "button";
        resetBtn.className = "settings-delegation__reset-link";
        resetBtn.textContent = "Reset";
        resetBtn.addEventListener("click", () =>
          updateProviderFallback(agent.id, FALLBACK_NONE_VALUE),
        );
        effectiveChildren.push(resetBtn);
      }
      effectiveCell.replaceChildren(...effectiveChildren);

      row.append(agentCell, controlsCell, effectiveCell);
      routesContainer.append(row);
    }
  };

  const syncDom = (): void => {
    enabledSwitch.input.checked = policy.enabled;
    preserveSwitch.input.checked = policy.preservePermissions;
    group.dataset.enabled = policy.enabled ? "true" : "false";
    renderRoutes();
  };

  syncDom();
  void (async () => {
    const client = getClient();
    if (!client?.getQuotaFailoverPolicy) return;
    try {
      const remote = await client.getQuotaFailoverPolicy();
      if (disposed) return;
      policy = remote;
      syncDom();
    } catch {
      // Keep default display if host does not expose failover policy yet.
    }
  })();

  return {
    element: section,
    updateAgents(nextAgents: readonly QuotaFailoverAgentOption[]): void {
      if (disposed) return;
      agents = nextAgents.length > 0 ? [...nextAgents] : DEFAULT_AGENT_OPTIONS;
      renderRoutes();
    },
    dispose(): void {
      disposed = true;
      if (statusTimer !== null) {
        clearTimeout(statusTimer);
        statusTimer = null;
      }
      enabledSwitch.dispose();
      preserveSwitch.dispose();
      for (const controls of routeControls.values()) {
        controls.targetSelect.dispose();
        controls.modeSelect.dispose();
      }
      routeControls.clear();
    },
  };
}
