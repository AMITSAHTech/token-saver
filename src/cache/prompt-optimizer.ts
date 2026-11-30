/**
 * Prompt Structure Optimizer, Tool Stabilizer & Cache Hit Monitor
 * (ISSUE-36, ISSUE-37, ISSUE-38, ISSUE-39).
 *
 * Maximizes provider KV prompt-cache hit rates (Anthropic, OpenAI, Google) by:
 * 1. Detecting & isolating dynamic content (timestamps, UUIDs, turn counters)
 *    from static prompt prefixes to the trailing dynamic suffix.
 * 2. Stabilizing tool schema ordering & nested JSON property keys deterministically.
 * 3. Structuring payloads Static-First / Dynamic-Last with Anthropic `cache_control`
 *    breakpoints when prefixes meet minimum cacheable token thresholds (>=1024 tok).
 * 4. Tracking cache-read vs cache-miss telemetry and diagnosing prefix changes.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sortObjectKeys } from "../proxy/sanitizer.js";
import { estimateTokens } from "../utils/tokens.js";

export type CacheProvider = "anthropic" | "openai" | "google" | "generic";

export interface PromptMessage {
  role: string;
  content: unknown;
  [key: string]: unknown;
}

export interface PromptToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PromptPayload {
  system?: string;
  tools?: PromptToolDef[];
  messages?: PromptMessage[];
}

export interface CacheIssue {
  severity: "high" | "medium" | "low";
  code:
    | "dynamic_timestamp_in_prefix"
    | "dynamic_uuid_in_prefix"
    | "dynamic_counter_in_prefix"
    | "unsorted_tools"
    | "unsorted_schema_keys"
    | "prefix_below_min_tokens"
    | "volatile_system_order";
  location: string;
  sample?: string;
  recommendation: string;
}

export interface CacheAuditReport {
  score: number; // 0-100
  prefixTokens: number;
  dynamicSuffixTokens: number;
  cacheableRatioPercent: string;
  prefixHash: string;
  issues: CacheIssue[];
}

export interface OptimizePromptResult {
  provider: CacheProvider;
  optimized: PromptPayload;
  extractedDynamicLines: string[];
  toolsReordered: boolean;
  breakpointsAdded: number;
  prefixTokens: number;
  prefixHash: string;
  notes: string[];
}

const DYNAMIC_PATTERNS: Array<{
  code: CacheIssue["code"];
  severity: CacheIssue["severity"];
  regex: RegExp;
  label: string;
}> = [
  {
    code: "dynamic_timestamp_in_prefix",
    severity: "high",
    regex: /\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g,
    label: "timestamp/date",
  },
  {
    code: "dynamic_uuid_in_prefix",
    severity: "high",
    regex: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi,
    label: "UUID",
  },
  {
    code: "dynamic_counter_in_prefix",
    severity: "medium",
    regex: /\b(?:turn|step|invocation|attempt|iteration)\s*(?:#|:|=|\s)\s*\d+(?:\s*(?:of|\/)\s*\d+)?\b/gi,
    label: "turn/step counter",
  },
];

export function computePrefixHash(payload: PromptPayload): string {
  const canonical = JSON.stringify({
    system: payload.system ?? "",
    tools: stabilizeTools(payload.tools ?? []),
  });
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * Deterministically sort tools by name and sort all nested JSON keys (ISSUE-37).
 */
export function stabilizeTools<T extends PromptToolDef>(tools: T[]): T[] {
  return [...tools]
    .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))
    .map((t) => sortObjectKeys(t) as T);
}

function areToolsSorted(tools: PromptToolDef[]): boolean {
  for (let i = 1; i < tools.length; i++) {
    if ((tools[i - 1].name ?? "").localeCompare(tools[i].name ?? "") > 0) {
      return false;
    }
  }
  return true;
}

function hasUnsortedKeys(obj: unknown): boolean {
  if (Array.isArray(obj)) return obj.some(hasUnsortedKeys);
  if (obj && typeof obj === "object") {
    const keys = Object.keys(obj as Record<string, unknown>);
    for (let i = 1; i < keys.length; i++) {
      if (keys[i - 1].localeCompare(keys[i]) > 0) return true;
    }
    return keys.some((k) => hasUnsortedKeys((obj as Record<string, unknown>)[k]));
  }
  return false;
}

/**
 * Audit a prompt payload (or standalone system text / rules file) for KV prompt-cache breakers.
 */
