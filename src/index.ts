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

export const PACKAGE_VERSION = "0.2.0";

/**
 * Create an McpServer instance populated with all built-in Token Saver tools.
 * Shared between standalone mode and the Dynamic Tool Filtering Proxy gateway.
 */
export function createLocalMcpServer(): McpServer {
  const server = new McpServer({
    name: "token-saver",
    version: PACKAGE_VERSION,
  });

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

  return server;
}

export async function startStandaloneServer(): Promise<void> {
  const server = createLocalMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[token-saver] MCP server running on stdio");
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
