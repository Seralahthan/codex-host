import type { HarnessPluginDescriptor } from "@codexhost/shared-contracts";
import type { RendererModelClient } from "../renderer-model-client.js";
import { createSettingsSelect, type SettingsSelectOption } from "./settings-select.js";

export type ReviewGateSettingsClient = Pick<
  RendererModelClient,
  "startReviewGate" | "getReviewGate" | "listReviewGates" | "decideReviewGate" | "cancelReviewGate"
>;

export interface ReviewGateAgentOption {
  readonly id: string;
  readonly name: string;
  readonly plugin?: HarnessPluginDescriptor | undefined;
}

export interface ReviewGateSectionHandle {
  readonly element: HTMLElement;
  updateAgents(agents: readonly ReviewGateAgentOption[]): void;
  dispose(): void;
}

interface StoredDefaults {
  workerHarnessId: string;
  reviewerHarnessId: string;
  maxRounds: number;
  defaultChecks: string;
}

const DEFAULTS_KEY = "codexhost.reviewGate.defaults";

const DEFAULT_AGENTS: readonly ReviewGateAgentOption[] = [
  { id: "claude-code", name: "Claude Code" },
  { id: "antigravity", name: "Antigravity CLI" },
  { id: "codex", name: "Codex" },
];

const MAX_ROUND_OPTIONS: readonly SettingsSelectOption[] = [
  { value: "1", label: "1 round" },
  { value: "2", label: "2 rounds" },
  { value: "3", label: "3 rounds" },
];

