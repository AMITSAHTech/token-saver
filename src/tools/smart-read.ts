/**
 * smart-read — Read only the relevant parts of a file with SHA-256
 * content fingerprinting (ISSUE-04 + ISSUE-41).
 *
 * Skips redundant re-reads when the exact slice has not changed on disk
 * (and session wasn't compacted), saving up to 99% of repeat-read tokens.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { estimateTokens, formatTokenSavings } from "../utils/tokens.js";
import { guardTextOutput } from "../utils/output-guard.js";
import { sessionTracker } from "../context/tracker.js";
import { sharedFileFingerprints } from "../utils/file-fingerprint.js";

function buildSliceKey(opts: {
  start_line?: number;
  end_line?: number;
  pattern?: string;
  context_lines?: number;
  head?: number;
  tail?: number;
  strip_comments?: boolean;
  strip_blank_lines?: boolean;
}): string {
  if (opts.pattern) {
    return `pattern:${opts.pattern}:ctx=${opts.context_lines ?? 3}`;
  }
  if (opts.start_line || opts.end_line) {
    return `range:${opts.start_line ?? 1}-${opts.end_line ?? "end"}`;
  }
  if (opts.head) return `head:${opts.head}`;
  if (opts.tail) return `tail:${opts.tail}`;
  return `full:sc=${Boolean(opts.strip_comments)}:sb=${Boolean(opts.strip_blank_lines)}`;
}

export function registerSmartReadTool(server: McpServer): void {
  server.tool(
    "smart_read",
    "Read specific parts of a file instead of the entire file. Supports line ranges, pattern matching, head/tail, comment/blank stripping, and SHA-256 fingerprinting to skip unchanged re-reads.",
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
      force: z.boolean().optional().default(false).describe("Force re-read even if file SHA-256 fingerprint is unchanged"),
    },
    async ({ path: filePath, start_line, end_line, pattern, context_lines, head, tail, strip_comments, strip_blank_lines, max_tokens, force }) => {
      if (!fs.existsSync(filePath)) {
        return { content: [{ type: "text" as const, text: `Error: File not found: ${filePath}` }] };
      }

      const absPath = path.resolve(filePath);
      const fullContent = fs.readFileSync(absPath, "utf-8");
      const fullTokens = estimateTokens(fullContent);
      const sliceKey = buildSliceKey({
        start_line,
        end_line,
        pattern,
        context_lines,
        head,
        tail,
        strip_comments,
        strip_blank_lines,
      });

      const compactionEpoch = sessionTracker.getSnapshot().compactionCount;
      const fpCheck = sharedFileFingerprints.check(absPath, sliceKey, fullContent, {
        force: force ?? false,
        compactionEpoch,
      });

      if (fpCheck.status === "unchanged_hit") {
        sessionTracker.recordToolCall({
          tool: "smart_read",
          tokensEmitted: estimateTokens(fpCheck.stubMessage),
          tokensSaved: fpCheck.tokensSaved,
          filePath: absPath,
        });
        return { content: [{ type: "text" as const, text: fpCheck.stubMessage }] };
      }

      const modNotice =
        fpCheck.status === "modified_since_read"
          ? `# [MODIFIED since earlier read (${fpCheck.previousSha256} -> ${fpCheck.sha256})]\n`
          : "";

      let lines = fullContent.split("\n");
      const totalLines = lines.length;
      let label = `(${totalLines} lines total)`;
      let bodyText: string;

      if (pattern) {
        const regex = new RegExp(pattern, "gi");
        const ctx = context_lines ?? 3;
        const matchedRanges = new Set<number>();

        lines.forEach((line, i) => {
          regex.lastIndex = 0;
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
        label = `— pattern: "${pattern}" (${totalLines} lines total)`;
        bodyText = resultLines.join("\n");
      } else if (start_line || end_line) {
        const start = Math.max(1, start_line ?? 1) - 1;
        const end = Math.min(totalLines, end_line ?? totalLines);
        const sliced = lines.slice(start, end);
        label = `[L${start + 1}-${end}] (${totalLines} lines total)`;
        bodyText = sliced.map((l, i) => `${(start + i + 1).toString().padStart(4)}│ ${l}`).join("\n");
      } else {
        if (head) lines = lines.slice(0, head);
        else if (tail) lines = lines.slice(-tail);

        if (strip_comments) {
          lines = lines.filter((l) => {
            const t = l.trim();
            return !(t.startsWith("//") || t.startsWith("#") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("*/"));
          });
        }
        if (strip_blank_lines) lines = lines.filter((l) => l.trim().length > 0);
        bodyText = lines.join("\n");
      }

      const guarded = guardTextOutput(bodyText, `smart_read:${path.basename(absPath)}`, max_tokens ?? 4000);
      const savings = formatTokenSavings(fullTokens, guarded.finalTokens);

      sharedFileFingerprints.record({
        absPath,
        sliceKey,
        sha256: fpCheck.sha256,
        tokensEmitted: guarded.finalTokens,
        compactionEpoch,
      });

      sessionTracker.recordToolCall({
        tool: "smart_read",
        tokensEmitted: guarded.finalTokens,
        tokensSaved: Math.max(0, fullTokens - guarded.finalTokens),
        filePath: absPath,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `# ${path.basename(absPath)} ${label}\n# ${savings} [sha256:${fpCheck.sha256}]\n${modNotice}\n${guarded.text}`,
          },
        ],
      };
    },
  );
}
