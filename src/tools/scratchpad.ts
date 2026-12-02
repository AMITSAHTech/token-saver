/**
 * scratchpad — MCP tool for external working state & computation ledger
 * (ISSUE-16, ISSUE-42, ISSUE-43).
 */

import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { WorkspaceScratchpad, type TodoStatus } from "../context/scratchpad.js";

export function registerScratchpadTool(server: McpServer): void {
  server.tool(
    "scratchpad",
    "Externalize task goals, checklists, verified facts/decisions, and completed-work ledgers to `.token-saver/scratchpad.json` so working state stays out of rolling chat history and survives across turns/compactions.",
    {
      action: z
        .enum(["read", "set_goal", "todo", "note", "log_work", "check_work", "clear"])
        .optional()
        .default("read")
        .describe("Scratchpad operation"),
      directory: z.string().optional().describe("Workspace directory (defaults to cwd)"),
      query: z.string().optional().describe("Filter/search query (for read or check_work)"),
      goal: z.string().optional().describe("Active goal text (for set_goal)"),
      todo_id: z.string().optional().describe("Todo item ID (for todo)"),
      text: z.string().optional().describe("Todo description (for todo)"),
      status: z.enum(["pending", "in_progress", "done", "blocked"]).optional().describe("Todo status (for todo)"),
      key: z.string().optional().describe("Fact/decision key (for note)"),
      value: z.string().optional().describe("Fact/decision value (for note)"),
      task: z.string().optional().describe("Completed task/analysis name (for log_work)"),
      outcome: z.string().optional().describe("Result summary (for log_work)"),
      files: z.array(z.string()).optional().describe("Files covered (for log_work)"),
      keep_facts: z.boolean().optional().default(false).describe("Preserve facts when clearing"),
      max_tokens: z.number().optional().default(600).describe("Max tokens on read (default: 600)"),
    },
    async ({
      action,
      directory,
      query,
      goal,
      todo_id,
      text,
      status,
      key,
      value,
      task,
      outcome,
      files,
      keep_facts,
      max_tokens,
    }) => {
      const rootDir = path.resolve(directory || process.cwd());
      const pad = new WorkspaceScratchpad(rootDir);

      switch (action) {
        case "set_goal": {
          if (!goal) return { content: [{ type: "text" as const, text: "Error: `goal` is required for set_goal." }] };
          pad.setGoal(goal);
          return { content: [{ type: "text" as const, text: `Saved goal to ${pad.getPaths().mdPath}.` }] };
        }
        case "todo": {
          const item = pad.upsertTodo({
            id: todo_id,
            text,
            status: status as TodoStatus | undefined,
          });
          return {
            content: [{ type: "text" as const, text: `Todo [${item.id}] (${item.status}): ${item.text}` }],
          };
        }
        case "note": {
          if (!key || !value) {
            return { content: [{ type: "text" as const, text: "Error: `key` and `value` are required for note." }] };
          }
          const fact = pad.setFact(key, value);
          return { content: [{ type: "text" as const, text: `Recorded fact **${fact.key}**: ${fact.value}` }] };
        }
        case "log_work": {
          if (!task || !outcome) {
            return { content: [{ type: "text" as const, text: "Error: `task` and `outcome` are required for log_work." }] };
          }
          const entry = pad.logWork({ task, outcome, files });
          return {
            content: [{ type: "text" as const, text: `Logged in computation ledger: \`${entry.task}\` → ${entry.outcome}` }],
          };
        }
        case "check_work": {
          const matches = pad.checkLedger(query ?? "");
          if (matches.length === 0) {
            return { content: [{ type: "text" as const, text: `No prior completed work matching "${query ?? ""}".` }] };
          }
          const lines = matches.map(
            (m) => `- \`${m.task}\` → ${m.outcome}${m.files?.length ? ` [${m.files.join(", ")}]` : ""}`,
          );
          return {
            content: [{ type: "text" as const, text: `# Prior Completed Work (${matches.length})\n\n${lines.join("\n")}` }],
          };
        }
        case "clear": {
          pad.clear(keep_facts ?? false);
          return { content: [{ type: "text" as const, text: "Scratchpad cleared." }] };
        }
        case "read":
        default: {
          return {
            content: [{ type: "text" as const, text: pad.renderCompact(max_tokens ?? 600, query) }],
          };
        }
      }
    },
  );
}
