/**
 * symbol-lookup — AST-powered symbol finder & exact span extractor (ISSUE-02).
 *
 * Uses the incremental `CodebaseSymbolIndex` (TypeScript Compiler AST for TS/JS
 * + structural parsers for Python/Go/Rust/Java/Kotlin/Dart) to return exact
 * symbol bodies [startLine-endLine] or ultra-compact signatures.
 */

import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getSymbolIndex } from "../ast/symbol-index.js";
import type { SymbolKind } from "../ast/parser.js";
import { guardTextOutput } from "../utils/output-guard.js";
import { sessionTracker } from "../context/tracker.js";
import { estimateTokens } from "../utils/tokens.js";

export function registerSymbolLookupTool(server: McpServer): void {
  server.tool(
    "symbol_lookup",
    "Find where a function, method, class, interface, type, enum, or variable is defined using the cached AST symbol index. Returns the exact definition span [startLine-endLine] or signatures only — far more accurate and token-efficient than grep + read_file.",
    {
      symbol: z.string().describe("Symbol name or qualified `Class.method` name to find"),
      directory: z.string().optional().describe("Directory to search (defaults to cwd)"),
      kinds: z
        .array(z.enum(["function", "method", "class", "interface", "type", "enum", "variable"]))
        .optional()
        .describe("Filter by symbol kind"),
      exported_only: z.boolean().optional().default(false).describe("Only return exported/public symbols"),
      exact: z.boolean().optional().default(false).describe("Require exact symbol name match"),
      signature_only: z.boolean().optional().default(false).describe("Return signatures + line ranges only without bodies (ultra-low tokens)"),
      max_results: z.number().optional().default(10).describe("Maximum results to return (default: 10)"),
      file_pattern: z.string().optional().describe("Optional glob pattern override"),
    },
    async ({
      symbol,
      directory,
      kinds,
      exported_only,
      exact,
      signature_only,
      max_results,
      file_pattern,
    }) => {
      const dir = path.resolve(directory || process.cwd());
      const index = getSymbolIndex(dir);

      const { results, stats } = await index.lookup(symbol, {
        kinds: kinds as SymbolKind[] | undefined,
        exportedOnly: exported_only ?? false,
        exact: exact ?? false,
        maxResults: max_results ?? 10,
        filePattern: file_pattern,
      });

      if (results.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No definitions found for "${symbol}" (indexed ${stats.totalSymbols} symbols across ${stats.totalFiles} files; ${stats.cacheHits} cached).`,
            },
          ],
        };
      }

      const sections = results.map(({ file, symbol: sym }) => {
        const expTag = sym.exported ? " [exported]" : "";
        const docLine = sym.docSummary ? `\n> ${sym.docSummary}` : "";
        const header = `## ${sym.kind}: ${sym.qualifiedName}${expTag}\n📄 ${file}:${sym.startLine}-${sym.endLine}${docLine}`;

        if (signature_only) {
          return `${header}\n\`${sym.signature}\``;
        }

        try {
          const abs = path.join(dir, file);
          const allLines = fs.readFileSync(abs, "utf-8").split(/\r?\n/);
          const maxBodyLines = 80;
          const endLineCapped = Math.min(sym.endLine, sym.startLine + maxBodyLines - 1);
          const snippet = allLines
            .slice(sym.startLine - 1, endLineCapped)
            .map((l, idx) => `${(sym.startLine + idx).toString().padStart(4)}│ ${l}`)
            .join("\n");
          const truncNote =
            sym.endLine > endLineCapped
              ? `\n... (${sym.endLine - endLineCapped} more lines; use smart_read for L${endLineCapped + 1}-${sym.endLine})`
              : "";
          return `${header}\n\`\`\`\n${snippet}${truncNote}\n\`\`\``;
        } catch {
          return `${header}\n\`${sym.signature}\``;
        }
      });

      const body = `# AST Symbol Lookup: "${symbol}" — ${results.length} match(es) (${stats.cacheHits}/${stats.totalFiles} files cached)\n\n${sections.join("\n\n---\n\n")}`;
      const guarded = guardTextOutput(body, `symbol_lookup:${symbol}`, 4000);

      sessionTracker.recordToolCall({
        tool: "symbol_lookup",
        tokensEmitted: guarded.finalTokens,
        tokensSaved: Math.max(0, stats.totalFiles * 300 - guarded.finalTokens),
      });

      return { content: [{ type: "text" as const, text: guarded.text }] };
    },
  );

  server.tool(
    "file_outline",
    "Get the AST structural outline of a file (imports summary + all classes, methods, functions, types with exact line numbers and signatures) in ~150 tokens instead of reading hundreds of lines. Use before smart_read on unfamiliar files.",
    {
      path: z.string().describe("File path to outline"),
      directory: z.string().optional().describe("Project root directory (defaults to cwd)"),
      exported_only: z.boolean().optional().default(false).describe("Only list exported/public symbols"),
    },
    async ({ path: filePath, directory, exported_only }) => {
      const rootDir = path.resolve(directory || process.cwd());
      const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(rootDir, filePath);

      if (!fs.existsSync(absPath)) {
        return { content: [{ type: "text" as const, text: `Error: File not found: ${filePath}` }] };
      }

      const fullTokens = estimateTokens(fs.readFileSync(absPath, "utf-8"));
      const index = getSymbolIndex(rootDir);
      const entry = index.getFileOutline(absPath);

      const symbols = exported_only ? entry.symbols.filter((s) => s.exported) : entry.symbols;
      const symLines = symbols.map((s) => {
        const exp = s.exported ? "export " : "";
        const doc = s.docSummary ? ` // ${s.docSummary}` : "";
        return `  [L${s.startLine}-${s.endLine}] ${s.kind} ${exp}${s.qualifiedName}: \`${s.signature}\`${doc}`;
      });

      const importSummary =
        entry.imports.length > 0
          ? `Imports (${entry.imports.length}): ${entry.imports
              .slice(0, 12)
              .map((i) => i.source)
              .join(", ")}${entry.imports.length > 12 ? `, +${entry.imports.length - 12} more` : ""}`
          : "Imports: none";

      const out = [
        `# File Outline: ${entry.file} (${entry.language}, ${entry.lineCount} lines, ~${fullTokens} raw tokens)`,
        importSummary,
        "",
        `## Symbols (${symbols.length})`,
        ...(symLines.length > 0 ? symLines : ["  (no structural symbols detected)"]),
      ].join("\n");

      const outTokens = estimateTokens(out);
      const saved = Math.max(0, fullTokens - outTokens);
      const pct = fullTokens > 0 ? ((saved / fullTokens) * 100).toFixed(1) : "0.0";

      sessionTracker.recordToolCall({
        tool: "file_outline",
        tokensEmitted: outTokens,
        tokensSaved: saved,
        filePath: absPath,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `${out}\n\n# ${saved} tokens saved vs full read (${pct}% reduction). Use smart_read(start_line, end_line) to inspect any symbol body.`,
          },
        ],
      };
    },
  );
}
