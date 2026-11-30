/**
 * loop-guard — MCP tool for inspecting retry loops, classifying errors,
 * checking duplicate calls, and resetting tripped circuit breakers
 * (ISSUE-19, ISSUE-20, ISSUE-21).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { classifyError, LoopGuard } from "../guards/loop-guard.js";

export const sharedLoopGuard = new LoopGuard();

export function registerLoopGuardTool(server: McpServer): void {
  server.tool(
    "loop_guard",
    "Prevent wasted retry loops: check if a tool+args call is a duplicate failed retry, classify an error (transient vs syntax/missing/auth) for recovery guidance, inspect blocked loops, or reset a tripped circuit breaker.",
    {
      action: z
        .enum(["status", "classify_error", "check", "record", "reset"])
        .optional()
        .default("status")
        .describe("Loop guard operation"),
      tool_name: z.string().optional().describe("Tool name (for check/record)"),
      arguments: z.record(z.unknown()).optional().describe("Tool arguments (for check/record)"),
      error_text: z.string().optional().describe("Error text (for classify_error or record)"),
      is_error: z.boolean().optional().default(false).describe("Whether recorded call failed (for record)"),
    },
    async ({ action, tool_name, arguments: toolArgs, error_text, is_error }) => {
      switch (action) {
        case "classify_error": {
          if (!error_text) {
            return { content: [{ type: "text" as const, text: "Error: `error_text` is required for classify_error." }] };
          }
          const c = classifyError(error_text);
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  `# Error Classification: \`${c.category}\``,
                  `- **Retryable without code/arg change:** ${c.retryableWithoutEdit ? "Yes (transient)" : "No"}`,
                  `- **Summary:** ${c.summary}`,
                  `- **Recommended action:** ${c.recoveryHint}`,
                ].join("\n"),
              },
            ],
          };
        }

        case "check": {
          if (!tool_name) {
            return { content: [{ type: "text" as const, text: "Error: `tool_name` is required for check." }] };
          }
          const decision = sharedLoopGuard.checkBeforeCall(tool_name, toolArgs);
          return {
            content: [
              {
                type: "text" as const,
                text: decision.allowed
                  ? `ALLOWED (${decision.signature})`
                  : `BLOCKED [${decision.blockType}]: ${decision.reason}`,
              },
            ],
          };
        }

        case "record": {
          if (!tool_name) {
            return { content: [{ type: "text" as const, text: "Error: `tool_name` is required for record." }] };
          }
          const res = sharedLoopGuard.recordResult({
            toolName: tool_name,
            args: toolArgs,
            isError: is_error ?? false,
            errorText: error_text,
          });
          return {
            content: [
              {
                type: "text" as const,
                text: res.classifiedError
                  ? `Recorded failure (${res.classifiedError.category}): ${res.classifiedError.recoveryHint}`
                  : `Recorded success.${res.mutatedEpoch ? " (Workspace mutation epoch incremented)" : ""}`,
              },
            ],
          };
        }

        case "reset": {
          sharedLoopGuard.reset();
          return { content: [{ type: "text" as const, text: "Loop guard ledger & circuit breakers reset." }] };
        }

        case "status":
        default: {
          const st = sharedLoopGuard.getState();
          const tripped = Object.entries(st.consecutiveFailuresByTool)
            .filter(([, count]) => count > 0)
            .map(([name, count]) => `  - ${name}: ${count} consecutive failure(s)`);
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  `# Loop Guard Status`,
                  `- **Mutation epoch:** ${st.mutationEpoch}`,
                  `- **Tracked signatures:** ${Object.keys(st.entries).length}`,
                  `- **Blocked duplicate/loop calls:** ${st.blockedCount} (saved ~${st.tokensSavedEstimate} tokens)`,
                  "",
                  "## Active Failure Streaks",
                  ...(tripped.length > 0 ? tripped : ["  (none)"]),
                ].join("\n"),
              },
            ],
          };
        }
      }
    },
  );
}