export function auditPromptCache(
  payload: PromptPayload,
  options: { minCacheTokens?: number } = {},
): CacheAuditReport {
  const minCacheTokens = options.minCacheTokens ?? 1024;
  const issues: CacheIssue[] = [];
  const systemText = payload.system ?? "";
  const tools = payload.tools ?? [];
  const messages = payload.messages ?? [];

  // 1. Scan system prompt for dynamic tokens
  const sysLines = systemText.split(/\r?\n/);
  sysLines.forEach((line, idx) => {
    for (const pat of DYNAMIC_PATTERNS) {
      pat.regex.lastIndex = 0;
      const match = pat.regex.exec(line);
      if (match) {
        issues.push({
          severity: pat.severity,
          code: pat.code,
          location: `system:L${idx + 1}`,
          sample: match[0],
          recommendation: `Move ${pat.label} ("${match[0]}") out of the static system prompt into the trailing user message or dynamic suffix.`,
        });
      }
    }
  });

  // 2. Check tool ordering and schema key determinism
  if (tools.length > 1 && !areToolsSorted(tools)) {
    issues.push({
      severity: "high",
      code: "unsorted_tools",
      location: "tools[]",
      recommendation: "Sort tool definitions deterministically by `name` so tool array order never mutates between turns.",
    });
  }
  if (tools.some((t) => hasUnsortedKeys(t))) {
    issues.push({
      severity: "low",
      code: "unsorted_schema_keys",
      location: "tools[*]",
      recommendation: "Canonicalize JSON schema object keys alphabetically for cross-restart prefix cache hits.",
    });
  }

  // 3. Check static prefix size against minimum cacheable threshold
  const systemTokens = estimateTokens(systemText);
  const toolsTokens = estimateTokens(JSON.stringify(tools));
  const prefixTokens = systemTokens + toolsTokens;
  const messagesTokens = estimateTokens(JSON.stringify(messages));

  if (prefixTokens > 0 && prefixTokens < minCacheTokens) {
    issues.push({
      severity: "low",
      code: "prefix_below_min_tokens",
      location: "prefix",
      sample: `${prefixTokens} tokens`,
      recommendation: `Static prefix is ~${prefixTokens} tokens (< ${minCacheTokens} minimum required by OpenAI/Anthropic prefix caching). Place static repo context or guidelines before messages to cross ${minCacheTokens} tokens if reusing across turns.`,
    });
  }

  // Score calculation
  let penalty = 0;
  for (const iss of issues) {
    penalty += iss.severity === "high" ? 25 : iss.severity === "medium" ? 12 : 5;
  }
  const score = Math.max(0, 100 - penalty);
  const total = prefixTokens + messagesTokens;
  const cacheableRatioPercent =
    total > 0 ? `${((prefixTokens / total) * 100).toFixed(1)}%` : "0.0%";

  return {
    score,
    prefixTokens,
    dynamicSuffixTokens: messagesTokens,
    cacheableRatioPercent,
    prefixHash: computePrefixHash(payload),
    issues,
  };
}

/**
 * Isolate volatile dynamic lines from a static system prompt (ISSUE-39) and
 * restructure payload Static-First / Dynamic-Last (ISSUE-36 + ISSUE-37).
 */
