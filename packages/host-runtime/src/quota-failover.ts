import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_QUOTA_FAILOVER_POLICY,
  hostTurnIdSchema,
  quotaFailoverPolicySchema,
  type HarnessId,
  type HostThreadId,
  type QuotaFailoverEvent,
  type QuotaFailoverPolicy,
  type QuotaFailoverResetAvailableEvent,
  type QuotaFailoverTrigger,
  type ThreadHandoffParams,
  type ThreadHandoffResult,
} from "@codexhost/shared-contracts";

export interface TurnFailureSignal {
  code?: string | undefined;
  message?: string | undefined;
  retryable?: boolean | undefined;
  resetsAt?: string | undefined;
}

export interface ClassifiedFailoverTrigger {
  trigger: Extract<QuotaFailoverTrigger, "rateLimited" | "quotaExhausted">;
  reason: string;
  resetsAt?: string | undefined;
}

const RATE_LIMIT_MESSAGE_RE = /\b(5[- ]?hour|rate[- ]?limit|usage[- ]?limit|too many requests)\b/iu;

/**
 * Classifies whether a turn failure represents a recoverable quota/rate-limit condition
 * eligible for automatic cross-harness failover. Billing/credit hard stops (`retryable: false`)
 * are intentionally excluded.
 */
export function classifyFailoverTrigger(
  error: TurnFailureSignal | null | undefined,
): ClassifiedFailoverTrigger | null {
  if (!error) return null;
  if (error.retryable === false) return null;

  const message = error.message?.trim() || "Usage limit reached";
  if (error.code === "rateLimited") {
    return {
      trigger: "rateLimited",
      reason: message,
      ...(error.resetsAt ? { resetsAt: error.resetsAt } : {}),
    };
  }
  if (error.code === "quotaExhausted") {
    return {
      trigger: "quotaExhausted",
      reason: message,
      ...(error.resetsAt ? { resetsAt: error.resetsAt } : {}),
    };
  }
  if (error.message && RATE_LIMIT_MESSAGE_RE.test(error.message)) {
    return {
      trigger: "rateLimited",
      reason: message,
      ...(error.resetsAt ? { resetsAt: error.resetsAt } : {}),
    };
  }
  return null;
}

/**
 * Maps a source harness permission mode to an equivalent safe permission mode on the
 * fallback harness, ensuring failover never silently escalates to `skip-permissions`.
 */
export function mapPermissionModeForFallback(
  sourceModeId: string | undefined,
  targetHarnessId: HarnessId,
): string | undefined {
  if (!sourceModeId) return targetHarnessId === "antigravity" ? "default" : undefined;
  const normalized = sourceModeId.trim().toLowerCase();
  if (targetHarnessId === "antigravity") {
    if (normalized === "default" || normalized === "ask") return "default";
    if (normalized === "accept-edits" || normalized === "acceptedits") return "accept-edits";
    if (normalized === "auto" || normalized === "auto-mode") return "auto";
    if (normalized === "plan") return "plan";
    if (normalized === "bypasspermissions" || normalized === "skip-permissions") {
      return "auto";
    }
    return "default";
  }
  if (targetHarnessId === "claude-code") {
    if (normalized === "default" || normalized === "ask") return "default";
    if (normalized === "accept-edits" || normalized === "acceptedits") return "acceptEdits";
    if (normalized === "auto" || normalized === "auto-mode") return "auto";
    if (normalized === "plan") return "plan";
    return "default";
  }
  return undefined;
}

export interface HandleTurnFailureInput {
  sourceThreadId: HostThreadId;
  sourceHarnessId: HarnessId;
  error: TurnFailureSignal | null | undefined;
  lastTurnId?: string | undefined;
  sourcePermissionModeId?: string | undefined;
  nowMs?: number | undefined;
}

export interface HandleTurnFailureOutcome {
  triggered: boolean;
  skippedReason?: string | undefined;
  event?: QuotaFailoverEvent | undefined;
  handoffResult?: ThreadHandoffResult | undefined;
  mappedPermissionModeId?: string | undefined;
}

interface TrackedFailover {
  sourceThreadId: HostThreadId;
  targetThreadId: HostThreadId;
  primaryHarnessId: HarnessId;
  fallbackHarnessId: HarnessId;
  resetsAtMs?: number | undefined;
  resetNotified: boolean;
}

