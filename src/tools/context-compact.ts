/**
 * context-compact & context-budget — MCP tools for Context Compaction (ISSUE-13)
 * and Session Token Budget Tracking (ISSUE-18).
 *
 * Works across all MCP clients (Antigravity, Claude, Cursor, Windsurf).
 */

import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  analyzeTranscript,
  compactTranscript,
  loadLatestCheckpoint,
  saveCheckpoint,
} from "../context/compactor.js";
import { sessionTracker } from "../context/tracker.js";

export function registerContextCompactTool(server: McpServer): void {
  server.tool(
    "context_compact",
    "Compact bloated conversation history or transcript files into a dense, lossless handoff checkpoint, analyze where tokens are wasted, or save/resume checkpoints across sessions. Use when context grows large or before /compact.",
    {
      action: z
        .enum(["compact", "analyze", "checkpoint", "resume"])
        .describe("compact=shrink text/transcript; analyze=breakdown token waste; checkpoint=save manual task state; resume=load latest checkpoint"),
      input: z
        .string()
        .optional()
        .describe("Raw conversation text, JSON messages, or JSONL content (required for compact/analyze unless transcript_path is given, or checkpoint summary text)"),
      transcript_path: z
        .string()
        .optional()
        .describe("Optional path to a .jsonl / .json / .md transcript file to compact or analyze"),
      target_tokens: z
        .number()
        .optional()
        .default(4000)
        .describe("Target max tokens for compacted output (default: 4000)"),
      preserve_recent_turns: z
        .number()
        .optional()
        .default(4)
        .describe("Number of most recent turns to preserve in high fidelity (default: 4)"),
      threshold_tokens: z
        .number()
        .optional()
        .describe("Optional threshold: only compact if transcript exceeds this token count"),
      checkpoint_id: z
        .string()
        .optional()
        .describe("Optional identifier for saving checkpoint (defaults to timestamp)"),
      title: z
        .string()
        .optional()
        .describe("Optional task title for the checkpoint"),
      save_to_disk: z
        .boolean()
        .optional()
        .default(true)
        .describe("Persist compacted checkpoint to .token-saver/checkpoints/ (default: true)"),
      cwd: z
        .string()
        .optional()
        .describe("Workspace directory for checkpoints (defaults to cwd)"),
    },
    async ({
      action,
      input,
      transcript_path,
      target_tokens,
      preserve_recent_turns,
      threshold_tokens,
      checkpoint_id,
      title,
      save_to_disk,
      cwd,
    }) => {
      const workspaceDir = cwd || process.cwd();

      if (action === "resume") {
        const latest = loadLatestCheckpoint(workspaceDir);
        if (!latest) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No saved context checkpoints found in `.token-saver/checkpoints/` or `~/.token-saver/checkpoints/`.",
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: `# Resumed Checkpoint (${latest.path})\n\n${latest.content}`,
            },
          ],
        };
      }

      if (action === "checkpoint") {
        const snap = sessionTracker.getSnapshot();
        const body = [
          `# Task Checkpoint${title ? `: ${title}` : ""}`,
          `- Saved at: ${new Date().toISOString()}`,
          `- Tracked turns: ${snap.turnCount} | Files touched: ${snap.filesTouched.join(", ") || "none"}`,
          "",
          "## State & Next Steps",
          input?.trim() || "(no summary notes provided)",
        ].join("\n");

        const saved = saveCheckpoint(body, { cwd: workspaceDir, id: checkpoint_id });
        sessionTracker.markCompacted(saved.tokens);
        return {
          content: [
            {
              type: "text" as const,
              text: `✅ Saved checkpoint (~${saved.tokens} tokens) to ${saved.path}.\nYou can resume cleanly in a fresh session via \`context_compact(action="resume")\`.`,
            },
          ],
        };
      }

      // compact or analyze -> load from transcript_path or input
      let rawText = input ?? "";
      if (transcript_path) {
        if (!fs.existsSync(transcript_path)) {
          return {
            content: [{ type: "text" as const, text: `Error: Transcript file not found: ${transcript_path}` }],
          };
        }
        rawText = fs.readFileSync(transcript_path, "utf-8");
      }

      if (!rawText.trim()) {
        return {
          content: [{ type: "text" as const, text: "Error: Provide either `input` or `transcript_path`." }],
        };
      }

      if (action === "analyze") {
        const analysis = analyzeTranscript(rawText);
        const lines = [
          `# Transcript Token Analysis (${analysis.format})`,
          `- **Turns:** ${analysis.turnCount} | **Total tokens:** ~${analysis.totalTokens}`,
          `- **Estimated compaction savings:** ~${analysis.estimatedSavingsIfCompactedPercent}`,
          "",
          "## Breakdown",
          `- Tool outputs: ~${analysis.breakdown.toolOutputTokens} tokens`,
          `- Assistant text/calls: ~${analysis.breakdown.assistantTokens} tokens`,
          `- Thinking/reasoning: ~${analysis.breakdown.thinkingTokens} tokens`,
          `- User messages: ~${analysis.breakdown.userTokens} tokens`,
          `- Duplicate/superseded file reads: ${analysis.duplicateReadCount} (~${analysis.duplicateReadTokens} tokens)`,
          "",
          "## Top Oversized Tool Outputs",
          ...(analysis.oversizedToolOutputs.length > 0
            ? analysis.oversizedToolOutputs.map(
                (o) => `  - [step ${o.index}] ${o.tool}: ~${o.tokens} tokens`,
              )
            : ["  (none >= 400 tokens)"]),
          "",
          `Files modified (${analysis.filesModified.length}): ${analysis.filesModified.join(", ") || "none"}`,
          `Files read (${analysis.filesRead.length}): ${analysis.filesRead.slice(0, 12).join(", ") || "none"}${analysis.filesRead.length > 12 ? ", ..." : ""}`,
        ];
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      }

      // action === "compact"
      const result = compactTranscript(rawText, {
        targetTokens: target_tokens,
        preserveRecentTurns: preserve_recent_turns,
        thresholdTokens: threshold_tokens,
        title,
      });

      if (!result.wasCompacted) {
        return {
          content: [{ type: "text" as const, text: result.reason }],
        };
      }

      let savedNotice = "";
      if (save_to_disk !== false) {
        const saved = saveCheckpoint(result.compactedMarkdown, {
          cwd: workspaceDir,
          id: checkpoint_id,
        });
        savedNotice = `\nCheckpoint saved: ${saved.path}`;
      }

      sessionTracker.markCompacted(result.compactedTokens);

      return {
        content: [
          {
            type: "text" as const,
            text:
              `# Compaction Complete (${result.originalTokens} -> ${result.compactedTokens} tokens, **${result.reductionPercent}** reduction; saved ~${result.tokensSaved} tokens)${savedNotice}\n\n` +
              result.compactedMarkdown,
          },
        ],
      };
    },
  );

  server.tool(
    "context_budget",
    "Monitor current session context window pressure, cumulative tool-output tokens, files touched, and compaction threshold status.",
    {
      action: z
        .enum(["status", "configure", "reset"])
        .optional()
        .default("status")
        .describe("Budget action"),
      window_tokens: z
        .number()
        .optional()
        .describe("Model context window size in tokens (for configure)"),
      warn_ratio: z
        .number()
        .optional()
        .describe("Warning threshold ratio 0-1 (default: 0.60)"),
      compact_ratio: z
        .number()
        .optional()
        .describe("Critical compaction threshold ratio 0-1 (default: 0.75)"),
    },
    async ({ action, window_tokens, warn_ratio, compact_ratio }) => {
      if (action === "reset") {
        sessionTracker.reset();
        return { content: [{ type: "text" as const, text: "Session context budget tracker reset." }] };
      }

      if (action === "configure") {
        const updated = sessionTracker.configure({
          windowTokens: window_tokens,
          warnRatio: warn_ratio,
          compactRatio: compact_ratio,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Updated budget config: window=${updated.windowTokens}, warn=${(updated.warnRatio * 100).toFixed(0)}%, compact=${(updated.compactRatio * 100).toFixed(0)}%`,
            },
          ],
        };
      }

      const snap = sessionTracker.getSnapshot();
      const icon =
        snap.pressure === "critical" ? "🔴" : snap.pressure === "warning" ? "🟡" : "🟢";
      const lines = [
        `# Context Budget Status ${icon} [${snap.pressure.toUpperCase()}]`,
        `- **Estimated per-turn input:** ~${snap.estimatedTotalPerTurnTokens} / ${snap.config.windowTokens} tokens (${snap.utilizationPercent})`,
        `- **Tracked tool turns:** ${snap.turnCount} | **Compactions performed:** ${snap.compactionCount}`,
        `- **Tokens saved by Token Saver this session:** ~${snap.totalTokensSavedByTools}`,
        `- **Files touched (${snap.filesTouched.length}):** ${snap.filesTouched.slice(0, 10).join(", ") || "none"}${snap.filesTouched.length > 10 ? ", ..." : ""}`,
        "",
        "## Top Token Consumers",
        ...(snap.topTokenConsumers.length > 0
          ? snap.topTokenConsumers.map(
              (c) => `  - ${c.tool}: ~${c.tokens} tokens (${c.calls} call${c.calls === 1 ? "" : "s"})`,
            )
          : ["  (no tool calls recorded yet)"]),
        "",
        `**Recommendation:** ${snap.recommendation}`,
      ];

      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    },
  );
}
