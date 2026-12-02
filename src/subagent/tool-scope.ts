/**
 * Subagent Tool Scope Filtering Engine (ISSUE-31).
 *
 * Cuts the 3,000-15,000 schema tokens typically re-injected into every subagent
 * by scoping MCP tools to a role preset, task intent, allow/deny globs, and/or
 * strict read-only safety constraints.
 */

import { z } from "zod";
import { expandQueryTokens, tokenize } from "../proxy/indexer.js";
import { estimateTokens } from "../utils/tokens.js";

export const SUBAGENT_ROLE_NAMES = [
  "explorer",
  "coder",
  "tester",
  "reviewer",
  "compactor",
  "minimal",
  "full",
] as const;

export type SubagentRoleName = (typeof SUBAGENT_ROLE_NAMES)[number];

const ROLE_ALIASES: Record<string, SubagentRoleName> = {
  explorer: "explorer",
  explore: "explorer",
  research: "explorer",
  researcher: "explorer",
  reader: "explorer",
  coder: "coder",
  code: "coder",
  implementer: "coder",
  builder: "coder",
  dev: "coder",
  tester: "tester",
  test: "tester",
  verifier: "tester",
  qa: "tester",
  reviewer: "reviewer",
  review: "reviewer",
  auditor: "reviewer",
  compactor: "compactor",
  compact: "compactor",
  context: "compactor",
  minimal: "minimal",
  min: "minimal",
  full: "full",
  all: "full",
  coordinator: "full",
};

export interface SubagentRolePreset {
  name: SubagentRoleName;
  description: string;
  readOnly: boolean;
  /** Default built-in / common tool names for this role (`*` = all) */
  tools: string[];
}

export const SUBAGENT_ROLE_PRESETS: Record<SubagentRoleName, SubagentRolePreset> = {
  explorer: {
    name: "explorer",
    description: "Read-only codebase exploration, symbol lookup, dependency impact & search",
    readOnly: true,
    tools: [
      "project_map",
      "project_context",
      "smart_read",
      "batch_read",
      "symbol_lookup",
      "file_outline",
      "dep_graph",
      "search_code",
      "summarize_dir",
      "token_cache",
      "scratchpad",
    ],
  },
  coder: {
    name: "coder",
    description: "Implementation, reading, diffing, targeted testing, build commands & loop guard",
    readOnly: false,
    tools: [
      "smart_read",
      "batch_read",
      "symbol_lookup",
      "file_outline",
      "dep_graph",
      "search_code",
      "diff_summary",
      "smart_exec",
      "smart_test",
      "compress_output",
      "loop_guard",
      "token_cache",
      "scratchpad",
    ],
  },
  tester: {
    name: "tester",
    description: "Running targeted tests/builds, inspecting diffs & diagnosing failures",
    readOnly: false,
    tools: [
      "smart_test",
      "smart_exec",
      "compress_output",
      "diff_summary",
      "dep_graph",
      "smart_read",
      "loop_guard",
      "token_cache",
      "scratchpad",
    ],
  },
  reviewer: {
    name: "reviewer",
    description: "Read-only PR/diff inspection, dependency tracing & cache/budget audit",
    readOnly: true,
    tools: [
      "diff_summary",
      "dep_graph",
      "smart_read",
      "batch_read",
      "symbol_lookup",
      "file_outline",
      "search_code",
      "prompt_cache",
      "context_budget",
      "scratchpad",
    ],
  },
  compactor: {
    name: "compactor",
    description: "Context compaction, budget monitoring & persistent scratchpad handoff",
    readOnly: false,
    tools: [
      "context_compact",
      "context_budget",
      "scratchpad",
      "token_cache",
      "compress_output",
    ],
  },
  minimal: {
    name: "minimal",
    description: "Minimal 3-tool footprint for simple file reading & search subtasks",
    readOnly: true,
    tools: ["smart_read", "search_code", "scratchpad"],
  },
  full: {
    name: "full",
    description: "Unrestricted coordinator scope with access to all tools",
    readOnly: false,
    tools: ["*"],
  },
};

