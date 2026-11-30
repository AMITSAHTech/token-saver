/**
 * project-map — Generate a compact project structure map.
 *
 * Instead of the agent exploring directories one-by-one (costing hundreds of
 * tokens per `ls` call), this returns the entire project tree with file sizes
 * and type annotations in a single compact response.
 *
 * Token savings: Replaces 10-50 directory-exploration tool calls.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import ignore from "ignore";
import { estimateTokens } from "../utils/tokens.js";
import { cacheGet, cacheSet } from "../utils/cache.js";

const FILE_ICONS: Record<string, string> = {
  ".ts": "TS", ".tsx": "TSX", ".js": "JS", ".jsx": "JSX",
  ".py": "PY", ".rs": "RS", ".go": "GO", ".java": "JA",
  ".json": "JSON", ".yaml": "YAML", ".yml": "YAML",
  ".md": "MD", ".css": "CSS", ".html": "HTML",
  ".dart": "DART", ".kt": "KT", ".swift": "SW",
};

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

function loadGitignore(dir: string): ReturnType<typeof ignore> {
  const ig = ignore();
  ig.add(["node_modules", ".git", "dist", "build", "__pycache__", ".next", "coverage", ".cache"]);
  const gitignorePath = path.join(dir, ".gitignore");
  if (fs.existsSync(gitignorePath)) {
    ig.add(fs.readFileSync(gitignorePath, "utf-8"));
  }
  return ig;
}

function buildTree(
  dir: string,
  ig: ReturnType<typeof ignore>,
  prefix: string,
  rootDir: string,
  maxDepth: number,
  currentDepth: number,
): string[] {
  if (currentDepth > maxDepth) return [`${prefix}... (truncated at depth ${maxDepth})`];

  const lines: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [`${prefix}(permission denied)`];
  }

  entries.sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return -1;
    if (!a.isDirectory() && b.isDirectory()) return 1;
    return a.name.localeCompare(b.name);
  });

  for (const entry of entries) {
    const rel = path.relative(rootDir, path.join(dir, entry.name));
    if (ig.ignores(rel) || ig.ignores(rel + "/")) continue;

    if (entry.isDirectory()) {
      lines.push(`${prefix}📁 ${entry.name}/`);
      lines.push(
        ...buildTree(
          path.join(dir, entry.name),
          ig,
          prefix + "  ",
          rootDir,
          maxDepth,
          currentDepth + 1,
        ),
      );
    } else {
      const ext = path.extname(entry.name);
      const tag = FILE_ICONS[ext] || "";
      let size = "";
      try {
        const stat = fs.statSync(path.join(dir, entry.name));
        size = humanSize(stat.size);
      } catch { /* skip */ }
      const tagStr = tag ? `[${tag}]` : "";
      lines.push(`${prefix}📄 ${entry.name} ${tagStr} ${size}`);
    }
  }
  return lines;
}

export function registerProjectMapTool(server: McpServer): void {
  server.tool(
    "project_map",
    "Generate a compact, token-efficient project structure map. Use this FIRST when exploring a new codebase instead of multiple ls/find commands. Returns the full directory tree with file types and sizes in a single call, saving 10-50 tool calls worth of tokens.",
    {
      directory: z.string().optional().describe("Root directory to map (defaults to cwd)"),
      max_depth: z.number().optional().default(6).describe("Max directory depth (default: 6)"),
      include_sizes: z.boolean().optional().default(true).describe("Include file sizes"),
    },
    async ({ directory, max_depth }) => {
      const dir = directory || process.cwd();
      const cacheKey = `project_map:${dir}:${max_depth}`;

      const cached = cacheGet(cacheKey);
      if (cached) {
        return {
          content: [
            {
              type: "text" as const,
              text: `[CACHED — saved ~${cached.tokens_saved_estimate} tokens]\n${cached.data}`,
            },
          ],
        };
      }

      const ig = loadGitignore(dir);
      const lines = buildTree(dir, ig, "", dir, max_depth ?? 6, 0);
      const result = `# Project Map: ${path.basename(dir)}\n\n${lines.join("\n")}`;

      const tokensSaved = estimateTokens(result) * 3;
      cacheSet(cacheKey, result, tokensSaved);

      return {
        content: [{ type: "text" as const, text: result }],
      };
    },
  );
}