export function optimizePromptPayload(
  payload: PromptPayload,
  options: {
    provider?: CacheProvider;
    anthropicTtl?: "5m" | "1h";
    minCacheTokens?: number;
  } = {},
): OptimizePromptResult {
  const provider = options.provider ?? "generic";
  const minCacheTokens = options.minCacheTokens ?? 1024;
  const notes: string[] = [];

  // 1. Isolate dynamic lines from system prompt
  const extractedDynamicLines: string[] = [];
  const staticLines: string[] = [];
  const rawSystem = payload.system ?? "";

  if (rawSystem) {
    for (const line of rawSystem.split(/\r?\n/)) {
      const isDynamic = DYNAMIC_PATTERNS.some((p) => {
        p.regex.lastIndex = 0;
        return p.regex.test(line);
      });
      if (isDynamic && line.trim().length > 0) {
        extractedDynamicLines.push(line.trim());
      } else {
        staticLines.push(line);
      }
    }
  }

  const staticSystem = staticLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (extractedDynamicLines.length > 0) {
    notes.push(
      `Isolated ${extractedDynamicLines.length} dynamic line(s) from system prompt to trailing context suffix.`,
    );
  }

  // 2. Stabilize tools deterministically
  const rawTools = payload.tools ?? [];
  const toolsReordered = rawTools.length > 1 && !areToolsSorted(rawTools);
  const stabilizedTools = stabilizeTools(rawTools);
  if (toolsReordered) {
    notes.push("Sorted tool definitions alphabetically to stabilize KV prefix.");
  }

  // 3. Reassemble messages with isolated dynamic context placed right before the latest user message (or appended)
  const messages: PromptMessage[] = (payload.messages ?? []).map((m) => ({ ...m }));
  if (extractedDynamicLines.length > 0) {
    const dynamicBlock = `[Dynamic Session Context]\n${extractedDynamicLines.join("\n")}`;
    const lastUserIdx = [...messages].reverse().findIndex((m) => m.role === "user");
    if (lastUserIdx !== -1) {
      const realIdx = messages.length - 1 - lastUserIdx;
      const target = messages[realIdx];
      if (typeof target.content === "string") {
        messages[realIdx] = {
          ...target,
          content: `${dynamicBlock}\n\n${target.content}`,
        };
      } else {
        messages.splice(realIdx, 0, { role: "user", content: dynamicBlock });
      }
    } else {
      messages.push({ role: "user", content: dynamicBlock });
    }
  }

  // 4. Provider-specific cache breakpoint annotations
  let breakpointsAdded = 0;
  const prefixTokens =
    estimateTokens(staticSystem) + estimateTokens(JSON.stringify(stabilizedTools));

  let finalSystem: unknown = staticSystem;
  let finalTools = stabilizedTools;

  if (provider === "anthropic") {
    const cacheControl =
      options.anthropicTtl === "1h"
        ? { type: "ephemeral", ttl: "1h" }
        : { type: "ephemeral" };

    if (finalTools.length > 0) {
      finalTools = finalTools.map((t, idx) =>
        idx === finalTools.length - 1 ? { ...t, cache_control: cacheControl } : t,
      );
      breakpointsAdded += 1;
    }
    if (staticSystem && estimateTokens(staticSystem) >= minCacheTokens) {
      finalSystem = [
        {
          type: "text",
          text: staticSystem,
          cache_control: cacheControl,
        },
      ];
      breakpointsAdded += 1;
    }
    // Also place a rolling breakpoint on the second-to-last message for multi-turn prefix reuse
    if (messages.length >= 2) {
      const idx = messages.length - 2;
      const m = messages[idx];
      if (typeof m.content === "string") {
        messages[idx] = {
          ...m,
          content: [{ type: "text", text: m.content, cache_control: cacheControl }],
        };
        breakpointsAdded += 1;
      }
    }
    notes.push(`Injected ${breakpointsAdded} Anthropic cache_control breakpoint(s).`);
  } else if (provider === "openai" && prefixTokens >= minCacheTokens) {
    notes.push(
      `Prefix (~${prefixTokens} tokens) qualifies for automatic OpenAI prompt caching (>=1,024 tok).`,
    );
  }

  const optimized: PromptPayload = {
    ...(staticSystem ? { system: finalSystem as string } : {}),
    ...(finalTools.length > 0 ? { tools: finalTools } : {}),
    ...(messages.length > 0 ? { messages } : {}),
  };

  return {
    provider,
    optimized,
    extractedDynamicLines,
    toolsReordered,
    breakpointsAdded,
    prefixTokens,
    prefixHash: computePrefixHash({ system: staticSystem, tools: stabilizedTools }),
    notes,
  };
}

export interface CacheTurnTelemetry {
  turn: number;
  timestamp: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  prefixHash?: string;
  missReason?: string;
}

export interface CacheMonitorSummary {
  turnsTracked: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  cacheHitRatePercent: string;
  estimatedCostSavingsPercent: string;
  prefixBreakCount: number;
  recentAlerts: string[];
}

/**
 * Tracks prompt cache hit rates and alerts on unexpected prefix invalidations (ISSUE-38).
 */
export class CacheHitMonitor {
  private history: CacheTurnTelemetry[] = [];
  private lastPrefixHash?: string;
  private prefixBreakCount = 0;
  private alerts: string[] = [];

  recordTurn(entry: {
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens?: number;
    prefixHash?: string;
  }): CacheTurnTelemetry {
    const turn = this.history.length + 1;
    let missReason: string | undefined;

    if (
      this.lastPrefixHash &&
      entry.prefixHash &&
      entry.prefixHash !== this.lastPrefixHash
    ) {
      this.prefixBreakCount += 1;
      missReason = `Prefix hash changed (${this.lastPrefixHash} -> ${entry.prefixHash}) — system prompt or tool schema order mutated.`;
      this.alerts.push(`Turn ${turn}: ${missReason}`);
      if (this.alerts.length > 10) this.alerts.shift();
    } else if (
      turn > 1 &&
      entry.inputTokens >= 1024 &&
      entry.cacheReadTokens === 0
    ) {
      missReason = `0 cache_read_tokens on Turn ${turn} (${entry.inputTokens} input tokens) — check TTL expiry or dynamic prefix content.`;
      this.alerts.push(`Turn ${turn}: ${missReason}`);
      if (this.alerts.length > 10) this.alerts.shift();
    }

    if (entry.prefixHash) {
      this.lastPrefixHash = entry.prefixHash;
    }

    const rec: CacheTurnTelemetry = {
      turn,
      timestamp: Date.now(),
      inputTokens: entry.inputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens ?? 0,
      prefixHash: entry.prefixHash,
      missReason,
    };
    this.history.push(rec);
    return rec;
  }