export const SubagentToolScopeSchema = z.object({
  /** Role preset (`explorer`, `coder`, `tester`, `reviewer`, `compactor`, `minimal`, `full` or aliases like `research`) */
  role: z.string().optional(),
  /** Natural-language subagent task brief used to auto-select task-relevant tools (including upstream MCP tools) */
  task: z.string().optional(),
  /** Explicit allowlist patterns (`smart_*`, `github__get_*`, `execute_sql`, etc.) */
  allow: z.array(z.string()).optional(),
  /** Explicit denylist patterns overriding role, task, and allowlist */
  deny: z.array(z.string()).optional(),
  /** Exclude mutating/exec/write tools unless explicitly allowed (inherits preset default if omitted) */
  readOnly: z.boolean().optional(),
  /** Maximum number of tools to expose after filtering */
  maxTools: z.number().int().positive().optional(),
});

export type SubagentToolScope = z.infer<typeof SubagentToolScopeSchema>;

export interface ScopableTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  qualifiedName?: string;
  serverName?: string;
  originalName?: string;
  estimatedTokens?: number;
}

export interface ScopedToolFilterResult<T extends ScopableTool = ScopableTool> {
  allowed: T[];
  excluded: T[];
  resolvedRole?: SubagentRoleName;
  effectiveReadOnly: boolean;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  reductionPercent: string;
  appliedRule: string;
}

const MUTATING_LOCAL_TOOLS = new Set(["smart_exec", "smart_test"]);
const MUTATING_NAME_RE =
  /(?:^|_)(write|create|update|upsert|delete|remove|drop|insert|merge|push|apply|deploy|send|post|put|patch|execute|run|eval|modify|edit|mutate|kill|Terminate|close_?pr|approve|trigger|cancel|pin|unpin|prune)(?:$|_)/i;
const READ_SAFE_NAME_RE =
  /^(get|list|read|search|find|fetch|lookup|inspect|describe|check|show|view|analyze|diff|count|batch_read)(?:_|$)/i;

/**
 * Determine whether a tool performs state mutations or command execution.
 */
export function isMutatingTool(tool: Pick<ScopableTool, "name" | "qualifiedName" | "originalName" | "description">): boolean {
  const shortName = tool.originalName ?? (tool.name.includes("__") ? tool.name.split("__").slice(1).join("__") : tool.name);
  if (MUTATING_LOCAL_TOOLS.has(shortName)) return true;
  if (READ_SAFE_NAME_RE.test(shortName) && !/execute|write|delete|drop|mutat/i.test(shortName)) {
    return false;
  }
  return MUTATING_NAME_RE.test(shortName);
}

/**
 * Normalize role string or alias to a built-in SubagentRoleName.
 */
export function resolveRolePreset(role?: string): SubagentRolePreset | undefined {
  if (!role) return undefined;
  const canonical = ROLE_ALIASES[role.trim().toLowerCase()];
  return canonical ? SUBAGENT_ROLE_PRESETS[canonical] : undefined;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

/**
 * Match a tool against a pattern (supports exact names, globs like `github__*`,
 * and short-name matching against `server__tool` when pattern omits `__`).
 */
export function matchToolPattern(
  tool: Pick<ScopableTool, "name" | "qualifiedName" | "originalName">,
  pattern: string,
): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (p === "*") return true;
  const re = globToRegex(p);
  const candidates = new Set<string>([tool.name]);
  if (tool.qualifiedName) candidates.add(tool.qualifiedName);
  if (tool.originalName) candidates.add(tool.originalName);
  if (!p.includes("__")) {
    for (const c of [...candidates]) {
      const idx = c.indexOf("__");
      if (idx !== -1) candidates.add(c.slice(idx + 2));
    }
  }
  for (const cand of candidates) {
    if (re.test(cand)) return true;
  }
  return false;
}

function estimateSingleToolTokens(tool: ScopableTool): number {
  if (typeof tool.estimatedTokens === "number") return tool.estimatedTokens;
  if (tool.inputSchema !== undefined) {
    return estimateTokens(
      JSON.stringify({
        name: tool.qualifiedName ?? tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
      }),
    );
  }
  // Typical MCP JSON schema overhead when caller only passes name + description
  return estimateTokens(`${tool.name}: ${tool.description ?? ""}`) + 65;
}

