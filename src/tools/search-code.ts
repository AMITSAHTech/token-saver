/**
 * search-code — Code search with compact, ranked results.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { glob } from "glob";
import ignore from "ignore";

export function registerSearchCodeTool(server: McpServer): void {
  server.tool(
    "search_code",
    "Search for code patterns across the project with compact, ranked results. Returns file:line references with minimal context. Much more token-efficient than grep + multiple read_file calls.",
    {
      query: z.string().describe("Search query (string or regex)"),
      directory: z.string().optional().describe("Directory to search (defaults to cwd)"),
      file_pattern: z.string().optional().default("**/*.{ts,tsx,js,jsx,py,rs,go,java,kt,dart,css,html}").describe("Glob for files"),
      max_results: z.number().optional().default(20).describe("Maximum results"),
      context_lines: z.number().optional().default(1).describe("Context lines around each match"),
      is_regex: z.boolean().optional().default(false).describe("Treat query as regex"),
    },
    async ({ query, directory, file_pattern, max_results, context_lines, is_regex }) => {
      const dir = directory || process.cwd();
      const maxRes = max_results ?? 20;
      const ctxLines = context_lines ?? 1;

      const ig = ignore();
      ig.add(["node_modules", ".git", "dist", "build", "__pycache__", ".next", "coverage"]);
      const gp = path.join(dir, ".gitignore");
      if (fs.existsSync(gp)) ig.add(fs.readFileSync(gp, "utf-8"));

      const files = await glob(file_pattern ?? "**/*.{ts,tsx,js,jsx,py,rs,go,java,kt,dart,css,html}", {
        cwd: dir, absolute: true, ignore: ["**/node_modules/**", "**/dist/**", "**/.git/**"],
      });

      const results: { file: string; line: number; content: string; before: string; after: string }[] = [];
      const regex = is_regex ? new RegExp(query, "gi") : null;

      for (const file of files) {
        if (results.length >= maxRes) break;
        const rel = path.relative(dir, file);
        if (ig.ignores(rel)) continue;
        let content: string;
        try { content = fs.readFileSync(file, "utf-8"); } catch { continue; }

        const lines = content.split("\n");
        for (let i = 0; i < lines.length && results.length < maxRes; i++) {
          const matches = regex ? regex.test(lines[i]) : lines[i].includes(query);
          if (matches) {
            results.push({
              file: rel, line: i + 1, content: lines[i],
              before: lines.slice(Math.max(0, i - ctxLines), i).join("\n"),
              after: lines.slice(i + 1, Math.min(lines.length, i + 1 + ctxLines)).join("\n"),
            });
          }
          if (regex) regex.lastIndex = 0;
        }
      }

      if (results.length === 0) return { content: [{ type: "text" as const, text: `No results for "${query}"` }] };

      const formatted = results.map((r) =>
        `📄 **${r.file}:${r.line}**\n${r.before ? r.before + "\n" : ""}→ ${r.content}${r.after ? "\n" + r.after : ""}`
      ).join("\n\n");

      return { content: [{ type: "text" as const, text: `# Search: "${query}" — ${results.length} result(s)\n\n${formatted}` }] };
    },
  );
}