export interface QuotaFailoverCoordinatorOptions {
  policyFilePath?: string | undefined;
  initialPolicy?: Partial<QuotaFailoverPolicy> | undefined;
  executeHandoff: (params: ThreadHandoffParams) => Promise<ThreadHandoffResult>;
  applyPermissionMode?: (threadId: HostThreadId, permissionModeId: string) => Promise<void>;
  onFailoverTriggered?: (event: QuotaFailoverEvent) => void;
  onResetAvailable?: (event: QuotaFailoverResetAvailableEvent) => void;
  diagnose?: (error: unknown) => void;
}

export class QuotaFailoverCoordinator {
  #policy: QuotaFailoverPolicy;
  readonly #policyFilePath?: string | undefined;
  readonly #executeHandoff: QuotaFailoverCoordinatorOptions["executeHandoff"];
  readonly #applyPermissionMode?: QuotaFailoverCoordinatorOptions["applyPermissionMode"];
  readonly #onFailoverTriggered?: QuotaFailoverCoordinatorOptions["onFailoverTriggered"];
  readonly #onResetAvailable?: QuotaFailoverCoordinatorOptions["onResetAvailable"];
  readonly #diagnose?: QuotaFailoverCoordinatorOptions["diagnose"];
  readonly #inFlightSources = new Set<string>();
  readonly #failoverDepthByThread = new Map<string, number>();
  readonly #trackedFailovers = new Map<string, TrackedFailover>();