function scoreToolForTask(tool: ScopableTool, expandedQuery: Map<string, number>): number {
  if (expandedQuery.size === 0) return 0;
  const nameTokens = tokenize(`${tool.qualifiedName ?? tool.name} ${tool.serverName ?? ""}`);
  const descTokens = tokenize(tool.description ?? "");
  let score = 0;
  const matched = new Set<string>();

  for (const [qTok, qWeight] of expandedQuery.entries()) {
    if (nameTokens.some((t) => t === qTok || t.includes(qTok) || qTok.includes(t))) {
      score += 3.0 * qWeight;
      matched.add(qTok);
    } else if (descTokens.includes(qTok)) {
      score += 1.2 * qWeight;
      matched.add(qTok);
    }
  }

  // Slight boost if multiple distinct intent terms hit
  if (matched.size > 1) {
    score *= 1 + Math.min(0.5, matched.size * 0.12);
  }
  return score;
}

/**
 * Filter a list of candidate tools for a subagent based on role preset, task brief,
 * allow/deny patterns, readOnly guard, and maxTools budget.
 */
export function filterToolsByScope<T extends ScopableTool>(
  tools: T[],
  scope: SubagentToolScope,
): ScopedToolFilterResult<T> {
  const preset = resolveRolePreset(scope.role);
  const effectiveReadOnly = scope.readOnly ?? preset?.readOnly ?? false;
  const allowPatterns = scope.allow?.filter((p) => p.trim().length > 0) ?? [];
  const denyPatterns = scope.deny?.filter((p) => p.trim().length > 0) ?? [];
  const taskQuery = scope.task?.trim() ? expandQueryTokens(scope.task) : new Map<string, number>();

  const hasPresetLimit = preset !== undefined && !preset.tools.includes("*");
  const hasExplicitScope =
    preset !== undefined ||
    allowPatterns.length > 0 ||
    denyPatterns.length > 0 ||
    taskQuery.size > 0 ||
    scope.readOnly !== undefined;

  const scored: Array<{ tool: T; score: number; included: boolean }> = [];

  for (const tool of tools) {
    // 1. Hard denylist always wins
    if (denyPatterns.some((pat) => matchToolPattern(tool, pat))) {
      scored.push({ tool, score: -1, included: false });
      continue;
    }

    const explicitAllow = allowPatterns.some((pat) => matchToolPattern(tool, pat));

    // 2. Read-only guard blocks mutating tools unless explicitly allowed
    if (effectiveReadOnly && !explicitAllow && isMutatingTool(tool)) {
      scored.push({ tool, score: -1, included: false });
      continue;
    }

    // 3. No restrictive filters provided (or full coordinator role without extra limits)
    if (!hasExplicitScope || (preset?.name === "full" && taskQuery.size === 0 && allowPatterns.length === 0)) {
      scored.push({ tool, score: 1, included: true });
      continue;
    }

    const matchesPreset =
      preset !== undefined &&
      preset.tools.some((pat) => matchToolPattern(tool, pat));
    const taskScore = scoreToolForTask(tool, taskQuery);

    if (explicitAllow) {
      scored.push({ tool, score: 100 + taskScore, included: true });
    } else if (hasPresetLimit) {
      // Include role preset defaults + high-signal task-relevant extras (e.g. upstream MCP tools)
      const isUpstreamExtra =
        tool.qualifiedName?.includes("__") ||
        (tool.serverName !== undefined && tool.serverName !== "token-saver");
      const taskThreshold = isUpstreamExtra ? 1.5 : 3.2;
      const included = matchesPreset || (taskQuery.size > 0 && taskScore >= taskThreshold);
      const rank = (matchesPreset ? 10 : 0) + taskScore;
      scored.push({ tool, score: rank, included });
    } else if (allowPatterns.length > 0 && taskQuery.size === 0) {
      // Strict explicit allowlist mode
      scored.push({ tool, score: 0, included: false });
    } else if (taskQuery.size > 0) {
      // Pure task-intent scoping: include matched tools + tiny memory/read anchor
      const isCoreAnchor =
        tool.name === "scratchpad" ||
        tool.name === "smart_read";
      const included = taskScore >= 1.2 || (isCoreAnchor && !effectiveReadOnly) || (isCoreAnchor && !isMutatingTool(tool));
      scored.push({
        tool,
        score: taskScore > 0 ? taskScore : isCoreAnchor ? 0.5 : 0,
        included,
      });
    } else {
      // readOnly-only filter
      scored.push({ tool, score: 1, included: true });
    }
  }

  let includedEntries = scored.filter((s) => s.included);
  if (typeof scope.maxTools === "number" && includedEntries.length > scope.maxTools) {
    includedEntries.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
    includedEntries = includedEntries.slice(0, scope.maxTools);
  }

  const allowedSet = new Set(includedEntries.map((s) => s.tool));
  // Deterministically sort allowed tools by name for KV prompt-cache prefix stability
  const allowed = tools
    .filter((t) => allowedSet.has(t))
    .sort((a, b) => (a.qualifiedName ?? a.name).localeCompare(b.qualifiedName ?? b.name));
  const excluded = tools
    .filter((t) => !allowedSet.has(t))
    .sort((a, b) => (a.qualifiedName ?? a.name).localeCompare(b.qualifiedName ?? b.name));

  const tokensBefore = tools.reduce((sum, t) => sum + estimateSingleToolTokens(t), 0);
  const tokensAfter = allowed.reduce((sum, t) => sum + estimateSingleToolTokens(t), 0);
  const tokensSaved = Math.max(0, tokensBefore - tokensAfter);
  const pct =
    tokensBefore > 0 ? ((tokensSaved / tokensBefore) * 100).toFixed(1) : "0.0";

  const ruleParts: string[] = [];
  if (preset) ruleParts.push(`role=${preset.name}`);
  if (scope.task) ruleParts.push(`task="${scope.task.slice(0, 48)}"`);
  if (effectiveReadOnly) ruleParts.push("readOnly=true");
  if (allowPatterns.length > 0) ruleParts.push(`allow=[${allowPatterns.join(",")}]`);
  if (denyPatterns.length > 0) ruleParts.push(`deny=[${denyPatterns.join(",")}]`);
  if (scope.maxTools) ruleParts.push(`maxTools=${scope.maxTools}`);

  return {
    allowed,
    excluded,
    resolvedRole: preset?.name,
    effectiveReadOnly,
    tokensBefore,
    tokensAfter,
    tokensSaved,
    reductionPercent: `${pct}%`,
    appliedRule: ruleParts.join(" | ") || "unrestricted",
  };
}

