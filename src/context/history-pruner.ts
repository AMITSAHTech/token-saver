/**
 * History Pruning Middleware & Sliding Window + Sticky Summaries
 * (ISSUE-15 & ISSUE-17).
 *
 * Prunes stale/superseded tool results (duplicate reads, superseded test/build
 * runs, resolved errors, old search dumps, older thinking blocks) and supports
 * sliding-window retention anchored by sticky goals, constraints, decisions,
 * touched files, and unresolved errors.
 */

import { parseTranscriptInput, type NormalizedTurn } from "./compactor.js";
import { estimateTokens } from "../utils/tokens.js";

export interface PruneHistoryOptions {
  /** Number of trailing turns preserved untouched regardless of pruning rules (default: 4) */
  preserveRecentTurns?: number;
  /** Strip thinking/reasoning blocks outside the final turn (default: true) */
  stripOldThinking?: boolean;
  /** Replace superseded/stale entries with a compact 1-line stub instead of deleting completely (default: true) */
  emitCompactStubs?: boolean;
}

export interface PrunedHistoryStats {
  supersededReadsRemoved: number;
  staleDiagnosticsRemoved: number;
  staleSearchesRemoved: number;
  thinkingStripped: number;
}

export interface PruneHistoryResult {
  originalTurnCount: number;
  keptTurnCount: number;
  originalTokens: number;
  prunedTokens: number;
  tokensSaved: number;
  reductionPercent: string;
  stats: PrunedHistoryStats;
  keptTurns: NormalizedTurn[];
  renderedMarkdown: string;
}

export interface SlidingWindowOptions {
  /** Number of most recent turns to retain verbatim in the active window (default: 6) */
  windowSize?: number;
  /** Total token budget for sticky summary + sliding window combined (default: 6000) */
  maxTokens?: number;
  /** Also apply history pruning inside the kept window (default: true) */
  pruneWindow?: boolean;
}

export interface SlidingWindowResult {
  stickySummary: string;
  windowTurns: NormalizedTurn[];
  windowMarkdown: string;
  combinedMarkdown: string;
  stickyDecisions: string[];
  goals: string[];
  filesModified: string[];
  filesInspected: string[];
  unresolvedErrors: string[];
  originalTokens: number;
  finalTokens: number;
  tokensSaved: number;
  reductionPercent: string;
}

const SEARCH_OR_LIST_TOOL_RE = /^(search_code|grep|find_by_name|project_map|list_dir|summarize_dir)$/i;
const DIAG_TOOL_RE = /^(smart_test|smart_exec|run_command|bash|shell|exec|pytest|vitest)$/i;
const DECISION_OR_CONSTRAINT_RE =
  /\b(must|never|always|constraint|decision|decided|requirement|important|rule:|use\s+\S+\s+instead)\b/i;

function firstLineSnippet(text: string, maxLen = 110): string {
  const line =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  return line.length > maxLen ? `${line.slice(0, maxLen - 3)}...` : line;
}

/**
 * Deterministic history pruning middleware (ISSUE-15).
 * Accepts raw transcript strings (JSONL / JSON array / text) or pre-parsed NormalizedTurn[].
 */
