import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  harnessIdSchema,
  hostThreadIdSchema,
  quotaFailoverPolicyPatchSchema,
  type QuotaFailoverEvent,
  type QuotaFailoverResetAvailableEvent,
  type ThreadHandoffParams,
  type ThreadHandoffResult,
} from "@codexhost/shared-contracts";

const CLAUDE_ID = harnessIdSchema.parse("claude-code");
const AGY_ID = harnessIdSchema.parse("antigravity");
const THREAD_1 = hostThreadIdSchema.parse("thread-claude-1");
const THREAD_2 = hostThreadIdSchema.parse("thread-agy-2");
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  QuotaFailoverCoordinator,
  classifyFailoverTrigger,
  mapPermissionModeForFallback,
} from "../src/quota-failover.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function fakeHandoffResult(targetThreadId: string): ThreadHandoffResult {
  return {
    threadId: hostThreadIdSchema.parse(targetThreadId),
    handoff: {
      sourceThreadId: THREAD_1,
      sourceHarnessId: CLAUDE_ID,
      targetHarnessId: AGY_ID,
      totalTurns: 1,
      boundaryTurnNumber: 1,
      includedTurnNumbers: [1],
      omittedTurns: 0,
      preview: "<handoff_context>snapshot</handoff_context>",
      createdAtMs: 1_000,
      boundaryTurnStatus: "failed",
      failoverTrigger: "rateLimited",
    },
  };
}