  constructor(options: QuotaFailoverCoordinatorOptions) {
    this.#policy = quotaFailoverPolicySchema.parse({
      ...DEFAULT_QUOTA_FAILOVER_POLICY,
      ...(options.initialPolicy ?? {}),
    });
    this.#policyFilePath = options.policyFilePath;
    this.#executeHandoff = options.executeHandoff;
    this.#applyPermissionMode = options.applyPermissionMode;
    this.#onFailoverTriggered = options.onFailoverTriggered;
    this.#onResetAvailable = options.onResetAvailable;
    this.#diagnose = options.diagnose;
  }

  async loadPolicy(): Promise<QuotaFailoverPolicy> {
    if (!this.#policyFilePath) return this.getPolicy();
    try {
      const raw = await readFile(this.#policyFilePath, "utf8");
      const parsed = quotaFailoverPolicySchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.#policy = parsed.data;
      }
    } catch {
      // Missing or unreadable policy file safely falls back to defaults.
    }
    return this.getPolicy();
  }

  getPolicy(): QuotaFailoverPolicy {
    return { ...this.#policy };
  }

  async setPolicy(patch: {
    [K in keyof QuotaFailoverPolicy]?: QuotaFailoverPolicy[K] | undefined;
  }): Promise<QuotaFailoverPolicy> {
    const definedEntries = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    );
    const next = quotaFailoverPolicySchema.parse({
      ...this.#policy,
      ...definedEntries,
    });
    this.#policy = next;
    if (this.#policyFilePath) {
      await mkdir(path.dirname(this.#policyFilePath), { recursive: true });
      const tmpPath = `${this.#policyFilePath}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmpPath, this.#policyFilePath);
    }
    return this.getPolicy();
  }

  async handleTurnFailure(input: HandleTurnFailureInput): Promise<HandleTurnFailureOutcome> {
    const policy = this.#policy;
    if (!policy.enabled) {
      return { triggered: false, skippedReason: "policy_disabled" };
    }
    if (input.sourceHarnessId !== policy.primaryHarnessId) {
      return { triggered: false, skippedReason: "non_primary_harness" };
    }
    if (policy.fallbackHarnessId === input.sourceHarnessId) {
      return { triggered: false, skippedReason: "same_harness_fallback" };
    }

    const classified = classifyFailoverTrigger(input.error);
    if (!classified) {
      return { triggered: false, skippedReason: "not_rate_limit" };
    }

    const depth = this.#failoverDepthByThread.get(input.sourceThreadId) ?? 0;
    if (depth >= policy.maxConsecutiveFailovers) {
      return { triggered: false, skippedReason: "max_consecutive_failovers_reached" };
    }

    if (this.#inFlightSources.has(input.sourceThreadId)) {
      return { triggered: false, skippedReason: "failover_in_flight" };
    }

    const nowMs = Math.max(0, Math.trunc(input.nowMs ?? Date.now()));
    if (policy.mode === "prompt") {
      const event: QuotaFailoverEvent = {
        sourceThreadId: input.sourceThreadId,
        sourceHarnessId: input.sourceHarnessId,
        targetHarnessId: policy.fallbackHarnessId,
        trigger: classified.trigger,
        mode: "prompt",
        reason: classified.reason,
        ...(classified.resetsAt ? { resetsAt: classified.resetsAt } : {}),
        triggeredAtMs: nowMs,
      };
      this.#onFailoverTriggered?.(event);
      return { triggered: true, event };
    }

    this.#inFlightSources.add(input.sourceThreadId);
    try {
      const handoffParams: ThreadHandoffParams = {
        sourceThreadId: input.sourceThreadId,
        ...(input.lastTurnId ? { lastTurnId: hostTurnIdSchema.parse(input.lastTurnId) } : {}),
        targetHarnessId: policy.fallbackHarnessId,
        ...(policy.fallbackModel ? { targetModel: policy.fallbackModel } : {}),
        ...(policy.fallbackThinkingOptionId
          ? { targetThinkingOptionId: policy.fallbackThinkingOptionId }
          : {}),
        allowIncompleteBoundary: true,
        includeGitSnapshot: true,
        failoverTrigger: classified.trigger,
        ...(classified.resetsAt ? { failoverResetsAt: classified.resetsAt } : {}),
      };

      const handoffResult = await this.#executeHandoff(handoffParams);
      const mappedPermissionModeId = policy.preservePermissions
        ? mapPermissionModeForFallback(input.sourcePermissionModeId, policy.fallbackHarnessId)
        : undefined;

      if (mappedPermissionModeId && this.#applyPermissionMode) {
        try {
          await this.#applyPermissionMode(handoffResult.threadId, mappedPermissionModeId);
        } catch (error) {
          this.#diagnose?.(error);
        }
      }

      this.#failoverDepthByThread.set(handoffResult.threadId, depth + 1);
      const parsedResetMs = classified.resetsAt ? Date.parse(classified.resetsAt) : Number.NaN;
      this.#trackedFailovers.set(handoffResult.threadId, {
        sourceThreadId: input.sourceThreadId,
        targetThreadId: handoffResult.threadId,
        primaryHarnessId: input.sourceHarnessId,
        fallbackHarnessId: policy.fallbackHarnessId,
        ...(Number.isFinite(parsedResetMs) ? { resetsAtMs: parsedResetMs } : {}),
        resetNotified: false,
      });

      const event: QuotaFailoverEvent = {
        sourceThreadId: input.sourceThreadId,
        targetThreadId: handoffResult.threadId,
        sourceHarnessId: input.sourceHarnessId,
        targetHarnessId: policy.fallbackHarnessId,
        trigger: classified.trigger,
        mode: "auto",
        reason: classified.reason,
        ...(classified.resetsAt ? { resetsAt: classified.resetsAt } : {}),
        ...(handoffResult.handoff.gitSnapshot
          ? { gitSnapshot: handoffResult.handoff.gitSnapshot }
          : {}),
        triggeredAtMs: nowMs,
      };
      this.#onFailoverTriggered?.(event);
      return { triggered: true, event, handoffResult, mappedPermissionModeId };
    } finally {
      this.#inFlightSources.delete(input.sourceThreadId);
    }
  }

  /**
   * Checks whether any previously failed-over threads can now fail back because the
   * primary harness's 5-hour quota window has reset.
   */
  onPrimaryQuotaObserved(input: {
    harnessId: HarnessId;
    usedPercent?: number | undefined;
    nowMs?: number | undefined;
  }): QuotaFailoverResetAvailableEvent[] {
    const nowMs = Math.max(0, Math.trunc(input.nowMs ?? Date.now()));
    const emitted: QuotaFailoverResetAvailableEvent[] = [];
    for (const tracked of this.#trackedFailovers.values()) {
      if (tracked.resetNotified || tracked.primaryHarnessId !== input.harnessId) continue;
      const quotaRecovered = input.usedPercent !== undefined && input.usedPercent < 95;
      const resetTimePassed = tracked.resetsAtMs !== undefined && nowMs >= tracked.resetsAtMs;
      if (!quotaRecovered && !resetTimePassed) continue;

      tracked.resetNotified = true;
      const event: QuotaFailoverResetAvailableEvent = {
        sourceThreadId: tracked.sourceThreadId,
        targetThreadId: tracked.targetThreadId,
        primaryHarnessId: tracked.primaryHarnessId,
        fallbackHarnessId: tracked.fallbackHarnessId,
        resetObservedAtMs: nowMs,
      };
      emitted.push(event);
      this.#onResetAvailable?.(event);
    }
    return emitted;
  }
}
