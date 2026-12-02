/**
 * Session Context Budget & Trajectory Tracker (ISSUE-13 / ISSUE-18).
 *
 * Tracks tool-call token accumulation, files read/edited, active goals,
 * and context window pressure so agents or lifecycle hooks know precisely
 * when to compact or checkpoint before context rot sets in.
 */

export type PressureLevel = "healthy" | "warning" | "critical";

export interface ContextBudgetConfig {
  /** Assumed model context window size in tokens (default: 200,000) */
  windowTokens: number;
  /** Ratio at which warning / pre-compaction advice triggers (default: 0.60) */
  warnRatio: number;
  /** Ratio at which compaction is strongly recommended / triggered (default: 0.75) */
  compactRatio: number;
  /** Estimated static base overhead per turn (system prompt + tool schemas, default: 6000) */
  baseSystemTokens: number;
}

export interface TrackedCallRecord {
  tool: string;
  tokensEmitted: number;
  tokensSaved: number;
  timestamp: number;
  filePath?: string;
}

export interface ContextBudgetSnapshot {
  config: ContextBudgetConfig;
  turnCount: number;
  estimatedHistoryTokens: number;
  estimatedTotalPerTurnTokens: number;
  utilizationRatio: number;
  utilizationPercent: string;
  pressure: PressureLevel;
  totalTokensSavedByTools: number;
  filesTouched: string[];
  topTokenConsumers: Array<{ tool: string; tokens: number; calls: number }>;
  compactionCount: number;
  lastCompactedAt?: number;
  recommendation: string;
}

export interface TurnBudgetRequest {
  windowTokens?: number;
  systemTokens?: number;
  toolSchemaTokens?: number;
  historyTokens?: number;
  reserveOutputTokens?: number;
}

export interface TurnTokenBudget {
  windowTokens: number;
  fixedPrefixTokens: number;
  historyTokens: number;
  reserveOutputTokens: number;
  remainingForHistoryAndOutput: number;
  nextTurnToolBudget: number;
  averageTokensPerTurn: number;
  estimatedTurnsUntilCompact: number;
  pressure: PressureLevel;
  recommendedAction: "proceed" | "prune_history" | "compact_window" | "trim_schemas";
}

class SessionContextTracker {
  private config: ContextBudgetConfig = {
    windowTokens: 200_000,
    warnRatio: 0.6,
    compactRatio: 0.75,
    baseSystemTokens: 6_000,
  };

  private records: TrackedCallRecord[] = [];
  private filesTouched = new Set<string>();
  private turnCount = 0;
  private estimatedHistoryTokens = 0;
  private totalTokensSavedByTools = 0;
  private compactionCount = 0;
  private lastCompactedAt?: number;

  configure(partial: Partial<ContextBudgetConfig>): ContextBudgetConfig {
    if (partial.windowTokens && partial.windowTokens > 0) {
      this.config.windowTokens = partial.windowTokens;
    }
    if (partial.warnRatio && partial.warnRatio > 0 && partial.warnRatio < 1) {
      this.config.warnRatio = partial.warnRatio;
    }
    if (partial.compactRatio && partial.compactRatio > 0 && partial.compactRatio <= 1) {
      this.config.compactRatio = partial.compactRatio;
    }
    if (partial.baseSystemTokens && partial.baseSystemTokens >= 0) {
      this.config.baseSystemTokens = partial.baseSystemTokens;
    }
    return { ...this.config };
  }

  recordToolCall(entry: {
    tool: string;
    tokensEmitted: number;
    tokensSaved?: number;
    filePath?: string;
  }): void {
    const saved = entry.tokensSaved ?? 0;
    this.records.push({
      tool: entry.tool,
      tokensEmitted: entry.tokensEmitted,
      tokensSaved: saved,
      timestamp: Date.now(),
      filePath: entry.filePath,
    });
    this.turnCount += 1;
    // Account for tool output + ~120 tokens average reasoning/call framing per turn
    this.estimatedHistoryTokens += entry.tokensEmitted + 120;
    this.totalTokensSavedByTools += saved;
    if (entry.filePath) {
      this.filesTouched.add(entry.filePath);
    }
  }

  /**
   * Adjust tracked history estimate after an explicit compaction or checkpoint reset.
   */
  markCompacted(newHistoryTokens: number): void {
    this.estimatedHistoryTokens = Math.max(0, newHistoryTokens);
    this.compactionCount += 1;
    this.lastCompactedAt = Date.now();
  }

  reset(): void {
    this.records = [];
    this.filesTouched.clear();
    this.turnCount = 0;
    this.estimatedHistoryTokens = 0;
    this.totalTokensSavedByTools = 0;
    this.compactionCount = 0;
    this.lastCompactedAt = undefined;
  }