describe("quota-failover", () => {
  it("classifies rateLimited and retryable quotaExhausted but ignores billing hard stops", () => {
    expect(
      classifyFailoverTrigger({
        code: "rateLimited",
        message: "Claude Code rate limit reached (resets at 2026-12-30T15:00:00.000Z)",
        retryable: true,
        resetsAt: "2026-12-30T15:00:00.000Z",
      }),
    ).toEqual({
      trigger: "rateLimited",
      reason: "Claude Code rate limit reached (resets at 2026-12-30T15:00:00.000Z)",
      resetsAt: "2026-12-30T15:00:00.000Z",
    });

    expect(
      classifyFailoverTrigger({
        code: "quotaExhausted",
        message: "Claude Code billing or credit limit reached",
        retryable: false,
      }),
    ).toBeNull();
  });

  it("maps permission modes safely without escalating to skip-permissions", () => {
    expect(mapPermissionModeForFallback("default", AGY_ID)).toBe("default");
    expect(mapPermissionModeForFallback("acceptEdits", AGY_ID)).toBe("accept-edits");
    expect(mapPermissionModeForFallback("auto", AGY_ID)).toBe("auto");
    expect(mapPermissionModeForFallback("bypassPermissions", AGY_ID)).toBe("auto");
    expect(mapPermissionModeForFallback(undefined, AGY_ID)).toBe("default");
  });

  it("auto-fails over from claude-code to antigravity, preserves permissions, prevents loops, and notifies on quota reset", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-failover-test-"));
    tempDirs.push(dir);
    const policyFilePath = path.join(dir, "quota-failover-policy.json");

    const handoffCalls: ThreadHandoffParams[] = [];
    const appliedPermissions: Array<{ threadId: string; mode: string }> = [];
    const triggeredEvents: QuotaFailoverEvent[] = [];
    const resetEvents: QuotaFailoverResetAvailableEvent[] = [];

    const coordinator = new QuotaFailoverCoordinator({
      policyFilePath,
      executeHandoff: async (params) => {
        handoffCalls.push(params);
        return fakeHandoffResult("thread-agy-2");
      },
      applyPermissionMode: async (threadId, mode) => {
        appliedPermissions.push({ threadId, mode });
      },
      onFailoverTriggered: (event) => triggeredEvents.push(event),
      onResetAvailable: (event) => resetEvents.push(event),
    });

    // Disabled by default
    const disabledOutcome = await coordinator.handleTurnFailure({
      sourceThreadId: THREAD_1,
      sourceHarnessId: CLAUDE_ID,
      error: { code: "rateLimited", retryable: true, message: "5-hour limit reached" },
    });
    expect(disabledOutcome.triggered).toBe(false);
    expect(disabledOutcome.skippedReason).toBe("policy_disabled");

    // Enable policy & verify persistence
    await coordinator.setPolicy({ enabled: true, mode: "auto" });
    // Partial patch (e.g. changing mode) must NOT reset enabled back to false
    const modePatch = quotaFailoverPolicyPatchSchema.parse({ mode: "prompt" });
    expect(modePatch.enabled).toBeUndefined();
    const afterModeChange = await coordinator.setPolicy(modePatch);
    expect(afterModeChange.enabled).toBe(true);
    expect(afterModeChange.mode).toBe("prompt");
    await coordinator.setPolicy({ mode: "auto" });

    const reloaded = new QuotaFailoverCoordinator({
      policyFilePath,
      executeHandoff: vi.fn(),
    });
    expect((await reloaded.loadPolicy()).enabled).toBe(true);

    // Trigger auto-failover
    const outcome = await coordinator.handleTurnFailure({
      sourceThreadId: THREAD_1,
      sourceHarnessId: CLAUDE_ID,
      sourcePermissionModeId: "default",
      lastTurnId: "turn-1",
      error: {
        code: "rateLimited",
        retryable: true,
        message: "Claude Code rate limit reached",
        resetsAt: "2026-12-30T15:00:00.000Z",
      },
      nowMs: 10_000,
    });

    expect(outcome.triggered).toBe(true);
    expect(handoffCalls).toHaveLength(1);
    expect(handoffCalls[0]).toMatchObject({
      sourceThreadId: THREAD_1,
      targetHarnessId: AGY_ID,
      allowIncompleteBoundary: true,
      includeGitSnapshot: true,
      failoverTrigger: "rateLimited",
      failoverResetsAt: "2026-12-30T15:00:00.000Z",
    });
    expect(appliedPermissions).toEqual([{ threadId: THREAD_2, mode: "default" }]);
    expect(triggeredEvents).toHaveLength(1);

    // Loop guard prevents consecutive failover on the newly created thread
    const secondOutcome = await coordinator.handleTurnFailure({
      sourceThreadId: THREAD_2,
      sourceHarnessId: CLAUDE_ID,
      error: { code: "rateLimited", retryable: true, message: "5-hour limit reached" },
    });
    expect(secondOutcome.triggered).toBe(false);
    expect(secondOutcome.skippedReason).toBe("max_consecutive_failovers_reached");

    // Quota reset emits failback notification once
    const emitted = coordinator.onPrimaryQuotaObserved({
      harnessId: CLAUDE_ID,
      usedPercent: 12,
      nowMs: 20_000,
    });
    expect(emitted).toHaveLength(1);
    expect(resetEvents).toHaveLength(1);
    expect(
      coordinator.onPrimaryQuotaObserved({
        harnessId: CLAUDE_ID,
        usedPercent: 10,
        nowMs: 30_000,
      }),
    ).toHaveLength(0);
  });

  it("supports per-provider fallback routing for any harness (including antigravity -> claude-code and explicit null disable)", async () => {
    const handoffCalls: ThreadHandoffParams[] = [];
    const coordinator = new QuotaFailoverCoordinator({
      initialPolicy: {
        enabled: true,
        fallbackByHarness: {
          "claude-code": AGY_ID,
          antigravity: CLAUDE_ID,
          codex: null,
        },
      },
      executeHandoff: async (params) => {
        handoffCalls.push(params);
        return fakeHandoffResult("thread-claude-fallback");
      },
    });

    // Antigravity hits limit -> fails over to Claude Code
    const agyOutcome = await coordinator.handleTurnFailure({
      sourceThreadId: hostThreadIdSchema.parse("thread-agy-origin"),
      sourceHarnessId: AGY_ID,
      error: { code: "quotaExhausted", retryable: true, message: "Antigravity 5h limit reached" },
    });
    expect(agyOutcome.triggered).toBe(true);
    expect(handoffCalls[0]?.targetHarnessId).toBe(CLAUDE_ID);

    // Codex is explicitly disabled (null) -> skipped cleanly
    const codexOutcome = await coordinator.handleTurnFailure({
      sourceThreadId: hostThreadIdSchema.parse("thread-codex-origin"),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      error: { code: "rateLimited", retryable: true, message: "Codex limit reached" },
    });
    expect(codexOutcome.triggered).toBe(false);
    expect(codexOutcome.skippedReason).toBe("no_fallback_configured");
  });

  it("supports per-provider handoff behavior (auto for one provider, prompt for another)", async () => {
    const handoffCalls: ThreadHandoffParams[] = [];
    const triggeredEvents: QuotaFailoverEvent[] = [];
    const coordinator = new QuotaFailoverCoordinator({
      initialPolicy: {
        enabled: true,
        mode: "auto",
        fallbackByHarness: {
          "claude-code": AGY_ID,
          antigravity: CLAUDE_ID,
        },
        modeByHarness: {
          "claude-code": "auto",
          antigravity: "prompt",
        },
      },
      executeHandoff: async (params) => {
        handoffCalls.push(params);
        return fakeHandoffResult("thread-auto-fallback");
      },
      onFailoverTriggered: (event) => triggeredEvents.push(event),
    });

    // Claude Code is configured as "auto" -> executes handoff immediately
    const claudeOutcome = await coordinator.handleTurnFailure({
      sourceThreadId: THREAD_1,
      sourceHarnessId: CLAUDE_ID,
      error: { code: "rateLimited", retryable: true, message: "Claude 5h limit reached" },
    });
    expect(claudeOutcome.triggered).toBe(true);
    expect(claudeOutcome.event?.mode).toBe("auto");
    expect(handoffCalls).toHaveLength(1);

    // Antigravity is configured as "prompt" -> emits prompt event without calling executeHandoff
    const agyOutcome = await coordinator.handleTurnFailure({
      sourceThreadId: hostThreadIdSchema.parse("thread-agy-prompt"),
      sourceHarnessId: AGY_ID,
      error: { code: "quotaExhausted", retryable: true, message: "Antigravity limit reached" },
    });
    expect(agyOutcome.triggered).toBe(true);
    expect(agyOutcome.event?.mode).toBe("prompt");
    expect(handoffCalls).toHaveLength(1);
    expect(triggeredEvents.map((e) => e.mode)).toEqual(["auto", "prompt"]);
  });
});
