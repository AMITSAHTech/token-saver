/**
 * subagent-scope — Minimal Tool Scope Filtering for Subagents (ISSUE-31).
 *
 * Computes role-based, task-intent-matched, and read-only-safe tool subsets
 * before spawning a subagent, cutting 3,000-15,000 schema tokens per subagent.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  filterToolsByScope,
  SUBAGENT_ROLE_PRESETS,
  type ScopableTool,
  type SubagentToolScope,
} from "../subagent/tool-scope.js";
import {
  recommendModelRoute,
  type ModelProvider,
  type RiskLevel,
} from "../subagent/model-router.js";
import { sessionTracker } from "../context/tracker.js";
import { estimateTokens } from "../utils/tokens.js";

function fallbackCatalog(): ScopableTool[] {
  const seen = new Set<string>();
  const out: ScopableTool[] = [];
  for (const preset of Object.values(SUBAGENT_ROLE_PRESETS)) {
    for (const t of preset.tools) {
      if (t !== "*" && !seen.has(t)) {
        seen.add(t);
        out.push({ name: t, description: t.replace(/_/g, " ") });
      }
    }
  }
  return out;
}

export function registerSubagentScopeTool(
  server: McpServer,
  getCatalog?: () => ScopableTool[],
): void {
  server.tool(
    "subagent_scope",
    "Filter MCP tool schemas down to the minimal subset needed for a subagent role or task (explorer, coder, tester, reviewer, compactor, minimal) AND recommend economy/standard/frontier model tier routing (ISSUE-31 + ISSUE-34).",
    {
      action: z
        .enum(["recommend", "presets", "filter", "route"])
        .optional()
        .default("recommend")
        .describe("recommend=tool subset + model routing; route=model tier routing only; presets=list role profiles; filter=filter custom tools"),
      role: z
        .string()
        .optional()
        .describe("Role preset: explorer, coder, tester, reviewer, compactor, minimal, full (or research/verifier/auditor)"),
      task: z
        .string()
        .optional()
        .describe("Natural-language subagent task brief used to auto-match relevant tools and score task complexity"),
      allow: z.array(z.string()).optional().describe("Explicit tool or glob patterns to allow (e.g. 'github__get_*')"),
      deny: z.array(z.string()).optional().describe("Explicit tool or glob patterns to exclude"),
      read_only: z.boolean().optional().describe("Restrict subagent to non-mutating tools"),
      max_tools: z.number().int().positive().optional().describe("Hard cap on number of exposed tools"),
      provider: z
        .enum(["all", "antigravity", "anthropic", "openai", "google"])
        .optional()
        .default("antigravity")
        .describe("Model provider for routing output (default: antigravity)"),
      file_count: z.number().int().min(0).optional().describe("Approximate number of files touched/inspected (for complexity scoring)"),
      risk_level: z.enum(["low", "medium", "high"]).optional().describe("Explicit risk level override for model routing"),
      tools: z
        .array(
          z.object({
            name: z.string(),
            description: z.string().optional(),
            inputSchema: z.unknown().optional(),
          }),
        )
        .optional()
        .describe("Optional candidate tool catalog (defaults to Token Saver's active tool list)"),
    },
    async ({ action, role, task, allow, deny, read_only, max_tools, provider, file_count, risk_level, tools }) => {
      if (action === "presets") {
        const lines = [
          "# Subagent Tool Scope Presets",
          "| Role | Read-Only | Tools | Purpose |",
          "|------|:---:|-------|---------|",
          ...Object.values(SUBAGENT_ROLE_PRESETS).map(
            (p) => `| \`${p.name}\` | ${p.readOnly ? "yes" : "no"} | ${p.tools.length} (${p.tools.slice(0, 5).join(", ")}${p.tools.length > 5 ? ", ..." : ""}) | ${p.description} |`,
          ),
          "",
          "Use: `token-saver --scope explorer` or `token-saver proxy --scope reviewer`",
        ];
        const out = lines.join("\n");
        sessionTracker.recordToolCall({ tool: "subagent_scope", tokensEmitted: estimateTokens(out), tokensSaved: 0 });
        return { content: [{ type: "text" as const, text: out }] };
      }

      if (action === "route") {
        const route = recommendModelRoute({
          task,
          role,
          fileCount: file_count,
          readOnly: read_only,
          riskLevel: risk_level as RiskLevel | undefined,
          provider: provider as ModelProvider | "all" | undefined,
        });
        const providerLines =
          provider === "all"
            ? Object.entries(route.modelsByProvider).map(([p, m]) => `  - **${p}:** \`${m}\``)
            : [`- **Recommended model (${provider}):** \`${route.recommendedModel}\` (all: antigravity=\`${route.modelsByProvider.antigravity}\`, anthropic=\`${route.modelsByProvider.anthropic}\`, openai=\`${route.modelsByProvider.openai}\`, google=\`${route.modelsByProvider.google}\`)`];
        const out = [
          `# Subtask Model Routing [tier=${route.tier}, complexity=${route.complexityScore}/100]`,
          `- **Cost savings vs frontier:** ${route.costReductionPercent} (~$${route.estimatedSavingsPer100kTokensUsd} saved / 100k input tokens)`,
          ...providerLines,
          `- **Signals:** ${route.reasons.join("; ")}`,
          `- **Escalation guardrail:** ${route.escalationRule}`,
        ].join("\n");
        sessionTracker.recordToolCall({ tool: "subagent_scope", tokensEmitted: estimateTokens(out), tokensSaved: 0 });
        return { content: [{ type: "text" as const, text: out }] };
      }

      const candidateTools: ScopableTool[] =
        tools && tools.length > 0
          ? tools
          : getCatalog && getCatalog().length > 0
            ? getCatalog()
            : fallbackCatalog();

      const scope: SubagentToolScope = {
        ...(role ? { role } : {}),
        ...(task ? { task } : {}),
        ...(allow ? { allow } : {}),
        ...(deny ? { deny } : {}),
        ...(read_only !== undefined ? { readOnly: read_only } : {}),
        ...(max_tools !== undefined ? { maxTools: max_tools } : {}),
      };

      const res = filterToolsByScope(candidateTools, scope);
      const allowedNames = res.allowed.map((t) => t.qualifiedName ?? t.name);
      const route = recommendModelRoute({
        task,
        role: res.resolvedRole ?? role,
        fileCount: file_count,
        toolCount: res.allowed.length,
        readOnly: res.effectiveReadOnly,
        riskLevel: risk_level as RiskLevel | undefined,
        provider: provider as ModelProvider | "all" | undefined,
      });

      const cliFlags: string[] = [];
      if (res.resolvedRole) cliFlags.push(`--scope ${res.resolvedRole}`);
      if (task) cliFlags.push(`--task "${task.replace(/"/g, '\\"')}"`);
      if (res.effectiveReadOnly && !res.resolvedRole) cliFlags.push("--read-only");
      if (allow && allow.length > 0) cliFlags.push(`--allow-tools ${allow.join(",")}`);
      if (deny && deny.length > 0) cliFlags.push(`--deny-tools ${deny.join(",")}`);
      if (max_tools) cliFlags.push(`--max-tools ${max_tools}`);

      const output = [
        `# Subagent Tool Scope [${res.appliedRule}]`,
        `- **Kept:** ${res.allowed.length}/${candidateTools.length} tools (excluded ${res.excluded.length}) | **Read-only:** ${res.effectiveReadOnly}`,
        `- **Schema tokens/turn:** ~${res.tokensBefore} -> ~${res.tokensAfter} (**${res.tokensSaved} tokens / ${res.reductionPercent} saved per turn**)`,
        `- **Model tier:** \`${route.tier}\` -> \`${route.recommendedModel}\` (complexity ${route.complexityScore}/100, ${route.costReductionPercent} cheaper vs frontier)`,
        "",
        `**Allowed tools:** ${allowedNames.length > 0 ? allowedNames.map((n) => `\`${n}\``).join(", ") : "(none)"}`,
        "",
        `**CLI / Proxy:** \`token-saver proxy ${cliFlags.join(" ") || `--allow-tools ${allowedNames.join(",")}`}\``,
        `**Allowed CSV (for harness allowlists):** \`${allowedNames.join(",")}\``,
      ].join("\n");

      sessionTracker.recordToolCall({
        tool: "subagent_scope",
        tokensEmitted: estimateTokens(output),
        tokensSaved: res.tokensSaved,
      });

      return { content: [{ type: "text" as const, text: output }] };
    },
  );
}