function splitCsv(val?: string): string[] | undefined {
  if (!val) return undefined;
  const parts = val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

/**
 * Parse SubagentToolScope from CLI argv and/or `TOKEN_SAVER_*` environment variables.
 * Returns `undefined` if no scoping options are active.
 */
export function parseScopeFromArgsOrEnv(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): SubagentToolScope | undefined {
  const getArg = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1];
    const eq = argv.find((a) => a.startsWith(`${flag}=`));
    return eq ? eq.slice(flag.length + 1) : undefined;
  };

  const role = getArg("--scope") ?? env.TOKEN_SAVER_SCOPE;
  const task = getArg("--task") ?? env.TOKEN_SAVER_TASK;
  const allow = splitCsv(getArg("--allow-tools") ?? env.TOKEN_SAVER_ALLOW_TOOLS);
  const deny = splitCsv(getArg("--deny-tools") ?? env.TOKEN_SAVER_DENY_TOOLS);
  const readOnlyFlag = argv.includes("--read-only") || env.TOKEN_SAVER_READ_ONLY === "1" || env.TOKEN_SAVER_READ_ONLY === "true";
  const maxToolsRaw = getArg("--max-tools") ?? env.TOKEN_SAVER_MAX_TOOLS;
  const maxTools = maxToolsRaw && Number(maxToolsRaw) > 0 ? Math.floor(Number(maxToolsRaw)) : undefined;

  if (!role && !task && !allow && !deny && !readOnlyFlag && !maxTools) {
    return undefined;
  }

  return {
    ...(role ? { role } : {}),
    ...(task ? { task } : {}),
    ...(allow ? { allow } : {}),
    ...(deny ? { deny } : {}),
    ...(readOnlyFlag ? { readOnly: true } : {}),
    ...(maxTools ? { maxTools } : {}),
  };
}
