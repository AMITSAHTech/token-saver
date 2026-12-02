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
import {
  applySlidingWindowWithSticky,
  pruneConversationHistory,
} from "../context/history-pruner.js";
import { sessionTracker } from "../context/tracker.js";

export function registerContextCompactTool(server: McpServer): void {
  server.tool(
    "context_compact",
    "Compact bloated conversation history or transcript files into a dense, lossless handoff checkpoint, analyze where tokens are wasted, or save/resume checkpoints across sessions. Use when context grows large or before /compact.",
    {
      action: z
        .enum(["compact", "analyze", "checkpoint", "resume", "prune_history", "sliding_window"])
        .describe("compact=shrink transcript; analyze=token breakdown; checkpoint/resume=handoff state; prune_history=drop stale reads/diag; sliding_window=sticky summary + last N turns"),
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

      if (action === "prune_history") {
        const res = pruneConversationHistory(rawText, {
          preserveRecentTurns: preserve_recent_turns,
        });
        sessionTracker.markCompacted(res.prunedTokens);
        const out = [
          `# History Pruned (${res.originalTokens} -> ${res.prunedTokens} tok, **${res.reductionPercent}** saved)`,
          `- Superseded reads: ${res.stats.supersededReadsRemoved} | Stale diagnostics: ${res.stats.staleDiagnosticsRemoved} | Stale searches: ${res.stats.staleSearchesRemoved} | Thinking stripped: ${res.stats.thinkingStripped}`,
          "",
          res.renderedMarkdown,
        ].join("\n");
        return { content: [{ type: "text" as const, text: out }] };
      }

      if (action === "sliding_window") {
        const res = applySlidingWindowWithSticky(rawText, {
          windowSize: preserve_recent_turns,
          maxTokens: target_tokens,
        });
        sessionTracker.markCompacted(res.finalTokens);
        return {
          content: [
            {
              type: "text" as const,
              text: `# Sliding Window + Sticky Summary (${res.originalTokens} -> ${res.finalTokens} tok, **${res.reductionPercent}** saved)\n\n${res.combinedMarkdown}`,
            },
          ],
        };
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
        .enum(["status", "configure", "reset", "turn_budget"])
        .optional()
        .default("status")
        .describe("Budget action (default: status; turn_budget=per-component turn allocation & next-call cap)"),
      window_tokens: z
        .number()
        .optional()
        .describe("Model context window size in tokens (for configure / turn_budget)"),
      system_tokens: z
        .number()
        .optional()
        .describe("Estimated system prompt + rules tokens (for turn_budget)"),
      tool_schema_tokens: z
        .number()
        .optional()
        .describe("Estimated exposed MCP tool schema tokens (for turn_budget)"),
      reserve_output_tokens: z
        .number()
        .optional()
        .describe("Tokens reserved for assistant response (for turn_budget, default: 4096)"),
      warn_ratio: z
        .number()
        .optional()
        .describe("Warning threshold ratio 0-1 (default: 0.60)"),
      compact_ratio: z
        .number()
        .optional()
        .describe("Critical compaction threshold ratio 0-1 (default: 0.75)"),
    },
    async ({ action, window_tokens, system_tokens, tool_schema_tokens, reserve_output_tokens, warn_ratio, compact_ratio }) => {
      if (action === "reset") {
        sessionTracker.reset();
        return { content: [{ type: "text" as const, text: "Session context budget tracker reset." }] };
      }

      if (action === "turn_budget") {
        const tb = sessionTracker.allocateTurnBudget({
          windowTokens: window_tokens,
          systemTokens: system_tokens,
          toolSchemaTokens: tool_schema_tokens,
          reserveOutputTokens: reserve_output_tokens,
        });
        const lines = [
          `# Turn-Level Token Budget [${tb.pressure.toUpperCase()} -> ${tb.recommendedAction}]`,
          `- **Window:** ${tb.windowTokens} | **Fixed Prefix:** ${tb.fixedPrefixTokens} | **History:** ${tb.historyTokens} | **Output Reserve:** ${tb.reserveOutputTokens}`,
          `- **Remaining headroom:** ${tb.remainingForHistoryAndOutput} tokens | **Next-call safe tool cap:** ${tb.nextTurnToolBudget} tokens`,
          `- **Avg burn/turn:** ~${tb.averageTokensPerTurn} tok | **Est. turns before compact:** ${tb.estimatedTurnsUntilCompact}`,
        ];
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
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
