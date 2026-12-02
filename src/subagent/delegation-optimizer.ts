/**
 * Subagent Delegation Optimization Suite
 * (ISSUE-32: Brief Optimizer, ISSUE-33: Return Value Compressor, ISSUE-35: Background Poll Optimizer).
 */

import { cacheSet } from "../utils/cache.js";
import { pruneJsonText } from "../utils/json-pruner.js";
import { estimateTokens } from "../utils/tokens.js";

// ── ISSUE-32: Subagent Brief Optimizer ───────────────────────────────────────

export interface BriefOptimizeOptions {
  /** Task role hint for tight output contract */
  role?: string;
  /** File paths referenced or owned by the subagent */
  targetFiles?: string[];
  /** Target output token ceiling for the child agent's final reply (default: 300) */
  replyBudgetTokens?: number;
  /** Max inline code lines kept verbatim before collapsing into file/line pointers (default: 18) */
  maxInlineCodeLines?: number;
}

export interface BriefOptimizeResult {
  optimizedBrief: string;
  originalTokens: number;
  optimizedTokens: number;
  tokensSaved: number;
  reductionPercent: string;
  strippedFillerCount: number;
  collapsedCodeBlocks: number;
  deduplicatedLines: number;
}

const FILLER_PHRASES_RE =
  /^(?:please\s+(?:make\s+sure\s+to\s+|note\s+that\s+|be\s+careful\s+to\s+)?|remember\s+to\s+|as\s+(?:we\s+)?mentioned\s+(?:earlier|above|before)[,:]?\s*|for\s+context[,:]?\s*|when\s+you\s+(?:get\s+a\s+chance|are\s+done)[,:]?\s*)/i;

/**
 * Compress a parent->child subagent brief by stripping conversational filler,
 * deduplicating repeated instructions, replacing oversized inline code dumps
 * with pointer hints, and appending an explicit concise return-budget contract.
 */
export function optimizeSubagentBrief(
  rawBrief: string,
  options: BriefOptimizeOptions = {},
): BriefOptimizeResult {
  const originalTokens = estimateTokens(rawBrief);
  const maxInlineLines = options.maxInlineCodeLines ?? 18;
  const replyBudget = options.replyBudgetTokens ?? 300;

  let strippedFillerCount = 0;
  let collapsedCodeBlocks = 0;
  let deduplicatedLines = 0;

  // 1. Collapse oversized fenced code blocks
  const withoutBigFences = rawBrief.replace(
    /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g,
    (_full, lang: string, body: string) => {
      const lines = body.split(/\r?\n/);
      if (lines.length <= maxInlineLines) {
        return `\`\`\`${lang}\n${body}\`\`\``;
      }
      collapsedCodeBlocks += 1;
      const head = lines.slice(0, 6).join("\n");
      return `\`\`\`${lang}\n${head}\n... [${lines.length - 6} lines collapsed — inspect source file with smart_read/symbol_lookup]\n\`\`\``;
    },
  );

  // 2. Strip polite filler prefixes & deduplicate repeated lines
  const seen = new Set<string>();
  const cleanedLines: string[] = [];

  for (const rawLine of withoutBigFences.split(/\r?\n/)) {
    let line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] !== "") {
        cleanedLines.push("");
      }
      continue;
    }

    if (FILLER_PHRASES_RE.test(trimmed)) {
      const stripped = trimmed.replace(FILLER_PHRASES_RE, "").trim();
      if (stripped.length > 0) {
        strippedFillerCount += 1;
        line = stripped.charAt(0).toUpperCase() + stripped.slice(1);
      } else {
        strippedFillerCount += 1;
        continue;
      }
    }

    const norm = line.trim().toLowerCase().replace(/\s+/g, " ");
    if (norm.length > 15 && !norm.startsWith("```")) {
      if (seen.has(norm)) {
        deduplicatedLines += 1;
        continue;
      }
      seen.add(norm);
    }

    cleanedLines.push(line);
  }

  const parts: string[] = [cleanedLines.join("\n").trim()];
  if (options.targetFiles && options.targetFiles.length > 0) {
    parts.push(`Scope files: ${options.targetFiles.join(", ")}`);
  }
  const roleTag = options.role ? ` (${options.role})` : "";
  parts.push(
    `Output contract${roleTag}: <= ${replyBudget} tokens; state only status, changed/inspected files, and key findings or errors.`,
  );

  const optimizedBrief = parts.filter(Boolean).join("\n\n");
  const optimizedTokens = estimateTokens(optimizedBrief);
  const tokensSaved = Math.max(0, originalTokens - optimizedTokens);
  const pct =
    originalTokens > 0 ? ((tokensSaved / originalTokens) * 100).toFixed(1) : "0.0";

  return {
    optimizedBrief,
    originalTokens,
    optimizedTokens,
    tokensSaved,
    reductionPercent: `${pct}%`,
    strippedFillerCount,
    collapsedCodeBlocks,
    deduplicatedLines,
  };
}

