/**
 * symbol-lookup — Find function/class/type definitions without reading entire files.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { glob } from "glob";
import ignore from "ignore";

interface SymbolMatch {
  file: string;
  line: number;
  kind: string;
  name: string;
  snippet: string;
}

const SYMBOL_PATTERNS: Record<string, RegExp[]> = {
  function: [
    /(?:export\s+)?(?:async\s+)?function\s+(\w+)/g,
    /(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?\(/g,
    /(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?\([^)]*\)\s*=>/g,
    /def\s+(\w+)\s*\(/g,
    /fn\s+(\w+)\s*[<(]/g,
    /func\s+(\w+)\s*\(/g,
  ],
  class: [
    /(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/g,
    /class\s+(\w+)\s*[:(]/g,
  ],
  type: [
    /(?:export\s+)?(?:type|interface)\s+(\w+)/g,
  ],
  variable: [
    /(?:export\s+)?(?:const|let|var)\s+(\w+)\s*[:=]/g,
  ],
};

function findSymbols(content: string, filePath: string, symbolName: string, kinds?: string[]): SymbolMatch[] {
  const lines = content.split("\n");
  const matches: SymbolMatch[] = [];
  const targetKinds = kinds ?? Object.keys(SYMBOL_PATTERNS);

  for (const kind of targetKinds) {
    const patterns = SYMBOL_PATTERNS[kind];
    if (!patterns) continue;
    for (const pattern of patterns) {
      const regex = new RegExp(pattern.source, pattern.flags);
      for (let i = 0; i < lines.length; i++) {
        let match;
        while ((match = regex.exec(lines[i])) !== null) {
          const name = match[1];
          if (name && (name === symbolName || name.includes(symbolName))) {
            const snippetEnd = Math.min(lines.length, i + 15);
            matches.push({ file: filePath, line: i + 1, kind, name, snippet: lines.slice(i, snippetEnd).join("\n") });
          }
        }
      }
    }
  }
  return matches;
}

export function registerSymbolLookupTool(server: McpServer): void {
  server.tool(
    "symbol_lookup",
    "Find where a function, class, type, or variable is defined in the codebase. Returns the definition with minimal context — far more token-efficient than grep + read_file.",
    {
      symbol: z.string().describe("Symbol name to find"),
      directory: z.string().optional().describe("Directory to search (defaults to cwd)"),
      kinds: z.array(z.enum(["function", "class", "type", "variable"])).optional().describe("Filter by symbol kind"),
      file_pattern: z.string().optional().default("**/*.{ts,tsx,js,jsx,py,rs,go}").describe("Glob pattern for files to search"),
    },
    async ({ symbol, directory, kinds, file_pattern }) => {
      const dir = directory || process.cwd();
      const ig = ignore();
      ig.add(["node_modules", ".git", "dist", "build", "__pycache__", ".next"]);
      const gitignorePath = path.join(dir, ".gitignore");
      if (fs.existsSync(gitignorePath)) ig.add(fs.readFileSync(gitignorePath, "utf-8"));

      const files = await glob(file_pattern ?? "**/*.{ts,tsx,js,jsx,py,rs,go}", {
        cwd: dir, absolute: true, ignore: ["**/node_modules/**", "**/dist/**", "**/.git/**"],
      });

      const allMatches: SymbolMatch[] = [];
      for (const file of files) {
        const rel = path.relative(dir, file);
        if (ig.ignores(rel)) continue;
        try {
          allMatches.push(...findSymbols(fs.readFileSync(file, "utf-8"), rel, symbol, kinds));
        } catch { /* skip */ }
      }

      if (allMatches.length === 0) {
        return { content: [{ type: "text" as const, text: `No definitions found for symbol "${symbol}"` }] };
      }

      const sections = allMatches.map((m) => `## ${m.kind}: ${m.name}\n📄 ${m.file}:${m.line}\n\n\`\`\`\n${m.snippet}\n\`\`\``);
      return {
        content: [{ type: "text" as const, text: `# Symbol Lookup: "${symbol}" — ${allMatches.length} result(s)\n\n${sections.join("\n\n---\n\n")}` }],
      };
    },
  );
}
