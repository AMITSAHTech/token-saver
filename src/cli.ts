#!/usr/bin/env node
/**
 * Token Saver CLI — standalone launcher
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log(`
token-saver — AI Agent Token Optimization MCP Server

Usage:
  token-saver              Start MCP server on stdio
  token-saver --version    Show version
  token-saver --help       Show this help

The server exposes tools over MCP stdio transport.
Configure it in your AI assistant's MCP config:

  {
    "mcpServers": {
      "token-saver": {
        "command": "npx",
        "args": ["-y", "token-saver"]
      }
    }
  }
`);
  process.exit(0);
}

if (args.includes("--version") || args.includes("-v")) {
  console.log("0.1.0");
  process.exit(0);
}

// Default: run the MCP server
import("./index.js");
