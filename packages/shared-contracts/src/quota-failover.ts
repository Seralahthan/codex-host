import { z } from "zod";

import { harnessIdSchema, harnessThinkingOptionIdSchema, hostThreadIdSchema } from "./ids.js";

const nonBlankTextSchema = z.string().refine((value) => value.trim().length > 0, {
  message: "Value must not be empty or whitespace",
});

export const QUOTA_FAILOVER_GET_POLICY_METHOD = "codexhost/quota-failover/policy/get";
export const QUOTA_FAILOVER_SET_POLICY_METHOD = "codexhost/quota-failover/policy/set";
export const QUOTA_FAILOVER_TRIGGERED_EVENT = "codexhost/quota-failover/triggered";
export const QUOTA_FAILOVER_RESET_AVAILABLE_EVENT = "codexhost/quota-failover/reset-available";

export const quotaFailoverModeSchema = z.enum(["auto", "prompt"]);
export type QuotaFailoverMode = z.infer<typeof quotaFailoverModeSchema>;

export const quotaFailoverTriggerSchema = z.enum([
  "rateLimited",
  "quotaExhausted",
  "manual_interrupted",
]);
export type QuotaFailoverTrigger = z.infer<typeof quotaFailoverTriggerSchema>;

export const gitSnapshotMetadataSchema = z
  .object({
    baseCommit: nonBlankTextSchema.max(128),
    snapshotHash: nonBlankTextSchema.max(128),
    dirty: z.boolean(),
    changedFilesCount: z.number().int().min(0),
    capturedAtMs: z.number().int().nonnegative(),
  })
  .strict();

export type GitSnapshotMetadata = z.infer<typeof gitSnapshotMetadataSchema>;

const DEFAULT_PRIMARY_HARNESS_ID = harnessIdSchema.parse("claude-code");
const DEFAULT_FALLBACK_HARNESS_ID = harnessIdSchema.parse("antigravity");

export const quotaFailoverFallbackMapSchema = z.record(
  z.string().min(1).max(128),
  harnessIdSchema.nullable(),
);
export type QuotaFailoverFallbackMap = z.infer<typeof quotaFailoverFallbackMapSchema>;

export const quotaFailoverModeMapSchema = z.record(
  z.string().min(1).max(128),
  quotaFailoverModeSchema,
);
export type QuotaFailoverModeMap = z.infer<typeof quotaFailoverModeMapSchema>;

export const quotaFailoverPolicySchema = z
  .object({
    enabled: z.boolean().default(false),
    primaryHarnessId: harnessIdSchema.default(DEFAULT_PRIMARY_HARNESS_ID),
    fallbackHarnessId: harnessIdSchema.default(DEFAULT_FALLBACK_HARNESS_ID),
    /** Per-provider fallback target map (e.g. `{ "claude-code": "antigravity", "antigravity": "claude-code" }`). */
    fallbackByHarness: quotaFailoverFallbackMapSchema.optional(),
    /** Per-provider handoff behavior map (e.g. `{ "claude-code": "auto", "antigravity": "prompt" }`). */
    modeByHarness: quotaFailoverModeMapSchema.optional(),
    fallbackModel: nonBlankTextSchema.max(1_024).optional(),
    fallbackThinkingOptionId: harnessThinkingOptionIdSchema.optional(),
    mode: quotaFailoverModeSchema.default("auto"),
    preservePermissions: z.boolean().default(true),
    maxConsecutiveFailovers: z.number().int().min(1).max(3).default(1),
  })
  .strict();

export type QuotaFailoverPolicy = z.infer<typeof quotaFailoverPolicySchema>;

export const quotaFailoverPolicyPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    primaryHarnessId: harnessIdSchema.optional(),
    fallbackHarnessId: harnessIdSchema.optional(),
    fallbackByHarness: quotaFailoverFallbackMapSchema.optional(),
    modeByHarness: quotaFailoverModeMapSchema.optional(),
    fallbackModel: nonBlankTextSchema.max(1_024).optional(),
    fallbackThinkingOptionId: harnessThinkingOptionIdSchema.optional(),
    mode: quotaFailoverModeSchema.optional(),
    preservePermissions: z.boolean().optional(),
    maxConsecutiveFailovers: z.number().int().min(1).max(3).optional(),
  })
  .strict();

export type QuotaFailoverPolicyPatch = z.infer<typeof quotaFailoverPolicyPatchSchema>;

export const DEFAULT_QUOTA_FAILOVER_POLICY: QuotaFailoverPolicy = {
  enabled: false,
  primaryHarnessId: DEFAULT_PRIMARY_HARNESS_ID,
  fallbackHarnessId: DEFAULT_FALLBACK_HARNESS_ID,
  fallbackByHarness: {
    "claude-code": DEFAULT_FALLBACK_HARNESS_ID,
    antigravity: DEFAULT_PRIMARY_HARNESS_ID,
  },
  mode: "auto",
  preservePermissions: true,
  maxConsecutiveFailovers: 1,
};

/**
 * Resolves the configured fallback harness for `sourceHarnessId`.
 * Checks `fallbackByHarness[sourceHarnessId]` first (where `null` explicitly disables
 * failover for that provider), then falls back to legacy `primaryHarnessId -> fallbackHarnessId`.
 */
export function resolveQuotaFailoverTarget(
  policy: QuotaFailoverPolicy,
  sourceHarnessId: string,
): z.infer<typeof harnessIdSchema> | null {
  if (policy.fallbackByHarness && Object.hasOwn(policy.fallbackByHarness, sourceHarnessId)) {
    const mapped = policy.fallbackByHarness[sourceHarnessId];
    return mapped && mapped !== sourceHarnessId ? mapped : null;
  }
  if (sourceHarnessId === policy.primaryHarnessId && policy.fallbackHarnessId !== sourceHarnessId) {
    return policy.fallbackHarnessId;
  }
  return null;
}

/**
 * Resolves the handoff mode (`auto` vs `prompt`) for `sourceHarnessId`,
 * checking `modeByHarness[sourceHarnessId]` first and falling back to global `policy.mode`.
 */
export function resolveQuotaFailoverMode(
  policy: QuotaFailoverPolicy,
  sourceHarnessId: string,
): QuotaFailoverMode {
  if (policy.modeByHarness && Object.hasOwn(policy.modeByHarness, sourceHarnessId)) {
    return policy.modeByHarness[sourceHarnessId] ?? policy.mode;
  }
  return policy.mode;
}

export const quotaFailoverEventSchema = z
  .object({
    sourceThreadId: hostThreadIdSchema,
    targetThreadId: hostThreadIdSchema.optional(),
    sourceHarnessId: harnessIdSchema,
    targetHarnessId: harnessIdSchema,
    trigger: quotaFailoverTriggerSchema,
    mode: quotaFailoverModeSchema,
    reason: nonBlankTextSchema.max(1_024),
    resetsAt: nonBlankTextSchema.max(128).optional(),
    gitSnapshot: gitSnapshotMetadataSchema.optional(),
    triggeredAtMs: z.number().int().nonnegative(),
  })
  .strict();

export type QuotaFailoverEvent = z.infer<typeof quotaFailoverEventSchema>;

export const quotaFailoverResetAvailableEventSchema = z
  .object({
    sourceThreadId: hostThreadIdSchema,
    targetThreadId: hostThreadIdSchema,
    primaryHarnessId: harnessIdSchema,
    fallbackHarnessId: harnessIdSchema,
    resetObservedAtMs: z.number().int().nonnegative(),
  })
  .strict();

export type QuotaFailoverResetAvailableEvent = z.infer<
  typeof quotaFailoverResetAvailableEventSchema
>;
