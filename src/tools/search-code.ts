/**
 * search-code — Semantic (BM25 + AST-chunk) & exact/regex code search (ISSUE-06).
 *
 * Returns compact, ranked file:line references with minimal preview lines
 * instead of dumping entire files or raw grep floods.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { glob } from "glob";
import ignore from "ignore";
import { getSemanticSearchIndex } from "../ast/semantic-search.js";
import { guardTextOutput } from "../utils/output-guard.js";
import { sessionTracker } from "../context/tracker.js";

function runExactOrRegexSearch(
  dir: string,
  files: string[],
  ig: ReturnType<typeof ignore>,
  query: string,
  options: { isRegex: boolean; maxResults: number; contextLines: number },
): Array<{ file: string; line: number; content: string; before: string; after: string }> {
  const results: Array<{ file: string; line: number; content: string; before: string; after: string }> = [];
  const regex = options.isRegex ? new RegExp(query, "gi") : null;

  for (const file of files) {
    if (results.length >= options.maxResults) break;
    const rel = path.relative(dir, file).replace(/\\/g, "/");
    if (ig.ignores(rel)) continue;
    let content: string;
    try {
      content = fs.readFileSync(file, "utf-8");
    } catch {
      continue;
    }

    const lines = content.split("\n");
    for (let i = 0; i < lines.length && results.length < options.maxResults; i++) {
      const matches = regex ? regex.test(lines[i]) : lines[i].includes(query);
      if (matches) {
        results.push({
          file: rel,
          line: i + 1,
          content: lines[i],
          before: lines.slice(Math.max(0, i - options.contextLines), i).join("\n"),
          after: lines.slice(i + 1, Math.min(lines.length, i + 1 + options.contextLines)).join("\n"),
        });
      }
      if (regex) regex.lastIndex = 0;
    }
  }

  return results;
}

export function registerSearchCodeTool(server: McpServer): void {
  server.tool(
    "search_code",
    "Search codebase with compact, ranked results. Supports natural-language semantic search (BM25 + AST symbol chunks + synonym expansion) AND exact/regex matching. Mode='auto' uses semantic search for multi-word queries or when exact search finds 0 matches.",
    {
      query: z.string().describe("Search query (natural language intent, identifier, or regex)"),
      directory: z.string().optional().describe("Directory to search (defaults to cwd)"),
      mode: z
        .enum(["auto", "semantic", "exact", "regex"])
        .optional()
        .default("auto")
        .describe("Search mode (default: auto)"),
      file_pattern: z.string().optional().default("**/*.{ts,tsx,js,jsx,py,rs,go,java,kt,dart,css,html,md}").describe("Glob for files"),
      max_results: z.number().optional().default(15).describe("Maximum results (default: 15)"),
      context_lines: z.number().optional().default(1).describe("Context lines around each match (default: 1)"),
      is_regex: z.boolean().optional().default(false).describe("Treat query as regex (legacy alias for mode='regex')"),
    },
    async ({ query, directory, mode, file_pattern, max_results, context_lines, is_regex }) => {
      const dir = path.resolve(directory || process.cwd());
      const maxRes = max_results ?? 15;
      const ctxLines = context_lines ?? 1;
      const effectiveMode = is_regex ? "regex" : mode ?? "auto";
      const pattern = file_pattern ?? "**/*.{ts,tsx,js,jsx,py,rs,go,java,kt,dart,css,html,md}";

      const looksMultiWordIntent = query.trim().split(/\s+/).length >= 2;

      if (effectiveMode === "exact" || effectiveMode === "regex" || (effectiveMode === "auto" && !looksMultiWordIntent)) {
        const ig = ignore();
        ig.add(["node_modules", ".git", "dist", "build", "__pycache__", ".next", "coverage", ".token-saver"]);
        const gp = path.join(dir, ".gitignore");
        if (fs.existsSync(gp)) ig.add(fs.readFileSync(gp, "utf-8"));

        const files = await glob(pattern, {
          cwd: dir,
          absolute: true,
          nodir: true,
          ignore: ["**/node_modules/**", "**/dist/**", "**/.git/**"],
        });

        const exactHits = runExactOrRegexSearch(dir, files, ig, query, {
          isRegex: effectiveMode === "regex",
          maxResults: maxRes,
          contextLines: ctxLines,
        });

        if (exactHits.length > 0 || effectiveMode !== "auto") {
          if (exactHits.length === 0) {
            return { content: [{ type: "text" as const, text: `No results for "${query}"` }] };
          }
          const formatted = exactHits
            .map(
              (r) =>
                `📄 **${r.file}:${r.line}**\n${r.before ? r.before + "\n" : ""}→ ${r.content}${r.after ? "\n" + r.after : ""}`,
            )
            .join("\n\n");
          const out = `# Search [${effectiveMode === "regex" ? "regex" : "exact"}]: "${query}" — ${exactHits.length} result(s)\n\n${formatted}`;
          const guarded = guardTextOutput(out, "search_code", 4000);
          sessionTracker.recordToolCall({
            tool: "search_code",
            tokensEmitted: guarded.finalTokens,
            tokensSaved: guarded.savedTokens,
          });
          return { content: [{ type: "text" as const, text: guarded.text }] };
        }
      }

      // Semantic BM25 + AST-chunk search
      const semIndex = getSemanticSearchIndex(dir);
      const matches = await semIndex.search(query, {
        filePattern: pattern,
        maxResults: maxRes,
        contextLines: Math.max(1, ctxLines),
      });

      if (matches.length === 0) {
        return { content: [{ type: "text" as const, text: `No semantic or exact results for "${query}"` }] };
      }

      const formatted = matches
        .map((m) => {
          const symTag = m.symbol ? ` (${m.kind}: \`${m.symbol}\` L${m.startLine}-${m.endLine})` : ` [L${m.startLine}-${m.endLine}]`;
          return `📄 **${m.file}:${m.bestLine}**${symTag} — score=${m.score.toFixed(1)}\n\`\`\`\n${m.preview}\n\`\`\``;
        })
        .join("\n\n");

      const out = `# Semantic Code Search [BM25+AST]: "${query}" — ${matches.length} ranked chunk(s)\n\n${formatted}`;
      const guarded = guardTextOutput(out, "search_code:semantic", 4000);
      sessionTracker.recordToolCall({
        tool: "search_code",
        tokensEmitted: guarded.finalTokens,
        tokensSaved: Math.max(0, 2500 - guarded.finalTokens) + guarded.savedTokens,
      });

      return { content: [{ type: "text" as const, text: guarded.text }] };
    },
  );
}