  getSummary(): CacheMonitorSummary {
    const totalInputTokens = this.history.reduce((s, r) => s + r.inputTokens, 0);
    const totalCacheReadTokens = this.history.reduce((s, r) => s + r.cacheReadTokens, 0);
    const totalCacheWriteTokens = this.history.reduce((s, r) => s + r.cacheWriteTokens, 0);
    const hitRate =
      totalInputTokens > 0 ? (totalCacheReadTokens / totalInputTokens) * 100 : 0;
    // Cached reads cost ~10% of base input (90% discount)
    const savingsRatio =
      totalInputTokens > 0 ? ((totalCacheReadTokens * 0.9) / totalInputTokens) * 100 : 0;

    return {
      turnsTracked: this.history.length,
      totalInputTokens,
      totalCacheReadTokens,
      totalCacheWriteTokens,
      cacheHitRatePercent: `${hitRate.toFixed(1)}%`,
      estimatedCostSavingsPercent: `${savingsRatio.toFixed(1)}%`,
      prefixBreakCount: this.prefixBreakCount,
      recentAlerts: [...this.alerts],
    };
  }

  reset(): void {
    this.history = [];
    this.lastPrefixHash = undefined;
    this.prefixBreakCount = 0;
    this.alerts = [];
  }
}

export interface WorkspaceCacheAudit {
  filesScanned: string[];
  findings: Array<{ file: string; issues: CacheIssue[] }>;
  overallScore: number;
}

/**
 * Scan workspace instruction files (`AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md`)
 * and MCP configs for prompt-cache breakers.
 */
export function auditWorkspaceForCaching(cwd = process.cwd()): WorkspaceCacheAudit {
  const candidates = [
    path.join(cwd, "AGENTS.md"),
    path.join(cwd, "GEMINI.md"),
    path.join(cwd, "CLAUDE.md"),
    path.join(cwd, ".agents", "rules", "AGENTS.md"),
    path.join(cwd, "plugin", "rules", "AGENTS.md"),
  ];

  const rulesDir = path.join(cwd, ".agents", "rules");
  if (fs.existsSync(rulesDir)) {
    try {
      for (const f of fs.readdirSync(rulesDir)) {
        if (f.endsWith(".md")) {
          const full = path.join(rulesDir, f);
          if (!candidates.includes(full)) candidates.push(full);
        }
      }
    } catch {
      // ignore
    }
  }

  const filesScanned: string[] = [];
  const findings: Array<{ file: string; issues: CacheIssue[] }> = [];

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const rel = path.relative(cwd, filePath);
    filesScanned.push(rel);
    const content = fs.readFileSync(filePath, "utf-8");
    const report = auditPromptCache({ system: content }, { minCacheTokens: 0 });
    if (report.issues.length > 0) {
      findings.push({ file: rel, issues: report.issues });
    }
  }

  const mcpFiles = [
    path.join(cwd, ".agents", "mcp_config.json"),
    path.join(cwd, ".mcp.json"),
    path.join(cwd, ".cursor", "mcp.json"),
  ];

  for (const mf of mcpFiles) {
    if (!fs.existsSync(mf)) continue;
    const rel = path.relative(cwd, mf);
    filesScanned.push(rel);
    try {
      const parsed = JSON.parse(fs.readFileSync(mf, "utf-8")) as {
        mcpServers?: Record<string, unknown>;
      };
      const names = Object.keys(parsed.mcpServers ?? {});
      const sorted = [...names].sort();
      if (names.some((n, i) => n !== sorted[i])) {
        findings.push({
          file: rel,
          issues: [
            {
              severity: "medium",
              code: "unsorted_tools",
              location: "mcpServers",
              recommendation: "Sort `mcpServers` keys alphabetically or route via `token-saver proxy` for deterministic prefix ordering.",
            },
          ],
        });
      }
    } catch {
      // ignore malformed JSON
    }
  }

  const totalIssues = findings.reduce((s, f) => s + f.issues.length, 0);
  const overallScore = Math.max(0, 100 - totalIssues * 15);

  return { filesScanned, findings, overallScore };
}
