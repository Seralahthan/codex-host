import {
  DEFAULT_QUOTA_FAILOVER_POLICY,
  harnessIdSchema,
  type QuotaFailoverMode,
  type QuotaFailoverPolicy,
} from "@codexhost/shared-contracts";
import type { RendererModelClient } from "../renderer-model-client.js";

export type QuotaFailoverSettingsClient = Pick<
  RendererModelClient,
  "getQuotaFailoverPolicy" | "setQuotaFailoverPolicy"
>;

export interface QuotaFailoverSectionHandle {
  readonly element: HTMLElement;
  dispose(): void;
}

const HARNESS_OPTIONS: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: "claude-code", label: "Claude Code" },
  { id: "antigravity", label: "Antigravity CLI" },
  { id: "codex", label: "Codex" },
];

const MODE_OPTIONS: ReadonlyArray<{ readonly id: QuotaFailoverMode; readonly label: string }> = [
  { id: "auto", label: "Auto-continue immediately" },
  { id: "prompt", label: "Prompt before switching" },
];

export function createQuotaFailoverSection(
  doc: Document,
  getClient: () => QuotaFailoverSettingsClient | null | undefined,
): QuotaFailoverSectionHandle {
  let disposed = false;
  let policy: QuotaFailoverPolicy = { ...DEFAULT_QUOTA_FAILOVER_POLICY };

  const section = doc.createElement("section");
  section.className = "ch-delegation-section";
  section.dataset.quotaFailoverSettings = "true";

  const head = doc.createElement("div");
  head.className = "ch-delegation-section-head";

  const title = doc.createElement("h3");
  title.className = "ch-delegation-section-title";
  title.textContent = "5-Hour Quota Auto-Failover";

  const subtitle = doc.createElement("p");
  subtitle.className = "ch-delegation-priority";
  subtitle.textContent =
    "Freeze a local Git snapshot and continue on your fallback agent when the primary hits a rate or usage limit.";

  head.append(title, subtitle);

  const card = doc.createElement("div");
  card.className = "ch-delegation-group";
  card.style.padding = "14px 16px";
  card.style.display = "flex";
  card.style.flexDirection = "column";
  card.style.gap = "12px";

  const statusText = doc.createElement("span");
  statusText.className = "ch-delegation-priority";
  statusText.style.fontSize = "12px";

  const enabledLabel = doc.createElement("label");
  enabledLabel.style.display = "flex";
  enabledLabel.style.alignItems = "center";
  enabledLabel.style.gap = "8px";
  enabledLabel.style.cursor = "pointer";

  const enabledCheckbox = doc.createElement("input");
  enabledCheckbox.type = "checkbox";
  enabledCheckbox.checked = policy.enabled;
  enabledCheckbox.setAttribute("aria-label", "Enable automatic failover on 5-hour limit");

  const enabledText = doc.createElement("span");
  enabledText.textContent = "Enable automatic failover on rate/usage limit";
  enabledLabel.append(enabledCheckbox, enabledText);

  const controlsRow = doc.createElement("div");
  controlsRow.style.display = "flex";
  controlsRow.style.flexWrap = "wrap";
  controlsRow.style.gap = "12px";
  controlsRow.style.alignItems = "center";

  const makeSelect = (
    labelText: string,
    options: ReadonlyArray<{ readonly id: string; readonly label: string }>,
  ): { wrap: HTMLLabelElement; select: HTMLSelectElement } => {
    const wrap = doc.createElement("label");
    wrap.style.display = "flex";
    wrap.style.alignItems = "center";
    wrap.style.gap = "6px";
    const span = doc.createElement("span");
    span.textContent = labelText;
    const select = doc.createElement("select");
    select.style.padding = "4px 8px";
    select.style.borderRadius = "6px";
    for (const opt of options) {
      const optionEl = doc.createElement("option");
      optionEl.value = opt.id;
      optionEl.textContent = opt.label;
      select.append(optionEl);
    }
    wrap.append(span, select);
    return { wrap, select };
  };

  const primaryControl = makeSelect("Primary:", HARNESS_OPTIONS);
  const fallbackControl = makeSelect("Fallback:", HARNESS_OPTIONS);
  const modeControl = makeSelect("Mode:", MODE_OPTIONS);
  controlsRow.append(primaryControl.wrap, fallbackControl.wrap, modeControl.wrap);

  const preserveLabel = doc.createElement("label");
  preserveLabel.style.display = "flex";
  preserveLabel.style.alignItems = "center";
  preserveLabel.style.gap = "8px";
  preserveLabel.style.cursor = "pointer";

  const preserveCheckbox = doc.createElement("input");
  preserveCheckbox.type = "checkbox";
  preserveCheckbox.checked = policy.preservePermissions;
  const preserveText = doc.createElement("span");
  preserveText.textContent =
    "Preserve safe permission mode on fallback (never escalate to Skip permissions)";
  preserveLabel.append(preserveCheckbox, preserveText);

  card.append(enabledLabel, controlsRow, preserveLabel, statusText);
  section.append(head, card);

  const syncDom = (): void => {
    enabledCheckbox.checked = policy.enabled;
    primaryControl.select.value = policy.primaryHarnessId;
    fallbackControl.select.value = policy.fallbackHarnessId;
    modeControl.select.value = policy.mode;
    preserveCheckbox.checked = policy.preservePermissions;
  };

  const savePatch = async (patch: {
    [K in keyof QuotaFailoverPolicy]?: QuotaFailoverPolicy[K] | undefined;
  }): Promise<void> => {
    const client = getClient();
    if (!client?.setQuotaFailoverPolicy) {
      statusText.textContent = "Host client unavailable.";
      return;
    }
    statusText.textContent = "Saving…";
    try {
      const updated = await client.setQuotaFailoverPolicy(patch);
      if (disposed) return;
      policy = updated;
      syncDom();
      statusText.textContent = "Saved";
    } catch {
      if (disposed) return;
      statusText.textContent = "Failed to save failover policy.";
    }
  };

  const onEnabledChange = () => void savePatch({ enabled: enabledCheckbox.checked });
  const onPrimaryChange = () =>
    void savePatch({ primaryHarnessId: harnessIdSchema.parse(primaryControl.select.value) });
  const onFallbackChange = () =>
    void savePatch({ fallbackHarnessId: harnessIdSchema.parse(fallbackControl.select.value) });
  const onModeChange = () =>
    void savePatch({ mode: modeControl.select.value as QuotaFailoverMode });
  const onPreserveChange = () => void savePatch({ preservePermissions: preserveCheckbox.checked });

  enabledCheckbox.addEventListener("change", onEnabledChange);
  primaryControl.select.addEventListener("change", onPrimaryChange);
  fallbackControl.select.addEventListener("change", onFallbackChange);
  modeControl.select.addEventListener("change", onModeChange);
  preserveCheckbox.addEventListener("change", onPreserveChange);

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
      // Keep default display if host does not support failover policy yet.
    }
  })();

  return {
    element: section,
    dispose(): void {
      disposed = true;
      enabledCheckbox.removeEventListener("change", onEnabledChange);
      primaryControl.select.removeEventListener("change", onPrimaryChange);
      fallbackControl.select.removeEventListener("change", onFallbackChange);
      modeControl.select.removeEventListener("change", onModeChange);
      preserveCheckbox.removeEventListener("change", onPreserveChange);
    },
  };
}
