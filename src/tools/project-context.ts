/**
 * project-context — Generate/read compact `.token-saver/context.md` (ISSUE-05).
 */

import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  generateProjectContext,
  isProjectContextStale,
} from "../context/project-context.js";
import { sessionTracker } from "../context/tracker.js";

export function registerProjectContextTool(server: McpServer): void {
  server.tool(
    "project_context",
    "Auto-generate or read `.token-saver/context.md`: a compact (~500-1000 token) repo intelligence file containing stack, exact build/test commands, directories, and AST-extracted key exported symbols per module. Replaces reading package.json + multiple ls/find calls on cold start.",
    {
      action: z
        .enum(["get_or_generate", "regenerate", "status"])
        .optional()
        .default("get_or_generate")
        .describe("get_or_generate=reuse if fresh or rebuild; regenerate=force rebuild; status=check freshness"),
      directory: z.string().optional().describe("Project root directory (defaults to cwd)"),
      max_tokens: z.number().optional().default(1000).describe("Max token budget for context.md (default: 1000)"),
    },
    async ({ action, directory, max_tokens }) => {
      const rootDir = path.resolve(directory || process.cwd());

      if (action === "status") {
        const st = isProjectContextStale(rootDir);
        return {
          content: [
            {
              type: "text" as const,
              text: st.exists
                ? `Project context file: ${st.contextPath} (status: ${st.stale ? "stale — manifests changed" : "fresh"})`
                : `No project context file found at ${st.contextPath}. Call project_context(action="get_or_generate") to create it.`,
            },
          ],
        };
      }

      const res = await generateProjectContext(rootDir, {
        maxTokens: max_tokens ?? 1000,
        force: action === "regenerate",
      });

      sessionTracker.recordToolCall({
        tool: "project_context",
        tokensEmitted: res.tokens,
        tokensSaved: Math.max(0, 3500 - res.tokens),
        filePath: res.contextPath,
      });

      const statusNote = res.regenerated
        ? `Generated ${res.contextPath} (~${res.tokens} tokens, ${res.moduleCount} modules)`
        : `Reused fresh ${res.contextPath} (~${res.tokens} tokens, unchanged)`;

      return {
        content: [
          {
            type: "text" as const,
            text: `# ${statusNote}\n\n${res.content}`,
          },
        ],
      };
    },
  );
}
