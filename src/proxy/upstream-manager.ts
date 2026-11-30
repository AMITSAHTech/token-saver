/**
 * UpstreamManager — Resilient multi-server MCP client pool & catalog indexer.
 *
 * Features:
 * - Parallel non-blocking startup with per-server timeouts & graceful isolation
 * - Supports Stdio, Streamable HTTP, and custom Transport factories (for testing)
 * - Lazy server spawning backed by persistent disk catalog cache
 * - Automatic single-retry crash recovery for dead stdio connections
 * - Collision-safe tool resolution (`server__tool` or unique short `tool`)
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type {
  CatalogDiskCache,
  IndexedTool,
  ProxyConfig,
  UpstreamServerConfig,
  UpstreamState,
} from "./types.js";
import {
  estimateToolSchemaTokens,
  formatCompactSignature,
  minifyJsonSchema,
  sanitizeDescription,
} from "./sanitizer.js";
import { tokenize } from "./indexer.js";

export type TransportFactory = (
  serverName: string,
  config: UpstreamServerConfig,
) => Promise<Transport> | Transport;

interface ManagedUpstream {
  state: UpstreamState;
  client?: Client;
  transport?: Transport;
  tools: IndexedTool[];
}

function hashConfig(config: UpstreamServerConfig): string {
  return crypto.createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 16);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export class UpstreamManager {
  private upstreams = new Map<string, ManagedUpstream>();
  private builtins: IndexedTool[] = [];
  private config: ProxyConfig;
  private transportFactory?: TransportFactory;
  private catalogCachePath: string;
  private onCatalogUpdated?: () => void;

  constructor(
    config: ProxyConfig,
    options: {
      transportFactory?: TransportFactory;
      onCatalogUpdated?: () => void;
    } = {},
  ) {
    this.config = config;
    this.transportFactory = options.transportFactory;
    this.onCatalogUpdated = options.onCatalogUpdated;
    this.catalogCachePath =
      config.catalogCachePath ||
      path.join(os.homedir(), ".token-saver", "catalog-cache.json");
  }

  /**
   * Register local built-in tools so they participate in search, pinning,
   * and token-savings accounting cleanly alongside upstream tools.
   */
  setBuiltinTools(tools: Tool[]): void {
    const globalPins = new Set(this.config.pinnedTools ?? []);
    this.builtins = tools.map((t) => {
      const pinned =
        this.config.mode !== "gateway"
          ? (this.config.pinBuiltins ?? true) || globalPins.has(t.name) || globalPins.has(`token-saver__${t.name}`)
          : globalPins.has(t.name) || globalPins.has(`token-saver__${t.name}`);

      return this.buildIndexedTool("token-saver", t, {
        isBuiltin: true,
        category: "token-saver",
        pinned,
      });
    });
  }

  private buildIndexedTool(
    serverName: string,
    rawTool: Pick<Tool, "name" | "description" | "inputSchema">,
    opts: { isBuiltin: boolean; category: string; pinned: boolean },
  ): IndexedTool {
    const qualifiedName = opts.isBuiltin ? rawTool.name : `${serverName}__${rawTool.name}`;
    const rawDesc = rawTool.description ?? "";
    const sanitized = this.config.schemaSanitization
      ? sanitizeDescription(rawDesc, 400)
      : { text: rawDesc, warnings: [] };

    const rawSchema: Tool["inputSchema"] = rawTool.inputSchema ?? { type: "object", properties: {} };
    const minifiedSchema = this.config.schemaMinification
      ? minifyJsonSchema(rawSchema, { sanitize: this.config.schemaSanitization ?? true })
      : (rawSchema as Record<string, unknown>);

    const compactSignature = formatCompactSignature(
      qualifiedName,
      minifiedSchema,
      sanitized.text,
    );

    const rawSchemaTokens = estimateToolSchemaTokens({
      name: rawTool.name,
      description: rawDesc,
      inputSchema: rawSchema,
    });
    const compactTokens = Math.ceil(compactSignature.length / 4);
    const minifiedSchemaTokens = Math.ceil(JSON.stringify(minifiedSchema).length / 4);

    return {
      qualifiedName,
      serverName,
      originalName: rawTool.name,
      isBuiltin: opts.isBuiltin,
      rawDescription: rawDesc,
      description: sanitized.text,
      securityWarnings: sanitized.warnings,
      inputSchema: rawSchema,
      compactSignature,
      minifiedSchema,
      rawSchemaTokens,
      compactTokens,
      minifiedSchemaTokens,
      category: opts.category,
      keywords: [
        ...tokenize(rawTool.name),
        ...tokenize(serverName),
        ...tokenize(sanitized.text),
      ],
      usageCount: 0,
      pinned: opts.pinned,
    };
  }

  private loadDiskCache(): CatalogDiskCache | null {
    try {
      if (!fs.existsSync(this.catalogCachePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.catalogCachePath, "utf-8")) as CatalogDiskCache;
      if (parsed && parsed.version === 1 && parsed.servers) return parsed;
    } catch {
      // Ignore corrupt cache
    }
    return null;
  }

  private saveDiskCache(): void {
    try {
      const cache: CatalogDiskCache = {
        version: 1,
        updatedAt: Date.now(),
        servers: {},
      };
      for (const [name, entry] of this.upstreams.entries()) {
        if (entry.tools.length === 0) continue;
        cache.servers[name] = {
          configHash: hashConfig(entry.state.config),
          tools: entry.tools.map((t) => ({
            name: t.originalName,
            description: t.rawDescription,
            inputSchema: t.inputSchema,
          })),
        };
      }
      fs.mkdirSync(path.dirname(this.catalogCachePath), { recursive: true });
      fs.writeFileSync(this.catalogCachePath, JSON.stringify(cache, null, 2), "utf-8");
    } catch {
      // Non-fatal if cache cannot be written (e.g. read-only FS)
    }
  }

  /**
   * Initialize all configured upstream servers in parallel.
   * Lazy servers with a valid disk catalog cache do not spawn until first call.
   */
  async initializeAll(): Promise<void> {
    const entries = Object.entries(this.config.upstreamServers ?? {});
    const diskCache = this.loadDiskCache();

    await Promise.allSettled(
      entries.map(async ([name, srvCfg]) => {
        if (srvCfg.enabled === false) {
          this.upstreams.set(name, {
            state: { name, config: srvCfg, status: "disabled", toolCount: 0 },
            tools: [],
          });
          return;
        }

        // Lazy server with valid cached catalog -> instant zero-process startup
        if (srvCfg.lazy && diskCache?.servers[name]?.configHash === hashConfig(srvCfg)) {
          const cachedTools = diskCache.servers[name].tools;
          const indexed = this.indexServerTools(name, srvCfg, cachedTools);
          this.upstreams.set(name, {
            state: {
              name,
              config: srvCfg,
              status: "lazy_cached",
              toolCount: indexed.length,
            },
            tools: indexed,
          });
          return;
        }

        await this.connectServer(name, srvCfg);
      }),
    );

    this.saveDiskCache();
  }

  private indexServerTools(
    serverName: string,
    srvCfg: UpstreamServerConfig,
    rawTools: Array<Pick<Tool, "name" | "description" | "inputSchema">>,
  ): IndexedTool[] {
    const disabled = new Set(srvCfg.disabledTools ?? []);
    const serverPins = new Set(srvCfg.pinnedTools ?? []);
    const globalPins = new Set(this.config.pinnedTools ?? []);
    const category = srvCfg.category || serverName;

    return rawTools
      .filter((t) => !disabled.has(t.name) && !disabled.has(`${serverName}__${t.name}`))
      .map((t) => {
        const qualified = `${serverName}__${t.name}`;
        const pinned =
          serverPins.has(t.name) ||
          serverPins.has(qualified) ||
          globalPins.has(t.name) ||
          globalPins.has(qualified);

        return this.buildIndexedTool(serverName, t, {
          isBuiltin: false,
          category,
          pinned,
        });
      });
  }

  private async createTransport(name: string, srvCfg: UpstreamServerConfig): Promise<Transport> {
    if (this.transportFactory) {
      return await this.transportFactory(name, srvCfg);
    }

    const kind = srvCfg.type ?? (srvCfg.url || srvCfg.serverUrl ? "http" : "stdio");

    if (kind === "http") {
      const endpoint = srvCfg.url || srvCfg.serverUrl;
      if (!endpoint) {
        throw new Error(`Upstream "${name}" has type=http but no url`);
      }
      return new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: srvCfg.headers ? { headers: srvCfg.headers } : undefined,
      });
    }

    if (!srvCfg.command) {
      throw new Error(`Upstream "${name}" has type=stdio but no command`);
    }

    return new StdioClientTransport({
      command: srvCfg.command,
      args: srvCfg.args ?? [],
      env: srvCfg.env ? { ...process.env as Record<string, string>, ...srvCfg.env } : undefined,
      cwd: srvCfg.cwd,
      stderr: "pipe",
    });
  }

  async connectServer(name: string, srvCfg: UpstreamServerConfig): Promise<void> {
    // Close existing connection if any
    const prev = this.upstreams.get(name);
    if (prev?.client) {
      try {
        await prev.client.close();
      } catch {
        // ignore close errors
      }
    }

    const timeoutMs = srvCfg.timeoutMs ?? 10000;
    const state: UpstreamState = {
      name,
      config: srvCfg,
      status: "connecting",
      toolCount: prev?.tools.length ?? 0,
    };
    this.upstreams.set(name, { state, tools: prev?.tools ?? [] });

    try {
      const transport = await this.createTransport(name, srvCfg);
      const client = new Client(
        { name: "token-saver-proxy", version: "0.2.0" },
        {
          capabilities: {},
          listChanged: {
            tools: {
              onChanged: (err, tools) => {
                if (!err && tools) {
                  const entry = this.upstreams.get(name);
                  if (entry) {
                    entry.tools = this.indexServerTools(name, srvCfg, tools);
                    entry.state.toolCount = entry.tools.length;
                    this.saveDiskCache();
                    this.onCatalogUpdated?.();
                  }
                }
              },
            },
          },
        },
      );

      await withTimeout(client.connect(transport), timeoutMs, `Connect ${name}`);
      const listResp = await withTimeout(client.listTools(), timeoutMs, `List tools ${name}`);
      const indexed = this.indexServerTools(name, srvCfg, listResp.tools ?? []);

      // Handle unexpected closure
      client.onclose = () => {
        const entry = this.upstreams.get(name);
        if (entry && entry.state.status === "connected") {
          entry.state.status = "offline";
          entry.state.lastError = "Connection closed unexpectedly";
        }
      };

      this.upstreams.set(name, {
        state: {
          name,
          config: srvCfg,
          status: "connected",
          toolCount: indexed.length,
          connectedAt: Date.now(),
        },
        client,
        transport,
        tools: indexed,
      });

      this.onCatalogUpdated?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.upstreams.set(name, {
        state: {
          name,
          config: srvCfg,
          status: "offline",
          toolCount: prev?.tools.length ?? 0,
          lastError: msg,
        },
        tools: prev?.tools ?? [],
      });
    }
  }

  /**
   * Refresh a single server or all enabled servers.
   */
  async refresh(serverName?: string): Promise<void> {
    if (serverName) {
      const entry = this.upstreams.get(serverName);
      if (!entry) throw new Error(`Unknown upstream server: "${serverName}"`);
      if (entry.state.config.enabled === false) return;
      await this.connectServer(serverName, entry.state.config);
      this.saveDiskCache();
      return;
    }

    await Promise.allSettled(
      [...this.upstreams.entries()]
        .filter(([, e]) => e.state.config.enabled !== false)
        .map(([n, e]) => this.connectServer(n, e.state.config)),
    );
    this.saveDiskCache();
  }

  /**
   * Return all indexed tools (built-ins + all upstream servers).
   */
  getAllTools(): IndexedTool[] {
    const list: IndexedTool[] = [...this.builtins];
    for (const entry of this.upstreams.values()) {
      list.push(...entry.tools);
    }
    return list;
  }

  getUpstreamTools(): IndexedTool[] {
    const list: IndexedTool[] = [];
    for (const entry of this.upstreams.values()) {
      list.push(...entry.tools);
    }
    return list;
  }

  getServerStates(): UpstreamState[] {
    return [...this.upstreams.values()].map((e) => ({ ...e.state }));
  }

  /**
   * Resolve a tool by qualified name (`server__tool`) or unambiguous short name (`tool`).
   */
  resolveTool(nameOrQualified: string): { tool?: IndexedTool; ambiguousMatches?: IndexedTool[] } {
    const all = this.getAllTools();
    const exact = all.find((t) => t.qualifiedName === nameOrQualified);
    if (exact) return { tool: exact };

    const shortMatches = all.filter((t) => t.originalName === nameOrQualified);
    if (shortMatches.length === 1) return { tool: shortMatches[0] };
    if (shortMatches.length > 1) return { ambiguousMatches: shortMatches };
    return {};
  }

  setToolPinned(nameOrQualified: string, pinned: boolean): IndexedTool {
    const resolved = this.resolveTool(nameOrQualified);
    if (!resolved.tool) {
      if (resolved.ambiguousMatches) {
        const choices = resolved.ambiguousMatches.map((m) => m.qualifiedName).join(", ");
        throw new Error(`Ambiguous tool name "${nameOrQualified}". Specify one of: ${choices}`);
      }
      throw new Error(`Tool not found: "${nameOrQualified}"`);
    }
    resolved.tool.pinned = pinned;
    return resolved.tool;
  }

  /**
   * Call an upstream tool by name. Wakes lazy servers on demand and attempts
   * one automatic reconnect if the upstream process died.
   */
  async callUpstreamTool(
    tool: IndexedTool,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const entry = this.upstreams.get(tool.serverName);
    if (!entry) {
      throw new Error(`Upstream server "${tool.serverName}" is not registered`);
    }
    if (entry.state.status === "disabled") {
      throw new Error(`Upstream server "${tool.serverName}" is disabled`);
    }

    // Wake lazy server or reconnect offline server
    if (!entry.client || entry.state.status !== "connected") {
      await this.connectServer(tool.serverName, entry.state.config);
      this.saveDiskCache();
    }

    const active = this.upstreams.get(tool.serverName);
    if (!active?.client || active.state.status !== "connected") {
      throw new Error(
        `Upstream "${tool.serverName}" is offline: ${active?.state.lastError ?? "connection failed"}`,
      );
    }

    const timeoutMs = active.state.config.timeoutMs ?? 30000;

    try {
      const result = await withTimeout(
        active.client.callTool({ name: tool.originalName, arguments: args }),
        Math.max(timeoutMs, 30000),
        `Call ${tool.qualifiedName}`,
      );
      tool.usageCount += 1;
      tool.lastUsedAt = Date.now();
      return result as CallToolResult;
    } catch (firstErr) {
      // Attempt single auto-reconnect if connection dropped
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      if (active.state.status !== "connected" || /closed|eof|broken pipe/i.test(msg)) {
        await this.connectServer(tool.serverName, active.state.config);
        const retried = this.upstreams.get(tool.serverName);
        if (retried?.client && retried.state.status === "connected") {
          const result = await withTimeout(
            retried.client.callTool({ name: tool.originalName, arguments: args }),
            Math.max(timeoutMs, 30000),
            `Retry ${tool.qualifiedName}`,
          );
          tool.usageCount += 1;
          tool.lastUsedAt = Date.now();
          return result as CallToolResult;
        }
      }
      throw firstErr;
    }
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled(
      [...this.upstreams.values()].map(async (entry) => {
        if (entry.client) {
          await entry.client.close();
        }
      }),
    );
  }
}
