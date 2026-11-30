/**
 * summarize-dir — Compact directory intelligence summary.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { glob } from "glob";

export function registerSummarizeDirTool(server: McpServer): void {
  server.tool(
    "summarize_dir",
    "Get a compact intelligence summary of a directory: file counts by type, total size, key config files, frameworks/languages detected. Use before diving into a new directory.",
    {
      directory: z.string().optional().describe("Directory to summarize (defaults to cwd)"),
    },
    async ({ directory }) => {
      const dir = directory || process.cwd();
      const files = await glob("**/*", {
        cwd: dir, absolute: true, nodir: true,
        ignore: ["**/node_modules/**", "**/dist/**", "**/.git/**", "**/__pycache__/**"],
      });

      const extCounts: Record<string, number> = {};
      const extSizes: Record<string, number> = {};
      let totalSize = 0;
      const keyFiles: string[] = [];
      const keyNames = new Set([
        "package.json", "tsconfig.json", "pyproject.toml", "Cargo.toml", "go.mod",
        "pubspec.yaml", "build.gradle", "pom.xml", "Dockerfile", "docker-compose.yml",
        "render.yaml", "README.md", "LICENSE", ".env.example", "Makefile", "vercel.json",
      ]);

      for (const file of files) {
        const bn = path.basename(file);
        const ext = path.extname(file) || "(no ext)";
        let size = 0;
        try { size = fs.statSync(file).size; } catch { /* skip */ }
        extCounts[ext] = (extCounts[ext] || 0) + 1;
        extSizes[ext] = (extSizes[ext] || 0) + size;
        totalSize += size;
        if (keyNames.has(bn)) keyFiles.push(path.relative(dir, file));
      }

      const sorted = Object.entries(extCounts).sort((a, b) => b[1] - a[1]);
      const stack: string[] = [];
      if (extCounts[".ts"] || extCounts[".tsx"]) stack.push("TypeScript");
      if (extCounts[".js"] || extCounts[".jsx"]) stack.push("JavaScript");
      if (extCounts[".py"]) stack.push("Python");
      if (extCounts[".rs"]) stack.push("Rust");
      if (extCounts[".go"]) stack.push("Go");
      if (extCounts[".dart"]) stack.push("Dart/Flutter");

      const summary = [
        `# Directory Summary: ${path.basename(dir)}`, "",
        `**Total files:** ${files.length} | **Total size:** ${(totalSize / 1024).toFixed(1)} KB`,
        `**Detected stack:** ${stack.join(", ") || "Unknown"}`, "",
        "## Files by Type",
        ...sorted.slice(0, 15).map(([ext, count]) => `  ${ext}: ${count} files (${(extSizes[ext] / 1024).toFixed(1)} KB)`),
        "", "## Key Files Detected",
        ...(keyFiles.length > 0 ? keyFiles.map((f) => `  📄 ${f}`) : ["  (none)"]),
      ];

      return { content: [{ type: "text" as const, text: summary.join("\n") }] };
    },
  );
}
