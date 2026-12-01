/**
 * batch-read — Read sections from multiple files in one call,
 * with SHA-256 fingerprinting to skip unchanged re-reads (ISSUE-41).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { sharedFileFingerprints } from "../utils/file-fingerprint.js";
import { sessionTracker } from "../context/tracker.js";
import { guardTextOutput } from "../utils/output-guard.js";
import { estimateTokens } from "../utils/tokens.js";

export function registerBatchReadTool(server: McpServer): void {
  server.tool(
    "batch_read",
    "Read specific sections from multiple files in a single call. Skips files/ranges whose SHA-256 fingerprint is unchanged since earlier reads unless force=true. Eliminates N-1 round-trips.",
    {
      files: z.array(z.object({
        path: z.string().describe("File path"),
        start_line: z.number().optional().describe("Start line (1-indexed)"),
        end_line: z.number().optional().describe("End line (1-indexed, inclusive)"),
      })).describe("Array of files to read with optional line ranges"),
      force: z.boolean().optional().default(false).describe("Force re-read even if file SHA-256 is unchanged"),
      max_tokens: z.number().optional().default(6000).describe("Cap combined output tokens (default: 6000)"),
    },
    async ({ files, force, max_tokens }) => {
      const sections: string[] = [];
      const compactionEpoch = sessionTracker.getSnapshot().compactionCount;
      let totalSaved = 0;

      for (const f of files) {
        if (!fs.existsSync(f.path)) {
          sections.push(`## ❌ ${f.path}\nFile not found.`);
          continue;
        }
        try {
          const absPath = path.resolve(f.path);
          const rawContent = fs.readFileSync(absPath, "utf-8");
          const sliceKey =
            f.start_line || f.end_line
              ? `range:${f.start_line ?? 1}-${f.end_line ?? "end"}`
              : "full:sc=false:sb=false";

          const fp = sharedFileFingerprints.check(absPath, sliceKey, rawContent, {
            force: force ?? false,
            compactionEpoch,
          });

          if (fp.status === "unchanged_hit") {
            totalSaved += fp.tokensSaved;
            sections.push(`## ⏭️ ${path.basename(absPath)} (${sliceKey})\n${fp.stubMessage}`);
            continue;
          }

          const lines = rawContent.split("\n");
          const total = lines.length;
          const start = Math.max(1, f.start_line ?? 1) - 1;
          const end = Math.min(total, f.end_line ?? total);
          const selected = lines.slice(start, end);
          const numbered = selected.map((l, i) => `${(start + i + 1).toString().padStart(4)}│ ${l}`);
          const blockText = numbered.join("\n");
          const blockTokens = estimateTokens(blockText);

          sharedFileFingerprints.record({
            absPath,
            sliceKey,
            sha256: fp.sha256,
            tokensEmitted: blockTokens,
            compactionEpoch,
          });

          const modTag = fp.status === "modified_since_read" ? " [MODIFIED]" : "";
          sections.push(
            `## 📄 ${path.basename(absPath)} [L${start + 1}-${end}] (${total} total) [sha256:${fp.sha256}]${modTag}\n\`\`\`\n${blockText}\n\`\`\``,
          );
        } catch (err) {
          sections.push(`## ❌ ${f.path}\nError: ${err}`);
        }
      }

      const combined = `# Batch Read — ${files.length} file(s)\n\n${sections.join("\n\n")}`;
      const guarded = guardTextOutput(combined, "batch_read", max_tokens ?? 6000);
      sessionTracker.recordToolCall({
        tool: "batch_read",
        tokensEmitted: guarded.finalTokens,
        tokensSaved: totalSaved + guarded.savedTokens,
      });

      return { content: [{ type: "text" as const, text: guarded.text }] };
    },
  );
}
