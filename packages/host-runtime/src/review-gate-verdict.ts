import {
  reviewFindingSeveritySchema,
  type ReviewFinding,
  type ReviewLowSignalFinding,
  type ReviewVerdict,
} from "@codexhost/shared-contracts";

const JSON_FENCE_RE = /```(?:json)?\s*([\s\S]*?)```/giu;
const MAX_RAW_TAIL = 4_096;

function extractJsonCandidate(rawText: string): unknown | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Prefer the last fenced JSON block if the reviewer emitted prose before the verdict block.
  const fencedMatches = [...trimmed.matchAll(JSON_FENCE_RE)];
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fencedMatches[i]?.[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Try earlier block
    }
  }

  // Fallback: try parsing the whole string or the outermost `{ ... }` object.
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Parses a reviewer's structured JSON verdict and enforces evidence rules:
 * findings missing a concrete `file` or `evidence` are quarantined into `lowSignalFindings`
 * and do NOT auto-trigger another worker fix round.
 */
export function parseReviewerVerdict(rawText: string, expectedSnapshotHash: string): ReviewVerdict {
  const rawOutputTail =
    rawText.length > MAX_RAW_TAIL ? `…${rawText.slice(-MAX_RAW_TAIL)}` : rawText;
  const parsed = extractJsonCandidate(rawText);

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      decision: "INVALID_VERDICT",
      summary: "Reviewer did not emit a valid JSON verdict block.",
      findings: [],
      lowSignalFindings: [],
      snapshotHash: expectedSnapshotHash,
      rawOutputTail,
    };
  }

  const obj = parsed as Record<string, unknown>;
  const rawDecision = typeof obj.decision === "string" ? obj.decision.trim().toUpperCase() : "";
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";

  if (rawDecision !== "APPROVED" && rawDecision !== "CHANGES_REQUESTED") {
    return {
      decision: "INVALID_VERDICT",
      summary: summary || `Unexpected verdict decision: "${rawDecision || "missing"}"`,
      findings: [],
      lowSignalFindings: [],
      snapshotHash: expectedSnapshotHash,
      rawOutputTail,
    };
  }

  const findings: ReviewFinding[] = [];
  const lowSignalFindings: ReviewLowSignalFinding[] = [];
  const rawFindings = Array.isArray(obj.findings) ? obj.findings : [];

  for (const item of rawFindings) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const parsedSeverity = reviewFindingSeveritySchema.safeParse(
      typeof rec.severity === "string" ? rec.severity.trim().toUpperCase() : "",
    );
    const file = typeof rec.file === "string" ? rec.file.trim() : "";
    const line =
      typeof rec.line === "number" && Number.isInteger(rec.line) && rec.line > 0
        ? rec.line
        : undefined;
    const findingSummary = typeof rec.summary === "string" ? rec.summary.trim() : "";
    const evidence = typeof rec.evidence === "string" ? rec.evidence.trim() : "";

    if (!file || !evidence || !findingSummary) {
      const missing: string[] = [];
      if (!file) missing.push("file");
      if (!evidence) missing.push("evidence");
      if (!findingSummary) missing.push("summary");
      lowSignalFindings.push({
        ...(parsedSeverity.success ? { severity: parsedSeverity.data } : {}),
        ...(file ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        summary: findingSummary || "(no summary provided)",
        ...(evidence ? { evidence } : {}),
        reason: `Missing required ${missing.join(", ")} field(s); flagged as low-signal`,
      });
      continue;
    }

    findings.push({
      severity: parsedSeverity.success ? parsedSeverity.data : "P2",
      file,
      ...(line !== undefined ? { line } : {}),
      summary: findingSummary,
      evidence,
    });
  }

  return {
    decision: rawDecision,
    summary: summary || (rawDecision === "APPROVED" ? "Approved." : "Changes requested."),
    findings,
    lowSignalFindings,
    snapshotHash: expectedSnapshotHash,
    rawOutputTail,
  };
}
