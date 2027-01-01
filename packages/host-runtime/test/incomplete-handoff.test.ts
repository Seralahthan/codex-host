import { harnessIdSchema } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";

const CLAUDE_ID = harnessIdSchema.parse("claude-code");
const AGY_ID = harnessIdSchema.parse("antigravity");

import {
  MAX_HANDOFF_BYTES,
  buildThreadHandoffPackage,
  utf8ByteLength,
} from "../src/thread-handoff.js";
import type { GitSnapshotPacket } from "../src/snapshot-packet.js";

const SAMPLE_SNAPSHOT: GitSnapshotPacket = {
  cwd: "/tmp/demo-repo",
  diffStat: " src/index.ts | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)",
  diffPatch: "--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-old\n+new",
  diffTruncated: false,
  untrackedFiles: ["src/new-helper.ts"],
  metadata: {
    baseCommit: "abcdef1234567890abcdef1234567890abcdef12",
    snapshotHash: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    dirty: true,
    changedFilesCount: 2,
    capturedAtMs: 1_700_000_000_000,
  },
};

describe("incomplete-turn handoff with Git snapshot", () => {
  const interruptedTurns = [
    {
      id: "turn-1",
      status: "interrupted",
      items: [
        {
          type: "userMessage",
          content: [{ type: "text", text: "Implement rate-limit failover in the harness." }],
        },
        {
          type: "agentMessage",
          text: "I started updating src/index.ts before hitting the 5-hour limit.",
        },
      ],
    },
  ];

  it("still rejects inProgress turns when allowIncompleteBoundary is omitted", () => {
    const result = buildThreadHandoffPackage({
      sourceThreadId: "thread-claude-1",
      sourceHarnessId: CLAUDE_ID,
      targetHarnessId: AGY_ID,
      cwd: "/tmp/demo-repo",
      turns: [{ ...interruptedTurns[0]!, status: "inProgress" }],
    });
    expect(result.ok).toBe(false);
  });

  it("builds a bounded SnapshotPacket handoff for interrupted/failed turns when enabled", () => {
    const result = buildThreadHandoffPackage({
      sourceThreadId: "thread-claude-1",
      sourceHarnessId: CLAUDE_ID,
      targetHarnessId: AGY_ID,
      cwd: "/tmp/demo-repo",
      turns: interruptedTurns,
      allowIncompleteBoundary: true,
      gitSnapshot: SAMPLE_SNAPSHOT,
      failoverTrigger: "rateLimited",
      failoverResetsAt: "2026-12-30T15:00:00.000Z",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(utf8ByteLength(result.value.contextText)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
    expect(result.value.contextText).toContain("## Continuation Notice");
    expect(result.value.contextText).toContain("## Git Working Tree Snapshot");
    expect(result.value.contextText).toContain("src/new-helper.ts");
    expect(result.value.metadata.boundaryTurnStatus).toBe("interrupted");
    expect(result.value.metadata.failoverTrigger).toBe("rateLimited");
    expect(result.value.metadata.failoverResetsAt).toBe("2026-12-30T15:00:00.000Z");
    expect(result.value.metadata.gitSnapshot).toEqual(SAMPLE_SNAPSHOT.metadata);
  });
});