function loadDefaults(): StoredDefaults {
  const fallback: StoredDefaults = {
    workerHarnessId: "claude-code",
    reviewerHarnessId: "antigravity",
    maxRounds: 2,
    defaultChecks: "node --test",
  };
  try {
    const raw = globalThis.localStorage?.getItem(DEFAULTS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<StoredDefaults>;
    return {
      workerHarnessId: parsed.workerHarnessId || fallback.workerHarnessId,
      reviewerHarnessId: parsed.reviewerHarnessId || fallback.reviewerHarnessId,
      maxRounds:
        typeof parsed.maxRounds === "number" && parsed.maxRounds >= 1 && parsed.maxRounds <= 3
          ? Math.trunc(parsed.maxRounds)
          : fallback.maxRounds,
      defaultChecks:
        typeof parsed.defaultChecks === "string" ? parsed.defaultChecks : fallback.defaultChecks,
    };
  } catch {
    return fallback;
  }
}

export function createReviewGateSection(
  doc: Document,
  _getClient: () => ReviewGateSettingsClient | null | undefined,
  initialAgents?: readonly ReviewGateAgentOption[],
): ReviewGateSectionHandle {
  let disposed = false;
  let agents: readonly ReviewGateAgentOption[] =
    initialAgents && initialAgents.length > 0 ? [...initialAgents] : DEFAULT_AGENTS;
  const defaults = loadDefaults();
  let statusTimer: ReturnType<typeof setTimeout> | null = null;

  const section = doc.createElement("section");
  section.className = "settings-review-gate";
  section.dataset.reviewGateSettings = "true";
  const headingId = "codexhost-delegation-review-gate-title";
  section.setAttribute("aria-labelledby", headingId);

  const head = doc.createElement("div");
  head.className = "settings-delegation__section-head settings-failover__section-head";
  const title = doc.createElement("h2");
  title.id = headingId;
  title.textContent = "Review Gate defaults";

  const statusPill = doc.createElement("span");
  statusPill.className = "settings-failover__status";
  statusPill.setAttribute("role", "status");
  head.append(title, statusPill);

  const group = doc.createElement("div");
  group.className = "settings-delegation__group settings-review-gate__group";

  const persistDefaults = (): void => {
    try {
      globalThis.localStorage?.setItem(DEFAULTS_KEY, JSON.stringify(defaults));
      if (statusTimer !== null) clearTimeout(statusTimer);
      statusPill.textContent = "Saved";
      statusPill.dataset.tone = "saved";
      statusTimer = setTimeout(() => {
        if (disposed) return;
        statusPill.textContent = "";
        statusPill.dataset.tone = "idle";
      }, 1_800);
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  };

  const agentsRow = doc.createElement("div");
  agentsRow.className = "settings-review-gate__row";

  const workerSelect = createSettingsSelect(doc, {
    className: "settings-delegation__select",
    minPopoverWidth: 165,
    onChange: (value) => {
      defaults.workerHarnessId = value;
      persistDefaults();
    },
  });
  workerSelect.setAriaLabel("Default Review Gate worker");

  const reviewerSelect = createSettingsSelect(doc, {
    className: "settings-delegation__select",
    minPopoverWidth: 165,
    onChange: (value) => {
      defaults.reviewerHarnessId = value;
      persistDefaults();
    },
  });
  reviewerSelect.setAriaLabel("Default Review Gate reviewer");

  const roundsSelect = createSettingsSelect(doc, {
    className: "settings-delegation__select",
    minPopoverWidth: 112,
    onChange: (value) => {
      defaults.maxRounds = Math.min(3, Math.max(1, Number(value) || 2));
      persistDefaults();
    },
  });
  roundsSelect.setAriaLabel("Default maximum fix rounds");
  roundsSelect.setOptions(MAX_ROUND_OPTIONS, String(defaults.maxRounds));

  const makeField = (labelText: string, control: HTMLElement): HTMLElement => {
    const wrap = doc.createElement("div");
    wrap.className = "settings-review-gate__field";
    const lbl = doc.createElement("span");
    lbl.className = "settings-review-gate__label";
    lbl.textContent = labelText;
    wrap.append(lbl, control);
    return wrap;
  };

  agentsRow.append(
    makeField("Default Worker", workerSelect.trigger),
    makeField("Default Read-only Reviewer", reviewerSelect.trigger),
    makeField("Default Max rounds", roundsSelect.trigger),
  );

  const checksRow = doc.createElement("div");
  checksRow.className = "settings-review-gate__inputs";
  const checksInput = doc.createElement("input");
  checksInput.type = "text";
  checksInput.className = "settings-review-gate__input";
  checksInput.value = defaults.defaultChecks;
  checksInput.placeholder = "Default verification commands (comma-separated, e.g. node --test)";
  checksInput.setAttribute("aria-label", "Default verification commands");
  const onChecksChange = () => {
    defaults.defaultChecks = checksInput.value.trim();
    persistDefaults();
  };
  checksInput.addEventListener("change", onChecksChange);
  checksRow.append(makeField("Default Harness checks", checksInput));

  group.append(agentsRow, checksRow);

  const footnote = doc.createElement("div");
  footnote.className = "settings-delegation__footnote";
  footnote.textContent =
    "Launch and monitor Review Gate runs from the Review Gate item in the left sidebar.";

  section.append(head, group, footnote);

  const syncAgentSelects = (): void => {
    const opts: SettingsSelectOption[] = agents.map((a) => ({ value: a.id, label: a.name }));
    if (!opts.some((o) => o.value === defaults.workerHarnessId)) {
      defaults.workerHarnessId = opts[0]?.value ?? "claude-code";
    }
    if (!opts.some((o) => o.value === defaults.reviewerHarnessId)) {
      defaults.reviewerHarnessId =
        opts.find((o) => o.value !== defaults.workerHarnessId)?.value ?? defaults.workerHarnessId;
    }
    workerSelect.setOptions(opts, defaults.workerHarnessId);
    reviewerSelect.setOptions(opts, defaults.reviewerHarnessId);
  };

  syncAgentSelects();

  return {
    element: section,
    updateAgents(nextAgents: readonly ReviewGateAgentOption[]): void {
      if (disposed) return;
      agents = nextAgents.length > 0 ? [...nextAgents] : DEFAULT_AGENTS;
      syncAgentSelects();
    },
    dispose(): void {
      disposed = true;
      if (statusTimer !== null) clearTimeout(statusTimer);
      checksInput.removeEventListener("change", onChecksChange);
      workerSelect.dispose();
      reviewerSelect.dispose();
      roundsSelect.dispose();
    },
  };
}
