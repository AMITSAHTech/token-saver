/**
 * compress-output — Compress verbose text into a token-efficient summary.
 * Token savings: 70-95% reduction on verbose logs and outputs.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { estimateTokens, formatTokenSavings } from "../utils/tokens.js";

function deduplicateLines(text: string): string {
  const lines = text.split("\n");
  const seen = new Set<string>();
  const result: string[] = [];
  let dupCount = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (seen.has(trimmed)) { dupCount++; continue; }
    seen.add(trimmed);
    result.push(line);
  }
  if (dupCount > 0) result.push(`\n(${dupCount} duplicate lines removed)`);
  return result.join("\n");
}

function extractErrors(text: string): string[] {
  const patterns = [/error[:\s].*/gi, /ERR!.*/g, /failed.*/gi, /exception.*/gi, /traceback.*/gi, /panic:.*/gi, /fatal:.*/gi];
  const errors: string[] = [];
  for (const p of patterns) { const m = text.match(p); if (m) errors.push(...m); }
  return [...new Set(errors)];
}

function compressStackTrace(text: string): string {
  const lines = text.split("\n");
  const result: string[] = [];
  let inStack = false, stackFrames = 0;
  for (const line of lines) {
    if (/^\s+at\s/.test(line) || /^\s+File\s+"/.test(line)) {
      if (!inStack) { inStack = true; stackFrames = 0; }
      stackFrames++;
      if (stackFrames <= 3) result.push(line);
      else if (stackFrames === 4) result.push("    ... (collapsed middle frames)");
    } else {
      inStack = false; stackFrames = 0; result.push(line);
    }
  }
  return result.join("\n");
}

export function registerCompressTool(server: McpServer): void {
  server.tool(
    "compress_output",
    "Compress verbose text (logs, command output, error traces, API responses) into a token-efficient summary. Removes duplicates, collapses stack traces, extracts key errors. Saves 70-95% tokens on verbose content.",
    {
      text: z.string().describe("The verbose text to compress"),
      mode: z.enum(["auto", "dedup", "errors_only", "stack_trace", "head_tail"]).optional().default("auto").describe("Compression mode"),
      max_lines: z.number().optional().default(50).describe("Maximum lines in output (for head_tail mode)"),
    },
    async ({ text, mode, max_lines }) => {
      const originalTokens = estimateTokens(text);
      let result: string;
      const m = mode ?? "auto";
      const ml = max_lines ?? 50;

      if (m === "auto") {
        const hasStack = /^\s+at\s/m.test(text) || /Traceback/i.test(text);
        const lines = text.split("\n");
        const uniqueRatio = new Set(lines.map((l) => l.trim())).size / lines.length;
        if (hasStack) result = compressStackTrace(text);
        else if (uniqueRatio < 0.5) result = deduplicateLines(text);
        else if (/error|ERR!|failed|exception|panic|fatal/i.test(text)) {
          const errors = extractErrors(text);
          result = `# Extracted Errors (${errors.length} found)\n\n${errors.join("\n")}`;
        } else {
          const half = Math.floor(ml / 2);
          result = lines.length > ml
            ? [...lines.slice(0, half), `\n... (${lines.length - ml} lines omitted) ...\n`, ...lines.slice(-half)].join("\n")
            : text;
        }
      } else if (m === "dedup") result = deduplicateLines(text);
      else if (m === "errors_only") {
        const errors = extractErrors(text);
        result = errors.length > 0 ? `# Extracted Errors (${errors.length})\n\n${errors.join("\n")}` : "No errors found.";
      } else if (m === "stack_trace") result = compressStackTrace(text);
      else {
        const lines = text.split("\n");
        const half = Math.floor(ml / 2);
        result = lines.length > ml
          ? [...lines.slice(0, half), `\n... (${lines.length - ml} lines omitted) ...\n`, ...lines.slice(-half)].join("\n")
          : text;
      }

      const savings = formatTokenSavings(originalTokens, estimateTokens(result));
      return { content: [{ type: "text" as const, text: `# Compressed Output [${m}]\n# ${savings}\n\n${result}` }] };
    },
  );
}
