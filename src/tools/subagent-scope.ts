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
import {
  compressSubagentReturn,
  deduplicatePollHistory,
  optimizePollingSchedule,
  optimizeSubagentBrief,
} from "../subagent/delegation-optimizer.js";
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
        .enum(["recommend", "presets", "filter", "route", "optimize_brief", "compress_return", "optimize_poll"])
        .optional()
        .default("recommend")
        .describe("recommend=tool subset+routing; route=model routing; optimize_brief=compress child prompt; compress_return=compress worker output; optimize_poll=adaptive backoff"),
      role: z
        .string()
        .optional()
        .describe("Role preset: explorer, coder, tester, reviewer, compactor, minimal, full (or research/verifier/auditor)"),
      task: z
        .string()
        .optional()
        .describe("Natural-language subagent task brief used to auto-match relevant tools and score task complexity"),
      text: z.string().optional().describe("Raw subagent brief (optimize_brief) or verbose worker output (compress_return)"),
      target_files: z.array(z.string()).optional().describe("Target file paths for brief scoping (optimize_brief)"),
      reply_budget_tokens: z.number().int().positive().optional().describe("Target max tokens for subagent reply (default: 300)"),
      max_tokens: z.number().int().positive().optional().describe("Max tokens for compressed subagent return (default: 400)"),
      label: z.string().optional().describe("Optional worker label (compress_return)"),
      poll_count: z.number().int().min(0).optional().describe("Polls executed so far (optimize_poll)"),
      unchanged_count: z.number().int().min(0).optional().describe("Consecutive unchanged polls (optimize_poll)"),
      current_interval_ms: z.number().int().positive().optional().describe("Current poll interval in ms (default: 5000)"),
      is_terminal: z.boolean().optional().describe("True if background task reached terminal state"),
      supports_events: z.boolean().optional().describe("True if harness provides reactive completion notifications"),
      poll_outputs: z.array(z.string()).optional().describe("Optional sequence of raw poll statuses to deduplicate into state transitions"),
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
    async ({
      action,
      role,
      task,
      text,
      target_files,
      reply_budget_tokens,
      max_tokens,
      label,
      poll_count,
      unchanged_count,
      current_interval_ms,
      is_terminal,
      supports_events,
      poll_outputs,
      allow,
      deny,
      read_only,
      max_tools,
      provider,
      file_count,
      risk_level,
      tools,
    }) => {
      if (action === "optimize_brief") {
        const raw = text ?? task ?? "";
        if (!raw.trim()) {
          return { content: [{ type: "text" as const, text: "Error: Provide `text` or `task` for optimize_brief." }] };
        }
        const opt = optimizeSubagentBrief(raw, {
          role,
          targetFiles: target_files,
          replyBudgetTokens: reply_budget_tokens,
        });
        const out = [
          `# Optimized Subagent Brief (${opt.originalTokens} -> ${opt.optimizedTokens} tok, **${opt.reductionPercent}** saved)`,
          `- Stripped filler: ${opt.strippedFillerCount} | Collapsed code blocks: ${opt.collapsedCodeBlocks} | Dedup lines: ${opt.deduplicatedLines}`,
          "",
          opt.optimizedBrief,
        ].join("\n");
        sessionTracker.recordToolCall({ tool: "subagent_scope", tokensEmitted: estimateTokens(out), tokensSaved: opt.tokensSaved });
        return { content: [{ type: "text" as const, text: out }] };
      }

      if (action === "compress_return") {
        const raw = text ?? "";
        if (!raw.trim()) {
          return { content: [{ type: "text" as const, text: "Error: Provide `text` for compress_return." }] };
        }
        const cr = compressSubagentReturn(raw, { label, maxTokens: max_tokens });
        const cacheNote = cr.cacheKey ? `\n- Full return cached at \`token_cache\` key: \`${cr.cacheKey}\`` : "";
        const out = [
          `# Compressed Subagent Return (${cr.originalTokens} -> ${cr.compressedTokens} tok, **${cr.reductionPercent}** saved)${cacheNote}`,
          "",
          cr.compressed,
        ].join("\n");
        sessionTracker.recordToolCall({ tool: "subagent_scope", tokensEmitted: estimateTokens(out), tokensSaved: cr.tokensSaved });
        return { content: [{ type: "text" as const, text: out }] };
      }

      if (action === "optimize_poll") {
        const dec = optimizePollingSchedule({
          pollCount: poll_count,
          unchangedCount: unchanged_count,
          currentIntervalMs: current_interval_ms,
          isTerminal: is_terminal,
          supportsEvents: supports_events,
        });
        const historyBlock =
          poll_outputs && poll_outputs.length > 0
            ? `\n\n${deduplicatePollHistory(poll_outputs).summary}`
            : "";
        const out = [
          `# Poll Schedule Decision [${dec.action}]`,
          `- **Next interval:** ${dec.nextIntervalMs}ms | **Est. tokens saved vs naive polling:** ~${dec.estimatedTokensSavedVsNaive}`,
          `- **Reason:** ${dec.reason}${historyBlock}`,
        ].join("\n");
        sessionTracker.recordToolCall({ tool: "subagent_scope", tokensEmitted: estimateTokens(out), tokensSaved: dec.estimatedTokensSavedVsNaive });
        return { content: [{ type: "text" as const, text: out }] };
      }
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