  getSnapshot(): ContextBudgetSnapshot {
    const estimatedTotalPerTurnTokens =
      this.config.baseSystemTokens + this.estimatedHistoryTokens;
    const utilizationRatio = Math.min(
      1,
      estimatedTotalPerTurnTokens / Math.max(1, this.config.windowTokens),
    );
    const pressure: PressureLevel =
      utilizationRatio >= this.config.compactRatio
        ? "critical"
        : utilizationRatio >= this.config.warnRatio
          ? "warning"
          : "healthy";

    const byTool = new Map<string, { tokens: number; calls: number }>();
    for (const r of this.records) {
      const agg = byTool.get(r.tool) ?? { tokens: 0, calls: 0 };
      agg.tokens += r.tokensEmitted;
      agg.calls += 1;
      byTool.set(r.tool, agg);
    }

    const topTokenConsumers = [...byTool.entries()]
      .map(([tool, v]) => ({ tool, tokens: v.tokens, calls: v.calls }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 6);

    let recommendation = "Context window is healthy. Continue normally.";
    if (pressure === "warning") {
      recommendation =
        "Context is above warning threshold. Consider saving a checkpoint with `context_compact(action='checkpoint')` soon.";
    } else if (pressure === "critical") {
      recommendation =
        "Context is CRITICAL. Run `context_compact(action='compact')` or save a handoff checkpoint now to avoid context rot and quadratic token burn.";
    }

    return {
      config: { ...this.config },
      turnCount: this.turnCount,
      estimatedHistoryTokens: this.estimatedHistoryTokens,
      estimatedTotalPerTurnTokens,
      utilizationRatio,
      utilizationPercent: `${(utilizationRatio * 100).toFixed(1)}%`,
      pressure,
      totalTokensSavedByTools: this.totalTokensSavedByTools,
      filesTouched: [...this.filesTouched],
      topTokenConsumers,
      compactionCount: this.compactionCount,
      lastCompactedAt: this.lastCompactedAt,
      recommendation,
    };
  }

  /**
   * Compute turn-level per-component token budget (ISSUE-18).
   * Tells agents how much token headroom remains for the next tool output
   * and whether to proceed, trim schemas, prune history, or compact.
   */
  allocateTurnBudget(req: TurnBudgetRequest = {}): TurnTokenBudget {
    const windowTokens = req.windowTokens ?? this.config.windowTokens;
    const systemTokens = req.systemTokens ?? this.config.baseSystemTokens;
    const toolSchemaTokens = req.toolSchemaTokens ?? 0;
    const fixedPrefixTokens = systemTokens + toolSchemaTokens;
    const historyTokens = req.historyTokens ?? this.estimatedHistoryTokens;
    const reserveOutputTokens = req.reserveOutputTokens ?? 4096;

    const usedBeforeNextTurn = fixedPrefixTokens + historyTokens + reserveOutputTokens;
    const remainingForHistoryAndOutput = Math.max(0, windowTokens - usedBeforeNextTurn);
    const utilizationRatio = Math.min(1, (fixedPrefixTokens + historyTokens) / Math.max(1, windowTokens));

    const pressure: PressureLevel =
      utilizationRatio >= this.config.compactRatio
        ? "critical"
        : utilizationRatio >= this.config.warnRatio
          ? "warning"
          : "healthy";

    const averageTokensPerTurn =
      this.turnCount > 0 ? Math.max(150, Math.round(this.estimatedHistoryTokens / this.turnCount)) : 800;
    const compactAtTokens = Math.floor(windowTokens * this.config.compactRatio);
    const headroomToCompact = Math.max(0, compactAtTokens - (fixedPrefixTokens + historyTokens));
    const estimatedTurnsUntilCompact = Math.max(0, Math.floor(headroomToCompact / averageTokensPerTurn));

    // Cap single tool result cleanly so one response cannot blow past compact threshold
    const nextTurnToolBudget = Math.max(
      250,
      Math.min(8000, Math.floor(Math.max(remainingForHistoryAndOutput * 0.25, headroomToCompact * 0.5))),
    );

    let recommendedAction: TurnTokenBudget["recommendedAction"] = "proceed";
    if (fixedPrefixTokens > windowTokens * 0.25) {
      recommendedAction = "trim_schemas";
    } else if (pressure === "critical") {
      recommendedAction = "compact_window";
    } else if (pressure === "warning") {
      recommendedAction = "prune_history";
    }

    return {
      windowTokens,
      fixedPrefixTokens,
      historyTokens,
      reserveOutputTokens,
      remainingForHistoryAndOutput,
      nextTurnToolBudget,
      averageTokensPerTurn,
      estimatedTurnsUntilCompact,
      pressure,
      recommendedAction,
    };
  }
}

export const sessionTracker = new SessionContextTracker();