// ── ISSUE-33: Subagent Return Value Compressor ───────────────────────────────

export interface CompressReturnResult {
  status: "completed" | "failed" | "blocked" | "partial";
  compressed: string;
  originalTokens: number;
  compressedTokens: number;
  tokensSaved: number;
  reductionPercent: string;
  cacheKey?: string;
}

const FILE_REF_RE = /\b(?:src|tests|app|lib|pkg|cmd|plugin|docs)\/[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]{1,8}\b/g;

/**
 * Compress a verbose subagent return payload into an essential handoff summary
 * (status, key results, touched files, checks, unresolved errors), spilling the
 * full raw return into `token_cache` when compressed significantly.
 */
export function compressSubagentReturn(
  rawReturn: string,
  options: { label?: string; maxTokens?: number } = {},
): CompressReturnResult {
  const originalTokens = estimateTokens(rawReturn);
  const maxTokens = options.maxTokens ?? 400;

  // Handle JSON return payloads structurally first
  const jsonTry = pruneJsonText(rawReturn, { maxArrayItems: 5, maxStringChars: 160 });
  const workingText = jsonTry.isJson && jsonTry.tokensSaved > 0 ? jsonTry.prunedText : rawReturn;

  const lines = workingText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const lowerAll = workingText.toLowerCase();

  const status: CompressReturnResult["status"] = /\bblocked\b|\bquota\b|\bmissing credential/i.test(lowerAll)
    ? "blocked"
    : /\bfailed\b|\bexception\b|\bfatal\b|exit code [1-9]/i.test(lowerAll)
      ? "failed"
      : /\bpartial\b|\btodo\b|\bincomplete\b/i.test(lowerAll)
        ? "partial"
        : "completed";

  const files = [...new Set(rawReturn.match(FILE_REF_RE) ?? [])].slice(0, 15);
  const checkLines = [...new Set(
    lines.filter((l) => /(\d+\s+passed|\d+\s+failed|exit(?:ed)? with code|tsc|vitest|pytest|passed \()/i.test(l)),
  )].slice(-4);
  const errorLines = [...new Set(
    lines.filter((l) => /^(?:error:|fatal:|fail\b|×|✘|assertionerror|typeerror)/i.test(l)),
  )].slice(0, 5);

  // Extract concise conclusion/bullet lines (excluding raw trace spam & huge code lines)
  const keyLines = lines.filter(
    (l) =>
      !l.startsWith("at ") &&
      !l.startsWith("```") &&
      l.length <= 220 &&
      (/^([-*•]|\d+\.|#|summary|result|conclusion|fixed|updated|created|added|removed)/i.test(l) ||
        l.length > 25),
  );

  const summaryBullets = [...new Set([...keyLines.slice(0, 3), ...keyLines.slice(-4)])].slice(0, 6);

  const blocks = [
    `Subagent Result [${status.toUpperCase()}]${options.label ? ` (${options.label})` : ""}`,
    ...(files.length > 0 ? [`- Files (${files.length}): ${files.join(", ")}`] : []),
    ...(checkLines.length > 0 ? [`- Checks: ${checkLines.join(" | ")}`] : []),
    ...(errorLines.length > 0 ? [`- Errors: ${errorLines.join(" ; ")}`] : []),
    ...(summaryBullets.length > 0 ? ["- Summary:", ...summaryBullets.map((b) => `  ${b.startsWith("-") ? b : `- ${b}`}`)] : []),
  ];

  let compressed = blocks.join("\n");
  if (estimateTokens(compressed) > maxTokens) {
    const maxChars = maxTokens * 4;
    compressed = compressed.slice(0, Math.max(80, maxChars - 25)) + "\n... (budget capped)";
  }

  const compressedTokens = estimateTokens(compressed);
  const tokensSaved = Math.max(0, originalTokens - compressedTokens);
  const pct =
    originalTokens > 0 ? ((tokensSaved / originalTokens) * 100).toFixed(1) : "0.0";

  let cacheKey: string | undefined;
  if (tokensSaved > 80) {
    cacheKey = `subagent_return:${options.label ?? "worker"}:${Date.now()}`;
    cacheSet(cacheKey, rawReturn, tokensSaved);
  }

  return {
    status,
    compressed,
    originalTokens,
    compressedTokens,
    tokensSaved,
    reductionPercent: `${pct}%`,
    cacheKey,
  };
}

// ── ISSUE-35: Background Poll Optimizer ──────────────────────────────────────

export interface PollOptimizeInput {
  /** Number of polls executed so far (default: 0) */
  pollCount?: number;
  /** Consecutive polls whose state/status did not change */
  unchangedCount?: number;
  /** Current polling interval in ms (default: 5000) */
  currentIntervalMs?: number;
  /** Maximum backoff interval in ms (default: 120000) */
  maxIntervalMs?: number;
  /** Elapsed wait time in ms (optional) */
  elapsedMs?: number;
  /** Expected total job duration in ms (optional) */
  expectedDurationMs?: number;
  /** True if job reached a terminal state (`completed`, `failed`, `cancelled`) */
  isTerminal?: boolean;
  /** True if the harness supports reactive/push completion notifications or webhooks */
  supportsEvents?: boolean;
}

export interface PollDecision {
  action: "stop" | "switch_to_event" | "backoff" | "poll_now";
  nextIntervalMs: number;
  consecutiveUnchanged: number;
  estimatedTokensSavedVsNaive: number;
  reason: string;
}

/**
 * Compute adaptive polling backoff (or recommend switching to reactive wait)
 * to eliminate ~500-token-per-poll wasted turns (ISSUE-35).
 */
export function optimizePollingSchedule(input: PollOptimizeInput): PollDecision {
  const pollCount = input.pollCount ?? 0;
  const unchanged = input.unchangedCount ?? 0;
  const baseMs = Math.max(1000, input.currentIntervalMs ?? 5000);
  const maxMs = Math.max(baseMs, input.maxIntervalMs ?? 120_000);

  if (input.isTerminal) {
    return {
      action: "stop",
      nextIntervalMs: 0,
      consecutiveUnchanged: unchanged,
      estimatedTokensSavedVsNaive: 500,
      reason: "Job reached terminal state; stop polling immediately.",
    };
  }

  if (input.supportsEvents) {
    return {
      action: "switch_to_event",
      nextIntervalMs: 0,
      consecutiveUnchanged: unchanged,
      estimatedTokensSavedVsNaive: Math.max(1500, (unchanged + 3) * 500),
      reason:
        "Harness supports reactive notifications/webhooks; stop manual polling and wait for completion event.",
    };
  }

  if (
    typeof input.expectedDurationMs === "number" &&
    typeof input.elapsedMs === "number" &&
    input.expectedDurationMs > input.elapsedMs
  ) {
    const remaining = input.expectedDurationMs - input.elapsedMs;
    const nextMs = Math.min(maxMs, Math.max(baseMs, Math.round(remaining * 0.6)));
    return {
      action: "backoff",
      nextIntervalMs: nextMs,
      consecutiveUnchanged: unchanged,
      estimatedTokensSavedVsNaive: Math.max(500, Math.floor((nextMs / baseMs - 1) * 500)),
      reason: `Remaining expected duration ~${Math.round(remaining / 1000)}s; jump interval to ${Math.round(nextMs / 1000)}s instead of fixed polling.`,
    };
  }

  if (unchanged >= 1) {
    const multiplier = Math.pow(1.75, Math.min(unchanged, 6));
    const nextMs = Math.min(maxMs, Math.round(baseMs * multiplier));
    const pollsAvoided = Math.max(1, Math.floor(nextMs / baseMs) - 1);
    return {
      action: "backoff",
      nextIntervalMs: nextMs,
      consecutiveUnchanged: unchanged,
      estimatedTokensSavedVsNaive: pollsAvoided * 500,
      reason: `${unchanged} unchanged poll(s) in a row after ${pollCount} total poll(s); backing off interval to ${Math.round(nextMs / 1000)}s.`,
    };
  }

  return {
    action: "poll_now",
    nextIntervalMs: baseMs,
    consecutiveUnchanged: 0,
    estimatedTokensSavedVsNaive: 0,
    reason: "Initial/changing status detected; maintain base interval.",
  };
}

/**
 * Collapse a noisy log/array of poll status snapshots into ONLY state transitions.
 */
export function deduplicatePollHistory(
  pollOutputs: string[],
): {
  transitions: Array<{ pollIndex: number; status: string }>;
  suppressedPolls: number;
  summary: string;
} {
  const transitions: Array<{ pollIndex: number; status: string }> = [];
  let prevNorm = "";
  let suppressedPolls = 0;

  for (let i = 0; i < pollOutputs.length; i++) {
    const norm = pollOutputs[i].trim().replace(/\s+/g, " ");
    if (!norm) {
      suppressedPolls += 1;
      continue;
    }
    if (norm === prevNorm) {
      suppressedPolls += 1;
      continue;
    }
    prevNorm = norm;
    transitions.push({ pollIndex: i + 1, status: norm });
  }

  const lines = [
    `Poll History: ${transitions.length} state transition(s) (${suppressedPolls} unchanged polls collapsed)`,
    ...transitions.map((t) => `- [poll #${t.pollIndex}] ${t.status}`),
  ];

  return {
    transitions,
    suppressedPolls,
    summary: lines.join("\n"),
  };
}
