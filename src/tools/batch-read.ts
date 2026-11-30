/**
 * batch-read — Read sections from multiple files in one call.
 * Token savings: Eliminates N-1 tool call round-trips.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";

export function registerBatchReadTool(server: McpServer): void {
  server.tool(
    "batch_read",
    "Read specific sections from multiple files in a single call. Each file can optionally specify a line range. Eliminates the overhead of N separate read_file calls.",
    {
      files: z.array(z.object({
        path: z.string().describe("File path"),
        start_line: z.number().optional().describe("Start line (1-indexed)"),
        end_line: z.number().optional().describe("End line (1-indexed, inclusive)"),
      })).describe("Array of files to read with optional line ranges"),
    },
    async ({ files }) => {
      const sections: string[] = [];
      for (const f of files) {
        if (!fs.existsSync(f.path)) { sections.push(`## ❌ ${f.path}\nFile not found.`); continue; }
        try {
          const lines = fs.readFileSync(f.path, "utf-8").split("\n");
          const total = lines.length;
          const start = Math.max(1, f.start_line ?? 1) - 1;
          const end = Math.min(total, f.end_line ?? total);
          const selected = lines.slice(start, end);
          const numbered = selected.map((l, i) => `${(start + i + 1).toString().padStart(4)}│ ${l}`);
          sections.push(`## 📄 ${path.basename(f.path)} [L${start + 1}-${end}] (${total} total)\n\`\`\`\n${numbered.join("\n")}\n\`\`\``);
        } catch (err) { sections.push(`## ❌ ${f.path}\nError: ${err}`); }
      }
      return { content: [{ type: "text" as const, text: `# Batch Read — ${files.length} file(s)\n\n${sections.join("\n\n")}` }] };
    },
  );
}
