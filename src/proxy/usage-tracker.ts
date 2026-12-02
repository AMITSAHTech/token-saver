/**
 * Persistent Tool Usage Tracker & Unused-Tool Auto-Pruner (ISSUE-09).
 *
 * Tracks per-tool execution counts across sessions so:
 * 1. `discover_tools` ranks frequently used tools higher across restarts.
 * 2. Unused pinned/exposed tools can be detected and safely demoted back
 *    behind `discover_tools` (zero capability loss, instant schema savings).
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { IndexedTool } from "./types.js";

export interface ToolUsageRecord {
  calls: number;
  lastUsedAt?: number;
  autoHidden?: boolean;
}

export interface PersistedUsageStore {
  version: number;
  sessionsCount: number;
  updatedAt: number;
  tools: Record<string, ToolUsageRecord>;
}

export interface UnusedToolsReport {
  sessionsCount: number;
  totalTools: number;
  exposedCount: number;
  topUsed: Array<{ name: string; calls: number; pinned: boolean }>;
  unusedPinned: Array<{ name: string; tokensPerTurn: number; serverName: string }>;
  reclaimableTokensPerTurn: number;
}

export class ToolUsageTracker {
  private store: PersistedUsageStore;
  private filePath: string;

  constructor(filePath?: string) {
    this.filePath =
      filePath || path.join(os.homedir(), ".token-saver", "tool-usage.json");
    this.store = this.load();
    this.store.sessionsCount += 1;
    this.store.updatedAt = Date.now();
    this.save();
  }

  private load(): PersistedUsageStore {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf-8")) as PersistedUsageStore;
        if (parsed?.version === 1 && parsed.tools) {
          return parsed;
        }
      }
    } catch {
      // ignore corrupt file
    }
    return {
      version: 1,
      sessionsCount: 0,
      updatedAt: Date.now(),
      tools: {},
    };
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.store, null, 2), "utf-8");
    } catch {
      // non-fatal on read-only FS
    }
  }

  getSessionsCount(): number {
    return this.store.sessionsCount;
  }

  /**
   * Hydrate IndexedTools with historical usage counts and auto-hidden flags.
   */
  hydrateTools(tools: IndexedTool[], autoHideUnusedAfterSessions = 0): string[] {
    const autoHiddenNames: string[] = [];
    const shouldAutoHide =
      autoHideUnusedAfterSessions > 0 &&
      this.store.sessionsCount >= autoHideUnusedAfterSessions;

    for (const tool of tools) {
      const rec = this.store.tools[tool.qualifiedName];
      if (rec) {
        tool.usageCount = rec.calls;
        tool.lastUsedAt = rec.lastUsedAt;
        if (rec.autoHidden && tool.pinned) {
          tool.pinned = false;
          autoHiddenNames.push(tool.qualifiedName);
        }
      } else if (shouldAutoHide && tool.pinned) {
        // Never used across >= N sessions -> demote behind discover_tools
        tool.pinned = false;
        this.store.tools[tool.qualifiedName] = { calls: 0, autoHidden: true };
        autoHiddenNames.push(tool.qualifiedName);
      }
    }

    if (autoHiddenNames.length > 0) {
      this.save();
    }
    return autoHiddenNames;
  }

  recordCall(qualifiedName: string): void {
    const prev = this.store.tools[qualifiedName] ?? { calls: 0 };
    prev.calls += 1;
    prev.lastUsedAt = Date.now();
    prev.autoHidden = false;
    this.store.tools[qualifiedName] = prev;
    this.store.updatedAt = Date.now();
    this.save();
  }

  setHidden(qualifiedName: string, hidden: boolean): void {
    const prev = this.store.tools[qualifiedName] ?? { calls: 0 };
    prev.autoHidden = hidden;
    this.store.tools[qualifiedName] = prev;
    this.save();
  }

  getReport(tools: IndexedTool[], staleDays = 14): UnusedToolsReport {
    const staleCutoff = Date.now() - staleDays * 24 * 60 * 60 * 1000;

    const topUsed = tools
      .map((t) => ({
        name: t.qualifiedName,
        calls: this.store.tools[t.qualifiedName]?.calls ?? t.usageCount,
        pinned: t.pinned,
      }))
      .filter((t) => t.calls > 0)
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
      .slice(0, 12);

    const unusedPinned: UnusedToolsReport["unusedPinned"] = [];
    for (const t of tools) {
      if (!t.pinned) continue;
      const rec = this.store.tools[t.qualifiedName];
      const calls = rec?.calls ?? t.usageCount;
      const isStale = rec?.lastUsedAt !== undefined && rec.lastUsedAt < staleCutoff;
      if (calls === 0 || isStale) {
        unusedPinned.push({
          name: t.qualifiedName,
          tokensPerTurn: t.minifiedSchemaTokens || t.rawSchemaTokens,
          serverName: t.serverName,
        });
      }
    }

    unusedPinned.sort((a, b) => b.tokensPerTurn - a.tokensPerTurn || a.name.localeCompare(b.name));
    const reclaimableTokensPerTurn = unusedPinned.reduce((s, u) => s + u.tokensPerTurn, 0);

    return {
      sessionsCount: this.store.sessionsCount,
      totalTools: tools.length,
      exposedCount: tools.filter((t) => t.pinned).length,
      topUsed,
      unusedPinned,
      reclaimableTokensPerTurn,
    };
  }

  /**
   * Unpin unused/stale pinned tools so they sit behind `discover_tools`.
   */
  pruneUnused(
    tools: IndexedTool[],
    options: { staleDays?: number; keepNames?: string[] } = {},
  ): { pruned: string[]; reclaimedTokensPerTurn: number } {
    const keepSet = new Set(options.keepNames ?? []);
    const report = this.getReport(tools, options.staleDays ?? 14);
    const toPruneSet = new Set(
      report.unusedPinned
        .filter((u) => !keepSet.has(u.name))
        .map((u) => u.name),
    );

    const pruned: string[] = [];
    let reclaimedTokensPerTurn = 0;

    for (const t of tools) {
      if (t.pinned && toPruneSet.has(t.qualifiedName)) {
        t.pinned = false;
        this.setHidden(t.qualifiedName, true);
        pruned.push(t.qualifiedName);
        reclaimedTokensPerTurn += t.minifiedSchemaTokens || t.rawSchemaTokens;
      }
    }

    return { pruned, reclaimedTokensPerTurn };
  }
}
