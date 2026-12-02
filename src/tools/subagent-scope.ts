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
    "Filter MCP tool schemas down to the minimal subset needed for a subagent role or task (explorer, coder, tester, reviewer, compactor, minimal). Prevents 3k-15k schema token bloat per spawned subagent and generates ready-to-use CLI/proxy scope flags.",
    {
      action: z
        .enum(["recommend", "presets", "filter"])
        .optional()
        .default("recommend")
        .describe("recommend=best minimal tool subset + spawn flags; presets=list role profiles; filter=filter custom tool list"),
      role: z
        .string()
        .optional()
        .describe("Role preset: explorer, coder, tester, reviewer, compactor, minimal, full (or research/verifier/auditor)"),
      task: z
        .string()
        .optional()
        .describe("Natural-language subagent task brief used to auto-match relevant tools (works with upstream MCP tools too)"),
      allow: z.array(z.string()).optional().describe("Explicit tool or glob patterns to allow (e.g. 'github__get_*')"),
      deny: z.array(z.string()).optional().describe("Explicit tool or glob patterns to exclude"),
      read_only: z.boolean().optional().describe("Restrict subagent to non-mutating tools"),
      max_tools: z.number().int().positive().optional().describe("Hard cap on number of exposed tools"),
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
    async ({ action, role, task, allow, deny, read_only, max_tools, tools }) => {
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
