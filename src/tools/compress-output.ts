/**
 * compress-output — Compress verbose text into a token-efficient summary.
 * Powered by the unified command-aware compressor in `src/shell/compressor.ts`.
 * Token savings: 70-95% reduction on verbose logs, tests, builds, and traces.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { compressShellOutput } from "../shell/compressor.js";
import { pruneJsonText } from "../utils/json-pruner.js";
import { formatTokenSavings } from "../utils/tokens.js";

export function registerCompressTool(server: McpServer): void {
  server.tool(
    "compress_output",
    "Compress verbose text (logs, test suites, build diagnostics, package install logs, stack traces, git diffs) into a token-efficient summary. Saves 70-95% tokens on verbose content.",
    {
      text: z.string().describe("The verbose text to compress"),
      mode: z
        .enum([
          "auto",
          "dedup",
          "errors_only",
          "stack_trace",
          "json",
          "head_tail",
          "test_runner",
          "build_lint",
          "package_install",
          "git",
        ])
        .optional()
        .default("auto")
        .describe("Compression mode (default: auto)"),
      command_hint: z.string().optional().describe("Optional command name for smarter auto-detection (e.g. 'npm test', 'tsc')"),
      keep_fields: z.array(z.string()).optional().describe("For JSON payloads: fields/globs to always keep"),
      drop_fields: z.array(z.string()).optional().describe("For JSON payloads: extra fields/globs to prune"),
      max_lines: z.number().optional().default(50).describe("Maximum lines in output (for head_tail mode)"),
      max_tokens: z.number().optional().default(3000).describe("Maximum output token cap (default: 3000)"),
    },
    async ({ text, mode, command_hint, keep_fields, drop_fields, max_lines, max_tokens }) => {
      if (mode === "json" || (mode === "auto" && (keep_fields?.length || drop_fields?.length))) {
        const jsonRes = pruneJsonText(text, {
          keepFields: keep_fields,
          dropFields: drop_fields,
        });
        if (jsonRes.isJson) {
          const savings = formatTokenSavings(jsonRes.originalTokens, jsonRes.prunedTokens);
          return {
            content: [
              {
                type: "text" as const,
                text: `# Compressed Output [json: removed ${jsonRes.removedFieldCount} fields]\n# ${savings}\n\n${jsonRes.prunedText}`,
              },
            ],
          };
        }
      }
      const res = compressShellOutput(text, {
        command: command_hint,
        domain: mode ?? "auto",
        maxLines: max_lines ?? 50,
        maxTokens: max_tokens ?? 3000,
      });
      const savings = formatTokenSavings(res.originalTokens, res.compressedTokens);
      const rawNote = res.rawLogPath ? `\n# Raw log saved: ${res.rawLogPath}` : "";
      return {
        content: [
          {
            type: "text" as const,
            text: `# Compressed Output [${res.domain}]\n# ${savings}${rawNote}\n\n${res.compressed}`,
          },
        ],
      };
    },
  );
}
