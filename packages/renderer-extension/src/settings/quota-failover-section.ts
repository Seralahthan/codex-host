import {
  DEFAULT_QUOTA_FAILOVER_POLICY,
  harnessIdSchema,
  resolveQuotaFailoverTarget,
  type QuotaFailoverFallbackMap,
  type QuotaFailoverMode,
  type QuotaFailoverPolicy,
} from "@codexhost/shared-contracts";
import type { RendererModelClient } from "../renderer-model-client.js";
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
}

export interface QuotaFailoverSectionHandle {
  readonly element: HTMLElement;
  updateAgents(agents: readonly QuotaFailoverAgentOption[]): void;
  dispose(): void;
}

const FALLBACK_NONE_VALUE = "__none__";

const DEFAULT_AGENT_OPTIONS: readonly QuotaFailoverAgentOption[] = [
  { id: "claude-code", name: "Claude Code" },
  { id: "antigravity", name: "Antigravity CLI" },
  { id: "codex", name: "Codex" },
];

const MODE_OPTIONS: readonly SettingsSelectOption[] = [
  { value: "auto", label: "Auto-continue immediately" },
  { value: "prompt", label: "Prompt before switching" },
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

function createSettingsRow(
  doc: Document,
  titleText: string,
  descriptionText: string,
  control: HTMLElement,
): HTMLDivElement {
  const row = doc.createElement("div");
  row.className = "settings-failover__row";

  const copy = doc.createElement("div");
  copy.className = "settings-failover__row-copy";

  const title = doc.createElement("div");
  title.className = "settings-failover__row-title";
  title.textContent = titleText;

  const desc = doc.createElement("div");
  desc.className = "settings-failover__row-desc";
  desc.textContent = descriptionText;

  copy.append(title, desc);

  const controlWrap = doc.createElement("div");
  controlWrap.className = "settings-failover__row-control";
  controlWrap.append(control);

  row.append(copy, controlWrap);
  return row;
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
  const routeSelects = new Map<string, SettingsSelectControl>();

  const section = doc.createElement("section");
  section.className = "settings-failover";
  section.dataset.quotaFailoverSettings = "true";

  const head = doc.createElement("div");
  head.className = "settings-failover__head";

  const headCopy = doc.createElement("div");
  headCopy.className = "settings-failover__head-copy";

  const title = doc.createElement("h3");
  title.className = "settings-failover__title";
  title.textContent = "Quota Auto-Failover";

  const subtitle = doc.createElement("p");
  subtitle.className = "settings-failover__subtitle";
  subtitle.textContent =
    "Freeze a local Git snapshot and continue seamlessly on a fallback agent whenever any configured provider hits a rate or usage limit.";

  headCopy.append(title, subtitle);

  const statusPill = doc.createElement("span");
  statusPill.className = "settings-failover__status";
  statusPill.setAttribute("role", "status");
  statusPill.setAttribute("aria-live", "polite");

  head.append(headCopy, statusPill);

  const card = doc.createElement("div");
  card.className = "settings-failover__card";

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

  const modeSelect = createSettingsSelect(doc, {
    className: "settings-failover__select settings-failover__select--wide",
    minPopoverWidth: 220,
    onChange: (value) => void savePatch({ mode: value as QuotaFailoverMode }),
  });
  modeSelect.setAriaLabel("Failover mode");

  const preserveSwitch = createAppleSwitch(
    doc,
    "Preserve safe permission mode on fallback",
    (checked) => void savePatch({ preservePermissions: checked }),
  );

  const enabledRow = createSettingsRow(
    doc,
    "Automatic failover",
    "Switch agents automatically when a turn fails with a 5-hour or usage rate limit.",
    enabledSwitch.label,
  );

  const routesRow = doc.createElement("div");
  routesRow.className = "settings-failover__row settings-failover__row--stacked";
  routesRow.dataset.failoverDependent = "true";

  const routesCopy = doc.createElement("div");
  routesCopy.className = "settings-failover__row-copy";
  const routesTitle = doc.createElement("div");
  routesTitle.className = "settings-failover__row-title";
  routesTitle.textContent = "Fallback routes by provider";
  const routesDesc = doc.createElement("div");
  routesDesc.className = "settings-failover__row-desc";
  routesDesc.textContent =
    "Choose which agent takes over when each provider hits its limit (loop guard prevents ping-ponging).";
  routesCopy.append(routesTitle, routesDesc);

  const routesList = doc.createElement("div");
  routesList.className = "settings-failover__routes";
  routesRow.append(routesCopy, routesList);

  const modeRow = createSettingsRow(
    doc,
    "Handoff behavior",
    "Continue immediately with a Git snapshot or prompt before switching.",
    modeSelect.trigger,
  );
  modeRow.dataset.failoverDependent = "true";

  const preserveRow = createSettingsRow(
    doc,
    "Preserve permissions",
    "Map safe permission modes onto the fallback agent instead of escalating to Skip permissions.",
    preserveSwitch.label,
  );
  preserveRow.dataset.failoverDependent = "true";

  card.append(enabledRow, routesRow, modeRow, preserveRow);
  section.append(head, card);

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

  const renderRoutes = (): void => {
    for (const control of routeSelects.values()) control.dispose();
    routeSelects.clear();
    routesList.replaceChildren();

    for (const agent of agents) {
      const item = doc.createElement("div");
      item.className = "settings-failover__route-item";

      const sourceLabel = doc.createElement("span");
      sourceLabel.className = "settings-failover__route-source";
      sourceLabel.textContent = agent.name;

      const arrow = doc.createElement("span");
      arrow.className = "settings-failover__arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "→";

      const options: SettingsSelectOption[] = [
        { value: FALLBACK_NONE_VALUE, label: "None (disabled)" },
        ...agents
          .filter((candidate) => candidate.id !== agent.id)
          .map((candidate) => ({ value: candidate.id, label: candidate.name })),
      ];

      const resolved = resolveQuotaFailoverTarget(policy, agent.id);
      const selectedValue =
        resolved && options.some((opt) => opt.value === resolved) ? resolved : FALLBACK_NONE_VALUE;

      const select = createSettingsSelect(doc, {
        className: "settings-failover__select",
        minPopoverWidth: 185,
        onChange: (value) => updateProviderFallback(agent.id, value),
      });
      select.setAriaLabel(`Fallback agent for ${agent.name}`);
      select.setOptions(options, selectedValue);
      routeSelects.set(agent.id, select);

      const right = doc.createElement("div");
      right.className = "settings-failover__route-target";
      right.append(arrow, select.trigger);

      item.append(sourceLabel, right);
      routesList.append(item);
    }
  };

  const syncDom = (): void => {
    enabledSwitch.input.checked = policy.enabled;
    modeSelect.setOptions(MODE_OPTIONS, policy.mode);
    preserveSwitch.input.checked = policy.preservePermissions;
    card.dataset.enabled = policy.enabled ? "true" : "false";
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
      modeSelect.dispose();
      for (const control of routeSelects.values()) control.dispose();
      routeSelects.clear();
    },
  };
}
