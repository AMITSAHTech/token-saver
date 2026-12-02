/**
 * loop-guard — MCP tool for inspecting retry loops, classifying errors,
 * checking duplicate calls, and resetting tripped circuit breakers
 * (ISSUE-19, ISSUE-20, ISSUE-21).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { classifyError, LoopGuard } from "../guards/loop-guard.js";
import {
  captureGoodStateSnapshot,
  listSnapshots,
  rollbackToSnapshot,
} from "../guards/rollback.js";

export const sharedLoopGuard = new LoopGuard();

export function registerLoopGuardTool(server: McpServer): void {
  server.tool(
    "loop_guard",
    "Prevent wasted retry loops: check duplicate failed calls, classify errors (transient vs semantic), inspect tripped circuit breakers, or snapshot & roll back to last good state (ISSUE-19, ISSUE-20, ISSUE-21, ISSUE-24).",
    {
      action: z
        .enum(["status", "classify_error", "check", "record", "reset", "snapshot", "rollback", "list_snapshots"])
        .optional()
        .default("status")
        .describe("Loop guard operation (including good-state snapshot & rollback)"),
      tool_name: z.string().optional().describe("Tool name (for check/record)"),
      arguments: z.record(z.unknown()).optional().describe("Tool arguments (for check/record)"),
      error_text: z.string().optional().describe("Error text (for classify_error or record)"),
      is_error: z.boolean().optional().default(false).describe("Whether recorded call failed (for record)"),
      directory: z.string().optional().describe("Workspace root for snapshot/rollback (defaults to cwd)"),
      files: z.array(z.string()).optional().describe("Target file paths for snapshot/rollback (defaults to git modified files)"),
      snapshot_id: z.string().optional().describe("Specific snapshot ID for rollback (defaults to latest)"),
      label: z.string().optional().describe("Human-readable label for snapshot"),
      dry_run: z.boolean().optional().default(false).describe("Preview rollback changes without modifying files"),
    },
    async ({ action, tool_name, arguments: toolArgs, error_text, is_error, directory, files, snapshot_id, label, dry_run }) => {
      const rootDir = directory || process.cwd();
      switch (action) {
        case "snapshot": {
          const snap = captureGoodStateSnapshot(rootDir, { label, files });
          return {
            content: [
              {
                type: "text" as const,
                text: `Saved good-state snapshot \`${snap.id}\` ("${snap.label}", ${snap.fileCount} file(s)${snap.gitHead ? `, git ${snap.gitHead}` : ""}).`,
              },
            ],
          };
        }

        case "list_snapshots": {
          const snaps = listSnapshots(rootDir);
          const lines = [
            `# Good-State Snapshots (${snaps.length})`,
            ...(snaps.length > 0
              ? snaps.map((s) => `- \`${s.id}\`: "${s.label}" (${s.fileCount} file(s), ${new Date(s.createdAt).toISOString()})`)
              : ["  (no snapshots saved yet)"]),
          ];
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        }

        case "rollback": {
          const rb = rollbackToSnapshot(rootDir, {
            snapshotId: snapshot_id,
            files,
            dryRun: dry_run,
          });
          if (rb.success && !rb.dryRun) {
            sharedLoopGuard.reset();
          }
          const lines = [
            rb.message,
            ...(rb.restoredFiles.length > 0 ? [`- Restored: ${rb.restoredFiles.join(", ")}`] : []),
            ...(rb.unchangedFiles.length > 0 ? [`- Unchanged: ${rb.unchangedFiles.join(", ")}`] : []),
            ...(rb.success && !rb.dryRun ? ["- Loop guard circuit breakers reset for clean recovery."] : []),
          ];
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        }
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
