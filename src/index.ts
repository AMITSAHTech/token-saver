#!/usr/bin/env node
/**
 * Token Saver — MCP Server Entry Point
 *
 * An MCP server that provides token-saving tools for AI agents.
 * Works with Antigravity, Claude, Cursor, and any MCP-compatible assistant.
 */

import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { registerProjectMapTool } from "./tools/project-map.js";
import { registerSmartReadTool } from "./tools/smart-read.js";
import { registerSymbolLookupTool } from "./tools/symbol-lookup.js";
import { registerCompressTool } from "./tools/compress-output.js";
import { registerSearchCodeTool } from "./tools/search-code.js";
import { registerSummarizeDirTool } from "./tools/summarize-dir.js";
import { registerBatchReadTool } from "./tools/batch-read.js";
import { registerDiffSummaryTool } from "./tools/diff-summary.js";
import { registerCacheTool } from "./tools/cache.js";
import { registerContextCompactTool } from "./tools/context-compact.js";
import { registerLoopGuardTool } from "./tools/loop-guard.js";
import { registerSmartExecTool } from "./tools/smart-exec.js";
import { registerPromptCacheTool } from "./tools/prompt-cache.js";
import { registerProjectContextTool } from "./tools/project-context.js";
import { registerDepGraphTool } from "./tools/dep-graph.js";
import { registerScratchpadTool } from "./tools/scratchpad.js";
import { registerSmartTestTool } from "./tools/smart-test.js";
import { registerSubagentScopeTool } from "./tools/subagent-scope.js";
import {
  filterToolsByScope,
  parseScopeFromArgsOrEnv,
  type ScopableTool,
  type SubagentToolScope,
} from "./subagent/tool-scope.js";

export const PACKAGE_VERSION = "0.2.0";

function registerAllBuiltinTools(
  server: McpServer,
  getCatalog: () => ScopableTool[],
): void {
  registerProjectMapTool(server);
  registerSmartReadTool(server);
  registerSymbolLookupTool(server);
  registerCompressTool(server);
  registerSearchCodeTool(server);
  registerSummarizeDirTool(server);
  registerBatchReadTool(server);
  registerDiffSummaryTool(server);
  registerCacheTool(server);
  registerContextCompactTool(server);
  registerLoopGuardTool(server);
  registerSmartExecTool(server);
  registerPromptCacheTool(server);
  registerProjectContextTool(server);
  registerDepGraphTool(server);
  registerScratchpadTool(server);
  registerSmartTestTool(server);
  registerSubagentScopeTool(server, getCatalog);
}

/**
 * Create an McpServer instance populated with built-in Token Saver tools.
 * When `options.scope` is supplied, only tools matching the subagent scope are
 * registered and exposed (eliminating unused schema injection per subagent).
 */
export function createLocalMcpServer(
  options: { scope?: SubagentToolScope } = {},
): McpServer {
  const server = new McpServer({
    name: "token-saver",
    version: PACKAGE_VERSION,
  });

  const catalog: ScopableTool[] = [];
  const origTool = server.tool.bind(server) as (...a: unknown[]) => unknown;
  const captured: Array<{ name: string; description: string; args: unknown[] }> = [];

  (server as unknown as { tool: (...a: unknown[]) => unknown }).tool = (...a: unknown[]) => {
    const name = String(a[0] ?? "");
    const description = typeof a[1] === "string" ? a[1] : "";
    catalog.push({ name, description });
    if (options.scope) {
      captured.push({ name, description, args: a });
      return undefined;
    }
    return origTool(...a);
  };

  registerAllBuiltinTools(server, () => catalog);
  (server as unknown as { tool: (...a: unknown[]) => unknown }).tool = origTool;

  if (options.scope) {
    const scoped = filterToolsByScope(catalog, options.scope);
    const allowedSet = new Set(scoped.allowed.map((t) => t.name));
    for (const c of captured) {
      if (allowedSet.has(c.name)) {
        origTool(...c.args);
      }
    }
  }

  return server;
}

export async function startStandaloneServer(
  options: { scope?: SubagentToolScope } = {},
): Promise<void> {
  const effectiveScope = options.scope ?? parseScopeFromArgsOrEnv();
  const server = createLocalMcpServer({ scope: effectiveScope });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    effectiveScope
      ? `[token-saver] MCP server running on stdio (subagent scope: ${effectiveScope.role ?? effectiveScope.task ?? "custom"})`
      : "[token-saver] MCP server running on stdio",
  );
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  startStandaloneServer().catch((err) => {
    console.error("[token-saver] Fatal error:", err);
    process.exit(1);
  });
}
