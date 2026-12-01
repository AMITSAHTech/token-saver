/**
 * cache — Persistent key-value cache for agent sessions.
 * Token savings: Eliminates redundant computations across turns.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { cacheGet, cacheSet, cacheStats, cacheClear } from "../utils/cache.js";
import { sharedFileFingerprints } from "../utils/file-fingerprint.js";
import { estimateTokens } from "../utils/tokens.js";

export function registerCacheTool(server: McpServer): void {
  server.tool(
    "token_cache",
    "Store and retrieve computed results to avoid redundant work across conversation turns. Check cache before re-computing expensive operations.",
    {
      action: z.enum(["get", "set", "stats", "clear"]).describe("Cache operation"),
      key: z.string().optional().describe("Cache key (required for get/set)"),
      value: z.string().optional().describe("Value to store (required for set)"),
    },
    async ({ action, key, value }) => {
      switch (action) {
        case "get": {
          if (!key) return { content: [{ type: "text" as const, text: "Error: 'key' is required for get" }] };
          const entry = cacheGet(key);
          if (!entry) return { content: [{ type: "text" as const, text: `Cache MISS for key "${key}"` }] };
          return { content: [{ type: "text" as const, text: `Cache HIT for "${key}" (saved ~${entry.tokens_saved_estimate} tokens)\n\n${entry.data}` }] };
        }
        case "set": {
          if (!key || !value) return { content: [{ type: "text" as const, text: "Error: 'key' and 'value' required for set" }] };
          const tokens = estimateTokens(value);
          cacheSet(key, value, tokens);
          return { content: [{ type: "text" as const, text: `Cached "${key}" (${tokens} tokens). Will save tokens on subsequent retrievals.` }] };
        }
        case "stats": {
          const stats = cacheStats();
          const fpStats = sharedFileFingerprints.getStats();
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  `# Token Cache & Fingerprint Stats`,
                  `- **Operation cache:** ${stats.size} entries (~${stats.totalTokensSaved} tokens saved)`,
                  `- **File fingerprints:** ${fpStats.trackedSlices} tracked slices | ${fpStats.skippedReads} redundant re-reads skipped (~${fpStats.tokensSaved} tokens saved)`,
                ].join("\n"),
              },
            ],
          };
        }
        case "clear": {
          cacheClear();
          sharedFileFingerprints.clear();
          return { content: [{ type: "text" as const, text: "Operation cache and file fingerprints cleared." }] };
        }
      }
    },
  );
}
