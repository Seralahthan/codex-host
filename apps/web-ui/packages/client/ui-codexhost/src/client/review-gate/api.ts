import {
  REVIEW_GATE_CANCEL_METHOD,
  REVIEW_GATE_DECIDE_METHOD,
  REVIEW_GATE_GET_METHOD,
  REVIEW_GATE_LIST_METHOD,
  REVIEW_GATE_START_METHOD,
  reviewGateRunSchema,
  type ReviewGateRun,
  type ReviewGateStartParams,
} from "@codexhost/shared-contracts";

export interface ReviewGateDefaults {
  readonly workerHarnessId: string;
  readonly workerModel: string;
  readonly workerThinking: string;
  readonly reviewerHarnessId: string;
  readonly reviewerModel: string;
  readonly reviewerThinking: string;
  readonly maxRounds: number;
  readonly defaultChecks: string;
}

const DEFAULTS_STORAGE_KEY = "codexhost.reviewGate.defaults";

export const DEFAULT_REVIEW_GATE_DEFAULTS: ReviewGateDefaults = {
  workerHarnessId: "claude-code",
  workerModel: "",
  workerThinking: "",
  reviewerHarnessId: "antigravity",
  reviewerModel: "",
  reviewerThinking: "",
  maxRounds: 2,
  defaultChecks: "node --test",
};

export function loadReviewGateDefaults(): ReviewGateDefaults {
  try {
    const raw = window.localStorage.getItem(DEFAULTS_STORAGE_KEY);
    if (!raw) return DEFAULT_REVIEW_GATE_DEFAULTS;
    const parsed = JSON.parse(raw) as Partial<ReviewGateDefaults>;
    return {
      workerHarnessId:
        typeof parsed.workerHarnessId === "string" && parsed.workerHarnessId.trim()
          ? parsed.workerHarnessId
          : DEFAULT_REVIEW_GATE_DEFAULTS.workerHarnessId,
      workerModel: typeof parsed.workerModel === "string" ? parsed.workerModel : "",
      workerThinking: typeof parsed.workerThinking === "string" ? parsed.workerThinking : "",
      reviewerHarnessId:
        typeof parsed.reviewerHarnessId === "string" && parsed.reviewerHarnessId.trim()
          ? parsed.reviewerHarnessId
          : DEFAULT_REVIEW_GATE_DEFAULTS.reviewerHarnessId,
      reviewerModel: typeof parsed.reviewerModel === "string" ? parsed.reviewerModel : "",
      reviewerThinking: typeof parsed.reviewerThinking === "string" ? parsed.reviewerThinking : "",
      maxRounds:
        typeof parsed.maxRounds === "number" && parsed.maxRounds >= 1 && parsed.maxRounds <= 3
          ? Math.trunc(parsed.maxRounds)
          : DEFAULT_REVIEW_GATE_DEFAULTS.maxRounds,
      defaultChecks:
        typeof parsed.defaultChecks === "string"
          ? parsed.defaultChecks
          : DEFAULT_REVIEW_GATE_DEFAULTS.defaultChecks,
    };
  } catch {
    return DEFAULT_REVIEW_GATE_DEFAULTS;
  }
}

export function saveReviewGateDefaults(next: Partial<ReviewGateDefaults>): void {
  try {
    const current = loadReviewGateDefaults();
    window.localStorage.setItem(DEFAULTS_STORAGE_KEY, JSON.stringify({ ...current, ...next }));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

async function reviewGateCall<TResult>(
  method: string,
  params: Record<string, unknown>,
): Promise<TResult> {
  const response = await fetch("/api/ch/v1/rpc", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method,
      params,
    }),
  });
  const payload = (await response.json().catch(() => null)) as {
    result?: TResult;
    error?: { message?: string };
  } | null;
  if (!response.ok || payload?.error) {
    throw new Error(payload?.error?.message ?? `Review Gate request failed (${response.status})`);
  }
  return payload?.result as TResult;
}

export const reviewGateApi = {
  async list(): Promise<ReviewGateRun[]> {
    const raw = await reviewGateCall<unknown>(REVIEW_GATE_LIST_METHOD, {});
    return Array.isArray(raw) ? raw.map((item) => reviewGateRunSchema.parse(item)) : [];
  },
  async get(runId: string): Promise<ReviewGateRun> {
    return reviewGateRunSchema.parse(await reviewGateCall(REVIEW_GATE_GET_METHOD, { runId }));
  },
  async start(params: ReviewGateStartParams): Promise<ReviewGateRun> {
    return reviewGateRunSchema.parse(
      await reviewGateCall(REVIEW_GATE_START_METHOD, params as unknown as Record<string, unknown>),
    );
  },
  async decide(
    runId: string,
    decision: "accept" | "reject",
    note?: string,
  ): Promise<ReviewGateRun> {
    return reviewGateRunSchema.parse(
      await reviewGateCall(REVIEW_GATE_DECIDE_METHOD, {
        runId,
        decision,
        ...(note ? { note } : {}),
      }),
    );
  },
  async cancel(runId: string): Promise<ReviewGateRun> {
    return reviewGateRunSchema.parse(await reviewGateCall(REVIEW_GATE_CANCEL_METHOD, { runId }));
  },
};
