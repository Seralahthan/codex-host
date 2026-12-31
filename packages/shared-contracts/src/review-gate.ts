import { z } from "zod";

import { harnessIdSchema, harnessThinkingOptionIdSchema, hostThreadIdSchema } from "./ids.js";
import { gitSnapshotMetadataSchema } from "./quota-failover.js";

const nonBlankTextSchema = z.string().refine((value) => value.trim().length > 0, {
  message: "Value must not be empty or whitespace",
});

export const REVIEW_GATE_START_METHOD = "codexhost/review-gate/start";
export const REVIEW_GATE_GET_METHOD = "codexhost/review-gate/get";
export const REVIEW_GATE_LIST_METHOD = "codexhost/review-gate/list";
export const REVIEW_GATE_DECIDE_METHOD = "codexhost/review-gate/decide";
export const REVIEW_GATE_CANCEL_METHOD = "codexhost/review-gate/cancel";
export const REVIEW_GATE_UPDATED_EVENT = "codexhost/review-gate/updated";

export const reviewFindingSeveritySchema = z.enum(["P0", "P1", "P2", "P3"]);
export type ReviewFindingSeverity = z.infer<typeof reviewFindingSeveritySchema>;

export const reviewFindingSchema = z
  .object({
    severity: reviewFindingSeveritySchema,
    file: nonBlankTextSchema.max(1_024),
    line: z.number().int().positive().optional(),
    summary: nonBlankTextSchema.max(2_048),
    evidence: nonBlankTextSchema.max(4_096),
  })
  .strict();

export type ReviewFinding = z.infer<typeof reviewFindingSchema>;

export const reviewLowSignalFindingSchema = z
  .object({
    severity: reviewFindingSeveritySchema.optional(),
    file: z.string().max(1_024).optional(),
    line: z.number().int().positive().optional(),
    summary: z.string().max(2_048),
    evidence: z.string().max(4_096).optional(),
    reason: nonBlankTextSchema.max(512),
  })
  .strict();

export type ReviewLowSignalFinding = z.infer<typeof reviewLowSignalFindingSchema>;

export const reviewCheckResultSchema = z
  .object({
    command: nonBlankTextSchema.max(2_048),
    exitCode: z.number().int(),
    passed: z.boolean(),
    stdoutTail: z.string().max(16_384),
    stderrTail: z.string().max(16_384),
    durationMs: z.number().int().nonnegative(),
  })
  .strict();

export type ReviewCheckResult = z.infer<typeof reviewCheckResultSchema>;

export const reviewVerdictDecisionSchema = z.enum([
  "APPROVED",
  "CHANGES_REQUESTED",
  "STALE_SNAPSHOT",
  "INVALID_VERDICT",
]);
export type ReviewVerdictDecision = z.infer<typeof reviewVerdictDecisionSchema>;

export const reviewVerdictSchema = z
  .object({
    decision: reviewVerdictDecisionSchema,
    summary: z.string().max(4_096),
    findings: z.array(reviewFindingSchema),
    lowSignalFindings: z.array(reviewLowSignalFindingSchema),
    snapshotHash: nonBlankTextSchema.max(128),
    verifiedSnapshotHash: nonBlankTextSchema.max(128).optional(),
    rawOutputTail: z.string().max(8_192).optional(),
  })
  .strict();

export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;

export const reviewGatePhaseSchema = z.enum([
  "worker_run",
  "harness_checks",
  "reviewer_run",
  "verdict_check",
  "worker_fix",
  "human_gate",
  "accepted",
  "rejected",
  "failed",
  "cancelled",
]);
export type ReviewGatePhase = z.infer<typeof reviewGatePhaseSchema>;

export const reviewGateRoundRecordSchema = z
  .object({
    round: z.number().int().min(1),
    snapshot: gitSnapshotMetadataSchema.optional(),
    checks: z.array(reviewCheckResultSchema),
    allChecksPassed: z.boolean(),
    reviewerThreadId: hostThreadIdSchema.optional(),
    verdict: reviewVerdictSchema.optional(),
    startedAtMs: z.number().int().nonnegative(),
    completedAtMs: z.number().int().nonnegative().optional(),
  })
  .strict();

export type ReviewGateRoundRecord = z.infer<typeof reviewGateRoundRecordSchema>;

export const reviewGateStartParamsSchema = z
  .object({
    workspacePath: nonBlankTextSchema.max(2_048),
    goal: nonBlankTextSchema.max(16_384),
    workerHarnessId: harnessIdSchema,
    workerModel: nonBlankTextSchema.max(1_024).optional(),
    workerThinkingOptionId: harnessThinkingOptionIdSchema.optional(),
    reviewerHarnessId: harnessIdSchema,
    reviewerModel: nonBlankTextSchema.max(1_024).optional(),
    reviewerThinkingOptionId: harnessThinkingOptionIdSchema.optional(),
    checkCommands: z.array(nonBlankTextSchema.max(2_048)).max(12).default([]),
    maxRounds: z.number().int().min(1).max(3).default(2),
    workerThreadId: hostThreadIdSchema.optional(),
  })
  .strict();

export type ReviewGateStartParams = z.infer<typeof reviewGateStartParamsSchema>;

export const reviewGateDecideParamsSchema = z
  .object({
    runId: nonBlankTextSchema.max(128),
    decision: z.enum(["accept", "reject"]),
    note: z.string().max(2_048).optional(),
  })
  .strict();

export type ReviewGateDecideParams = z.infer<typeof reviewGateDecideParamsSchema>;

export const reviewGateRunIdParamsSchema = z
  .object({
    runId: nonBlankTextSchema.max(128),
  })
  .strict();

export type ReviewGateRunIdParams = z.infer<typeof reviewGateRunIdParamsSchema>;

export const reviewGateRunSchema = z
  .object({
    runId: nonBlankTextSchema.max(128),
    phase: reviewGatePhaseSchema,
    config: reviewGateStartParamsSchema,
    currentRound: z.number().int().min(1),
    workerThreadId: hostThreadIdSchema.optional(),
    rounds: z.array(reviewGateRoundRecordSchema),
    humanDecision: z.enum(["accept", "reject"]).optional(),
    humanNote: z.string().max(2_048).optional(),
    logPath: nonBlankTextSchema.max(2_048).optional(),
    reportPath: nonBlankTextSchema.max(2_048).optional(),
    error: z.string().max(4_096).optional(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict();

export type ReviewGateRun = z.infer<typeof reviewGateRunSchema>;
