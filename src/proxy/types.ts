/**
 * Type definitions and Zod schemas for the Token Saver Dynamic Tool Filtering Proxy (ISSUE-07).
 */

import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { SubagentToolScopeSchema } from "../subagent/tool-scope.js";

export const UpstreamServerConfigSchema = z.object({
  /** Transport type. Inferred from `command` or `url` if omitted. */
  type: z.enum(["stdio", "http"]).optional(),
  /** Executable command for stdio transport */
  command: z.string().optional(),
  /** Arguments for stdio transport */
  args: z.array(z.string()).optional(),
  /** Environment variables for stdio transport */
  env: z.record(z.string()).optional(),
  /** Working directory for stdio transport */
  cwd: z.string().optional(),
  /** Streamable HTTP URL for remote MCP servers */
  url: z.string().optional(),
  /** Optional legacy serverUrl key accepted by some MCP configs */
  serverUrl: z.string().optional(),
  /** Optional HTTP headers for remote MCP servers */
  headers: z.record(z.string()).optional(),
  /** Whether this upstream is enabled (default: true) */
  enabled: z.boolean().optional().default(true),
  /** Connection timeout in ms (default: 10000) */
  timeoutMs: z.number().int().positive().optional().default(10000),
  /** Defer spawning/connecting until one of this server's tools is invoked (uses disk catalog cache if available) */
  lazy: z.boolean().optional().default(false),
  /** Optional category/tag override for tools from this server */
  category: z.string().optional(),
  /** Tools from this server that should always remain directly exposed in tools/list */
  pinnedTools: z.array(z.string()).optional(),
  /** Tools from this server to exclude completely from indexing and execution */
  disabledTools: z.array(z.string()).optional(),
});

export type UpstreamServerConfig = z.infer<typeof UpstreamServerConfigSchema>;

export const ProxyModeSchema = z.enum(["gateway", "hybrid", "dynamic"]);
export type ProxyMode = z.infer<typeof ProxyModeSchema>;

export const ProxyConfigSchema = z.object({
  /**
   * Gateway exposure mode:
   * - `hybrid` (default): Exposes 5 gateway tools + Token Saver built-in tools + pinnedTools. Hides all other upstream tools behind discovery. 100% prompt-cache safe.
   * - `gateway`: Exposes ONLY the 5 gateway tools + pinnedTools (even Token Saver built-ins go through discovery). Maximum schema reduction & 100% prompt-cache safe.
   * - `dynamic`: Starts like `hybrid` but promotes discovered/used tools directly into `tools/list` via `notifications/tools/list_changed`.
   */
  mode: ProxyModeSchema.optional().default("hybrid"),
  /** Map of upstream server name -> configuration */
  upstreamServers: z.record(UpstreamServerConfigSchema).optional().default({}),
  /** Global list of pinned tool names (supports `server__tool` or short `tool` name) */
  pinnedTools: z.array(z.string()).optional().default([]),
  /** Whether to pin Token Saver's 9 built-in tools in hybrid/dynamic modes (default: true) */
  pinBuiltins: z.boolean().optional().default(true),
  /** Maximum tokens allowed in a single upstream tool response before auto-truncating & caching raw payload (0 = unlimited, default: 4000) */
  maxOutputTokens: z.number().int().min(0).optional().default(4000),
  /** Strip prompt-injection directives from upstream tool descriptions (default: true) */
  schemaSanitization: z.boolean().optional().default(true),
  /** Minify hydrated JSON schemas & generate compact TypeScript-like signatures (default: true) */
  schemaMinification: z.boolean().optional().default(true),
  /** Path to persistent disk catalog cache for lazy servers (optional) */
  catalogCachePath: z.string().optional(),
  /** Path to persistent tool usage ledger (defaults to ~/.token-saver/tool-usage.json) */
  usageTrackingPath: z.string().optional(),
  /** Auto-hide pinned tools with 0 calls once total tracked sessions >= N (0 = disabled, default: 0) */
  autoHideUnusedAfterSessions: z.number().int().min(0).optional().default(0),
  /** Optional subagent tool scope filter (role, task, allow/deny globs, readOnly, maxTools) */
  scope: SubagentToolScopeSchema.optional(),
});

export type ProxyConfig = z.infer<typeof ProxyConfigSchema>;

export type UpstreamStatus = "connected" | "lazy_cached" | "connecting" | "offline" | "disabled";

export interface UpstreamState {
  name: string;
  config: UpstreamServerConfig;
  status: UpstreamStatus;
  toolCount: number;
  lastError?: string;
  connectedAt?: number;
}

export interface IndexedTool {
  /** Collision-safe name: `serverName__originalName` (or `originalName` for local built-ins) */
  qualifiedName: string;
  /** Source server name (`"token-saver"` for built-ins) */
  serverName: string;
  /** Original tool name on the source server */
  originalName: string;
  /** Whether this is a local built-in tool */
  isBuiltin: boolean;
  /** Raw upstream description */
  rawDescription: string;
  /** Sanitized, bounded description safe for LLM consumption */
  description: string;
  /** Security/sanitization warnings raised on this tool's metadata */
  securityWarnings: string[];
  /** Raw MCP tool JSON schema */
  inputSchema: Tool["inputSchema"];
  /** Compact 1-line TypeScript-like signature (e.g. `foo(bar: string!, baz?: number)`) */
  compactSignature: string;
  /** Minified JSON schema with redundant boilerplate stripped and keys sorted */
  minifiedSchema: Record<string, unknown>;
  /** Estimated tokens of the raw MCP Tool definition */
  rawSchemaTokens: number;
  /** Estimated tokens of the compact signature */
  compactTokens: number;
  /** Estimated tokens of the minified JSON schema */
  minifiedSchemaTokens: number;
  /** Category/domain tag */
  category: string;
  /** Normalized search tokens */
  keywords: string[];
  /** Execution count in current session */
  usageCount: number;
  /** Last invocation timestamp */
  lastUsedAt?: number;
  /** Whether tool is pinned directly in tools/list */
  pinned: boolean;
}

export interface CatalogDiskCache {
  version: number;
  updatedAt: number;
  servers: Record<
    string,
    {
      configHash: string;
      tools: Array<{
        name: string;
        description?: string;
        inputSchema: Tool["inputSchema"];
      }>;
    }
  >;
}

export interface GatewayStats {
  mode: ProxyMode;
  totalIndexedTools: number;
  exposedToolsCount: number;
  hiddenToolsCount: number;
  rawCatalogTokensPerTurn: number;
  exposedTokensPerTurn: number;
  savedTokensPerTurn: number;
  reductionPercent: string;
  upstreamCallsCount: number;
  cumulativeTokensSavedEstimate: number;
  servers: UpstreamState[];
}
