#!/usr/bin/env node
/**
 * Token Saver — MCP Server Entry Point
 *
 * An MCP server that provides token-saving tools for AI agents.
 * Works with Antigravity, Claude, Cursor, and any MCP-compatible assistant.
 */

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

const server = new McpServer({
  name: "token-saver",
  version: "0.1.0",
});

// ── Register all token-saving tools ──────────────────────────────────────────
registerProjectMapTool(server);
registerSmartReadTool(server);
registerSymbolLookupTool(server);
registerCompressTool(server);
registerSearchCodeTool(server);
registerSummarizeDirTool(server);
registerBatchReadTool(server);
registerDiffSummaryTool(server);
registerCacheTool(server);

// ── Start the server ─────────────────────────────────────────────────────────
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[token-saver] MCP server running on stdio");
}

main().catch((err) => {
  console.error("[token-saver] Fatal error:", err);
  process.exit(1);
});