export function pruneConversationHistory(
  input: string | NormalizedTurn[],
  options: PruneHistoryOptions = {},
): PruneHistoryResult {
  const turns: NormalizedTurn[] =
    typeof input === "string" ? parseTranscriptInput(input).turns : input;
  const preserveRecent = Math.max(1, options.preserveRecentTurns ?? 4);
  const stripOldThinking = options.stripOldThinking ?? true;
  const emitCompactStubs = options.emitCompactStubs ?? true;

  const originalTokens = turns.reduce((s, t) => s + t.tokens, 0);
  const recentStartIdx = Math.max(0, turns.length - preserveRecent);

  // Build forward indices to detect superseded reads, superseded diagnostics, resolved errors, and repeated searches
  const latestFileAction = new Map<string, number>();
  const latestDiagByTool = new Map<string, number>();
  const latestSuccessByTool = new Map<string, number>();
  const latestSearchByTool = new Map<string, number>();

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t.filePath && (t.isRead || t.isWriteOrEdit)) {
      latestFileAction.set(t.filePath, i);
    }
    if (t.role === "tool" && t.toolName) {
      if (DIAG_TOOL_RE.test(t.toolName)) {
        latestDiagByTool.set(t.toolName, i);
      }
      if (!t.isError) {
        latestSuccessByTool.set(t.toolName, i);
      }
      if (SEARCH_OR_LIST_TOOL_RE.test(t.toolName)) {
        latestSearchByTool.set(t.toolName, i);
      }
    }
  }

  const stats: PrunedHistoryStats = {
    supersededReadsRemoved: 0,
    staleDiagnosticsRemoved: 0,
    staleSearchesRemoved: 0,
    thinkingStripped: 0,
  };

  const keptTurns: NormalizedTurn[] = [];
  const lines: string[] = [];

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const inRecent = i >= recentStartIdx;

    if (t.isThinking && stripOldThinking && i < turns.length - 1) {
      stats.thinkingStripped += 1;
      continue;
    }

    if (!inRecent && t.role === "tool") {
      // 1. Superseded file read
      if (t.isRead && t.filePath && (latestFileAction.get(t.filePath) ?? -1) > i) {
        stats.supersededReadsRemoved += 1;
        if (emitCompactStubs && t.tokens > 40) {
          lines.push(`- [step ${t.index} pruned] Superseded read of \`${t.filePath}\` (~${t.tokens} tok dropped)`);
        }
        continue;
      }

      // 2. Stale passing diagnostics or error superseded by later green run
      if (t.toolName && DIAG_TOOL_RE.test(t.toolName)) {
        const latestRun = latestDiagByTool.get(t.toolName) ?? -1;
        const latestGreen = latestSuccessByTool.get(t.toolName) ?? -1;
        if ((!t.isError && latestRun > i) || (t.isError && latestGreen > i)) {
          stats.staleDiagnosticsRemoved += 1;
          if (emitCompactStubs && t.tokens > 40) {
            lines.push(`- [step ${t.index} pruned] Superseded ${t.toolName} run (${t.isError ? "later resolved" : "replaced by newer run"}, ~${t.tokens} tok dropped)`);
          }
          continue;
        }
      }

      // 3. Stale repeated search / map dump
      if (t.toolName && SEARCH_OR_LIST_TOOL_RE.test(t.toolName) && (latestSearchByTool.get(t.toolName) ?? -1) > i) {
        stats.staleSearchesRemoved += 1;
        if (emitCompactStubs && t.tokens > 40) {
          lines.push(`- [step ${t.index} pruned] Superseded ${t.toolName} output (~${t.tokens} tok dropped)`);
        }
        continue;
      }
    }

    keptTurns.push(t);
    const label = `[step ${t.index} | ${t.role}${t.toolName ? `:${t.toolName}` : ""}]`;
    lines.push(`${label} ${t.text.trim()}`);
  }

  const renderedMarkdown = lines.join("\n\n");
  const prunedTokens = Math.min(
    keptTurns.reduce((s, t) => s + t.tokens, 0) + (emitCompactStubs ? estimateTokens(lines.filter((l) => l.startsWith("- [step")).join("\n")) : 0),
    estimateTokens(renderedMarkdown),
  );
  const tokensSaved = Math.max(0, originalTokens - prunedTokens);
  const pct =
    originalTokens > 0 ? ((tokensSaved / originalTokens) * 100).toFixed(1) : "0.0";

  return {
    originalTurnCount: turns.length,
    keptTurnCount: keptTurns.length,
    originalTokens,
    prunedTokens,
    tokensSaved,
    reductionPercent: `${pct}%`,
    stats,
    keptTurns,
    renderedMarkdown,
  };
}

/**
 * Extract sticky summary + bounded trailing sliding window (ISSUE-17).
 * Guarantees goals, explicit user constraints/decisions, touched files,
 * and open errors survive eviction of older turns.
 */
