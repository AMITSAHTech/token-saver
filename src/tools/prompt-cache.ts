/**
 * prompt-cache — MCP tool for Prompt Caching Optimization, Tool Schema Stabilization,
 * Workspace Cache Auditing & Hit-Rate Monitoring (ISSUE-36, ISSUE-37, ISSUE-38, ISSUE-39).
 */

import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  auditPromptCache,
  auditWorkspaceForCaching,
  CacheHitMonitor,
  optimizePromptPayload,
  type CacheProvider,
  type PromptPayload,
} from "../cache/prompt-optimizer.js";

export const sharedCacheMonitor = new CacheHitMonitor();

export function registerPromptCacheTool(server: McpServer): void {
  server.tool(
    "prompt_cache",
    "Optimize prompt payloads for provider KV caching (Anthropic, OpenAI, Google), audit AGENTS.md/rules/MCP configs for cache-breaking dynamic prefixes, stabilize tool schemas, and track cache hit rates.",
    {
      action: z
        .enum(["audit", "optimize", "audit_workspace", "monitor_record", "monitor_status"])
        .optional()
        .default("audit_workspace")
        .describe("Prompt cache action"),
      system: z.string().optional().describe("System prompt text to audit or optimize"),
      file_path: z.string().optional().describe("Path to a rules/prompt file (e.g. AGENTS.md) to audit"),
      payload_json: z
        .string()
        .optional()
        .describe("Optional JSON string with { system?, tools?, messages? }"),
      provider: z
        .enum(["anthropic", "openai", "google", "generic"])
        .optional()
        .default("generic")
        .describe("Target LLM provider for cache_control breakpoints (for optimize)"),
      anthropic_ttl: z.enum(["5m", "1h"]).optional().default("5m").describe("Anthropic cache TTL"),
      cwd: z.string().optional().describe("Workspace directory (for audit_workspace)"),
      input_tokens: z.number().optional().describe("Total input tokens for monitor_record"),
      cache_read_tokens: z.number().optional().describe("Cache read tokens for monitor_record"),
      cache_write_tokens: z.number().optional().describe("Cache write tokens for monitor_record"),
      prefix_hash: z.string().optional().describe("Prefix hash for monitor_record"),
    },
    async ({
      action,
      system,
      file_path,
      payload_json,
      provider,
      anthropic_ttl,
      cwd,
      input_tokens,
      cache_read_tokens,
      cache_write_tokens,
      prefix_hash,
    }) => {
      if (action === "monitor_record") {
        if (input_tokens === undefined || cache_read_tokens === undefined) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Error: `input_tokens` and `cache_read_tokens` are required for monitor_record.",
              },
            ],
          };
        }
        const rec = sharedCacheMonitor.recordTurn({
          inputTokens: input_tokens,
          cacheReadTokens: cache_read_tokens,
          cacheWriteTokens: cache_write_tokens,
          prefixHash: prefix_hash,
        });
        const sum = sharedCacheMonitor.getSummary();
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Recorded Turn ${rec.turn}: hitRate=${sum.cacheHitRatePercent}, estCostSavings=${sum.estimatedCostSavingsPercent}` +
                (rec.missReason ? `\n⚠️ Alert: ${rec.missReason}` : ""),
            },
          ],
        };
      }

      if (action === "monitor_status") {
        const sum = sharedCacheMonitor.getSummary();
        return {
          content: [
            {
              type: "text" as const,
              text: [
                `# Prompt Cache Hit Monitor`,
                `- **Turns tracked:** ${sum.turnsTracked}`,
                `- **Total input tokens:** ${sum.totalInputTokens} | **Cache reads:** ${sum.totalCacheReadTokens} | **Cache writes:** ${sum.totalCacheWriteTokens}`,
                `- **Cache hit rate:** ${sum.cacheHitRatePercent} | **Est. input cost savings:** ${sum.estimatedCostSavingsPercent}`,
                `- **Prefix breaks detected:** ${sum.prefixBreakCount}`,
                ...(sum.recentAlerts.length > 0
                  ? ["", "## Recent Miss Alerts", ...sum.recentAlerts.map((a) => `- ${a}`)]
                  : []),
              ].join("\n"),
            },
          ],
        };
      }

      if (action === "audit_workspace") {
        const res = auditWorkspaceForCaching(cwd || process.cwd());
        const lines = [
          `# Workspace Prompt Cache Audit (Score: ${res.overallScore}/100)`,
          `Scanned ${res.filesScanned.length} file(s): ${res.filesScanned.join(", ") || "none"}`,
          "",
        ];
        if (res.findings.length === 0) {
          lines.push("✅ No cache-breaking dynamic prefixes or unsorted tool configs found.");
        } else {
          for (const f of res.findings) {
            lines.push(`## 📄 ${f.file}`);
            for (const iss of f.issues) {
              lines.push(`- [${iss.severity.toUpperCase()}] ${iss.code} (${iss.location}): ${iss.recommendation}`);
            }
          }
        }
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      }

      // Build PromptPayload from payload_json, file_path, or system
      let payload: PromptPayload = {};
      if (payload_json) {
        try {
          payload = JSON.parse(payload_json) as PromptPayload;
        } catch (err) {
          return {
            content: [{ type: "text" as const, text: `Error parsing payload_json: ${err}` }],
          };
        }
      } else if (file_path) {
        if (!fs.existsSync(file_path)) {
          return { content: [{ type: "text" as const, text: `Error: File not found: ${file_path}` }] };
        }
        payload = { system: fs.readFileSync(file_path, "utf-8") };
      } else if (system) {
        payload = { system };
      } else {
        return {
          content: [{ type: "text" as const, text: "Error: Provide `payload_json`, `file_path`, or `system`." }],
        };
      }

      if (action === "audit") {
        const report = auditPromptCache(payload);
        const lines = [
          `# Prompt Cache Audit (Score: ${report.score}/100)`,
          `- **Static prefix:** ~${report.prefixTokens} tokens | **Dynamic suffix:** ~${report.dynamicSuffixTokens} tokens (${report.cacheableRatioPercent} cacheable)`,
          `- **Prefix hash:** \`${report.prefixHash}\``,
          "",
          ...(report.issues.length === 0
            ? ["✅ Prefix is clean and cache-optimal."]
            : report.issues.map(
                (i) =>
                  `- [${i.severity.toUpperCase()}] \`${i.code}\` at \`${i.location}\`${i.sample ? ` (\`${i.sample}\`)` : ""}: ${i.recommendation}`,
              )),
        ];
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      }

      // action === "optimize"
      const opt = optimizePromptPayload(payload, {
        provider: (provider ?? "generic") as CacheProvider,
        anthropicTtl: anthropic_ttl ?? "5m",
      });
      return {
        content: [
          {
            type: "text" as const,
            text: [
              `# Prompt Cache Optimization [${opt.provider}]`,
              `- **Prefix tokens:** ~${opt.prefixTokens} | **Prefix hash:** \`${opt.prefixHash}\``,
              `- **Dynamic lines isolated:** ${opt.extractedDynamicLines.length} | **Tools reordered:** ${opt.toolsReordered} | **Breakpoints added:** ${opt.breakpointsAdded}`,
              ...opt.notes.map((n) => `- ${n}`),
              "",
              "```json",
              JSON.stringify(opt.optimized, null, 2),
              "```",
            ].join("\n"),
          },
        ],
      };
    },
  );
}
