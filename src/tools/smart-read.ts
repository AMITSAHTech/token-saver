/**
 * smart-read — Read only the relevant parts of a file.
 *
 * Token savings: 60-90% reduction vs full file reads.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { estimateTokens, formatTokenSavings } from "../utils/tokens.js";
import { guardTextOutput } from "../utils/output-guard.js";
import { sessionTracker } from "../context/tracker.js";

export function registerSmartReadTool(server: McpServer): void {
  server.tool(
    "smart_read",
    "Read specific parts of a file instead of the entire file. Supports line ranges, pattern matching, head/tail, and comment/blank stripping. Use this instead of read_file when you only need part of a file — saves 60-90% of tokens.",
    {
      path: z.string().describe("File path to read"),
      start_line: z.number().optional().describe("Start line (1-indexed)"),
      end_line: z.number().optional().describe("End line (1-indexed, inclusive)"),
      pattern: z.string().optional().describe("Regex pattern — returns only matching lines with context"),
      context_lines: z.number().optional().default(3).describe("Lines of context around pattern matches (default: 3)"),
      head: z.number().optional().describe("Read first N lines only"),
      tail: z.number().optional().describe("Read last N lines only"),
      strip_comments: z.boolean().optional().default(false).describe("Remove comment-only lines"),
      strip_blank_lines: z.boolean().optional().default(false).describe("Remove blank lines"),
      max_tokens: z.number().optional().default(4000).describe("Cap output tokens and spill excess to token_cache (0 = unlimited, default: 4000)"),
    },
    async ({ path: filePath, start_line, end_line, pattern, context_lines, head, tail, strip_comments, strip_blank_lines, max_tokens }) => {
      if (!fs.existsSync(filePath)) {
        return { content: [{ type: "text" as const, text: `Error: File not found: ${filePath}` }] };
      }

      const fullContent = fs.readFileSync(filePath, "utf-8");
      const fullTokens = estimateTokens(fullContent);
      let lines = fullContent.split("\n");
      const totalLines = lines.length;

      // Pattern matching mode
      if (pattern) {
        const regex = new RegExp(pattern, "gi");
        const ctx = context_lines ?? 3;
        const matchedRanges: Set<number> = new Set();

        lines.forEach((line, i) => {
          if (regex.test(line)) {
            for (let j = Math.max(0, i - ctx); j <= Math.min(lines.length - 1, i + ctx); j++) {
              matchedRanges.add(j);
            }
          }
        });

        if (matchedRanges.size === 0) {
          return { content: [{ type: "text" as const, text: `No matches for pattern "${pattern}" in ${filePath}` }] };
        }

        const sortedIndices = [...matchedRanges].sort((a, b) => a - b);
        const resultLines: string[] = [];
        let lastIdx = -2;
        for (const idx of sortedIndices) {
          if (idx > lastIdx + 1) resultLines.push("...");
          resultLines.push(`${(idx + 1).toString().padStart(4)}│ ${lines[idx]}`);
          lastIdx = idx;
        }

        const result = resultLines.join("\n");
        const savings = formatTokenSavings(fullTokens, estimateTokens(result));
        return {
          content: [{ type: "text" as const, text: `# ${path.basename(filePath)} — pattern: "${pattern}" (${totalLines} lines total)\n# ${savings}\n\n${result}` }],
        };
      }

      // Line range mode
      if (start_line || end_line) {
        const start = Math.max(1, start_line ?? 1) - 1;
        const end = Math.min(totalLines, end_line ?? totalLines);
        lines = lines.slice(start, end);

        const numbered = lines.map((l, i) => `${(start + i + 1).toString().padStart(4)}│ ${l}`);
        const result = numbered.join("\n");
        const savings = formatTokenSavings(fullTokens, estimateTokens(result));
        return {
          content: [{ type: "text" as const, text: `# ${path.basename(filePath)} [L${start + 1}-${end}] (${totalLines} lines total)\n# ${savings}\n\n${result}` }],
        };
      }

      // Head/tail mode
      if (head) lines = lines.slice(0, head);
      else if (tail) lines = lines.slice(-tail);

      // Post-processing
      if (strip_comments) {
        lines = lines.filter((l) => {
          const t = l.trim();
          return !(t.startsWith("//") || t.startsWith("#") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("*/"));
        });
      }
      if (strip_blank_lines) lines = lines.filter((l) => l.trim().length > 0);

      const rawResult = lines.join("\n");
      const guarded = guardTextOutput(rawResult, `smart_read:${path.basename(filePath)}`, max_tokens ?? 4000);
      const savings = formatTokenSavings(fullTokens, guarded.finalTokens);
      sessionTracker.recordToolCall({
        tool: "smart_read",
        tokensEmitted: guarded.finalTokens,
        tokensSaved: Math.max(0, fullTokens - guarded.finalTokens),
        filePath,
      });
      return {
        content: [{ type: "text" as const, text: `# ${path.basename(filePath)} (${totalLines} lines total)\n# ${savings}\n\n${guarded.text}` }],
      };
    },
  );
}