export function applySlidingWindowWithSticky(
  input: string | NormalizedTurn[],
  options: SlidingWindowOptions = {},
): SlidingWindowResult {
  const rawTurns: NormalizedTurn[] =
    typeof input === "string" ? parseTranscriptInput(input).turns : input;
  const originalTokens = rawTurns.reduce((s, t) => s + t.tokens, 0);
  const windowSize = Math.max(1, options.windowSize ?? 6);
  const maxTokens = Math.max(400, options.maxTokens ?? 6000);
  const pruneWindow = options.pruneWindow ?? true;

  // Step 1: Extract sticky metadata across the FULL conversation before slicing
  const userTurns = rawTurns.filter((t) => t.role === "user" && t.text.trim().length > 0);
  const goals: string[] = [];
  if (userTurns.length > 0) {
    goals.push(firstLineSnippet(userTurns[0].text, 160));
    if (userTurns.length > 1) {
      const latest = firstLineSnippet(userTurns[userTurns.length - 1].text, 160);
      if (latest !== goals[0]) goals.push(`Latest: ${latest}`);
    }
  }

  const stickyDecisions = [
    ...new Set(
      rawTurns
        .filter((t) => (t.role === "user" || t.role === "system") && DECISION_OR_CONSTRAINT_RE.test(t.text))
        .flatMap((t) =>
          t.text
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 12 && DECISION_OR_CONSTRAINT_RE.test(l)),
        )
        .map((l) => (l.length > 140 ? `${l.slice(0, 137)}...` : l)),
    ),
  ].slice(0, 8);

  const filesModified = [...new Set(rawTurns.filter((t) => t.filePath && t.isWriteOrEdit).map((t) => t.filePath!))];
  const filesInspected = [
    ...new Set(
      rawTurns
        .filter((t) => t.filePath && t.isRead && !filesModified.includes(t.filePath))
        .map((t) => t.filePath!),
    ),
  ];

  const lastSuccess = new Map<string, number>();
  for (let i = 0; i < rawTurns.length; i++) {
    const t = rawTurns[i];
    if (t.role === "tool" && t.toolName && !t.isError) {
      lastSuccess.set(t.toolName, i);
    }
  }
  const unresolvedErrors = rawTurns
    .map((t, i) => ({ t, i }))
    .filter(({ t, i }) => t.isError && (!t.toolName || (lastSuccess.get(t.toolName) ?? -1) < i))
    .slice(-4)
    .map(({ t }) => `[step ${t.index}] ${t.toolName ?? "tool"}: ${firstLineSnippet(t.text, 120)}`);

  // Step 2: Optionally prune older superseded turns, then take the sliding window
  const baseTurns = pruneWindow
    ? pruneConversationHistory(rawTurns, {
        preserveRecentTurns: windowSize,
        emitCompactStubs: false,
      }).keptTurns
    : rawTurns.filter((t) => !(t.isThinking && t.index < (rawTurns[rawTurns.length - 1]?.index ?? 0)));

  let windowTurns = baseTurns.slice(-windowSize);
  const evictedCount = Math.max(0, rawTurns.length - windowTurns.length);

  const stickyLines = [
    `## Sticky Context Summary (${evictedCount} older step(s) compressed)`,
    `- **Goals:** ${goals.join(" | ") || "(none)"}`,
    ...(stickyDecisions.length > 0 ? [`- **Sticky Constraints / Decisions:**`, ...stickyDecisions.map((d) => `  - ${d}`)] : []),
    `- **Files Modified (${filesModified.length}):** ${filesModified.join(", ") || "none"}`,
    `- **Files Inspected (${filesInspected.length}):** ${filesInspected.slice(0, 10).join(", ") || "none"}${filesInspected.length > 10 ? ", ..." : ""}`,
    ...(unresolvedErrors.length > 0 ? [`- **Open Errors:**`, ...unresolvedErrors.map((e) => `  - ${e}`)] : []),
  ];
  const stickySummary = stickyLines.join("\n");
  const stickyTokens = estimateTokens(stickySummary);

  // Step 3: Enforce combined maxTokens budget by shrinking trailing window if needed
  const remainingBudget = Math.max(150, maxTokens - stickyTokens);
  while (windowTurns.length > 1 && windowTurns.reduce((s, t) => s + t.tokens, 0) > remainingBudget) {
    windowTurns = windowTurns.slice(1);
  }

  const windowMarkdown = windowTurns
    .map((t) => `**[step ${t.index} | ${t.role}${t.toolName ? `:${t.toolName}` : ""}]**\n${t.text.trim()}`)
    .join("\n\n");

  const combinedMarkdown = `${stickySummary}\n\n## Active Sliding Window (${windowTurns.length} recent step(s))\n\n${windowMarkdown}`;
  const finalTokens = estimateTokens(combinedMarkdown);
  const tokensSaved = Math.max(0, originalTokens - finalTokens);
  const pct =
    originalTokens > 0 ? ((tokensSaved / originalTokens) * 100).toFixed(1) : "0.0";

  return {
    stickySummary,
    windowTurns,
    windowMarkdown,
    combinedMarkdown,
    stickyDecisions,
    goals,
    filesModified,
    filesInspected,
    unresolvedErrors,
    originalTokens,
    finalTokens,
    tokensSaved,
    reductionPercent: `${pct}%`,
  };
}
