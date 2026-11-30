/**
 * Proxy configuration loader and MCP config auto-importer.
 *
 * Makes adopting Token Saver's Dynamic Tool Filtering Proxy effortless:
 * - Auto-discovers `.token-saver/proxy.json` (project) or `~/.token-saver/proxy.json` (global)
 * - `importMcpConfig()` reads existing Antigravity/Claude/Cursor `mcp_config.json`,
 *   skips `token-saver` itself to prevent recursion, generates `proxy.json`, and
 *   optionally rewrites the host config (with `.bak` backup) to route through the proxy.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ProxyConfigSchema, type ProxyConfig, type UpstreamServerConfig } from "./types.js";

export interface RawMcpConfigFile {
  mcpServers?: Record<
    string,
    {
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
      url?: string;
      serverUrl?: string;
      headers?: Record<string, string>;
      disabled?: boolean;
    }
  >;
}

/**
 * Default locations where AI assistants store MCP configs.
 */
export function getStandardMcpConfigPaths(cwd = process.cwd()): Array<{ label: string; path: string }> {
  const home = os.homedir();
  return [
    { label: "Antigravity (global)", path: path.join(home, ".gemini", "config", "mcp_config.json") },
    { label: "Antigravity (project)", path: path.join(cwd, ".agents", "mcp_config.json") },
    { label: "Claude Code (project)", path: path.join(cwd, ".mcp.json") },
    { label: "Claude Desktop (Windows)", path: path.join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json") },
    { label: "Claude Desktop (macOS)", path: path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json") },
    { label: "Cursor (project)", path: path.join(cwd, ".cursor", "mcp.json") },
    { label: "Cursor (global)", path: path.join(home, ".cursor", "mcp.json") },
  ];
}

export function resolveProxyConfigPath(explicitPath?: string, cwd = process.cwd()): string | null {
  if (explicitPath) {
    return path.resolve(explicitPath);
  }
  const envPath = process.env.TOKEN_SAVER_PROXY_CONFIG;
  if (envPath && fs.existsSync(envPath)) {
    return path.resolve(envPath);
  }

  const candidates = [
    path.join(cwd, ".token-saver", "proxy.json"),
    path.join(os.homedir(), ".token-saver", "proxy.json"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function loadProxyConfig(explicitPath?: string, cwd = process.cwd()): {
  config: ProxyConfig;
  configPath: string | null;
} {
  const resolved = resolveProxyConfigPath(explicitPath, cwd);
  if (!resolved) {
    return {
      config: ProxyConfigSchema.parse({}),
      configPath: null,
    };
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`Proxy config file not found: ${resolved}`);
  }
  const raw = JSON.parse(fs.readFileSync(resolved, "utf-8")) as unknown;
  return {
    config: ProxyConfigSchema.parse(raw),
    configPath: resolved,
  };
}

function isTokenSaverSelf(serverName: string, entry: { command?: string; args?: string[] }): boolean {
  const lower = serverName.toLowerCase();
  if (lower === "token-saver" || lower === "token_saver" || lower === "token-saver-proxy") {
    return true;
  }
  const joined = [entry.command ?? "", ...(entry.args ?? [])].join(" ").toLowerCase();
  return joined.includes("token-saver");
}

export interface ImportMcpResult {
  sourcePath: string;
  outPath: string;
  importedServers: string[];
  skippedServers: string[];
  proxyConfig: ProxyConfig;
  backupPath?: string;
  appliedHostRewrite: boolean;
}

/**
 * Convert an existing `mcp_config.json` into a Token Saver `proxy.json`.
 * Optionally rewrites the host `mcp_config.json` (backing it up first) so all
 * upstream MCP servers are gated behind Token Saver's 5 compact tools.
 */
export function importMcpConfig(options: {
  sourcePath: string;
  outPath: string;
  mode?: ProxyConfig["mode"];
  lazy?: boolean;
  applyHostRewrite?: boolean;
  proxyCommand?: string;
  proxyArgs?: string[];
}): ImportMcpResult {
  if (!fs.existsSync(options.sourcePath)) {
    throw new Error(`Source MCP config not found: ${options.sourcePath}`);
  }

  const raw = JSON.parse(fs.readFileSync(options.sourcePath, "utf-8")) as RawMcpConfigFile;
  const servers = raw.mcpServers ?? {};

  const upstreamServers: Record<string, UpstreamServerConfig> = {};
  const importedServers: string[] = [];
  const skippedServers: string[] = [];

  for (const [name, entry] of Object.entries(servers)) {
    if (isTokenSaverSelf(name, entry)) {
      skippedServers.push(`${name} (self)`);
      continue;
    }

    const isHttp = Boolean(entry.url || entry.serverUrl);
    upstreamServers[name] = {
      type: isHttp ? "http" : "stdio",
      ...(entry.command ? { command: entry.command } : {}),
      ...(entry.args ? { args: entry.args } : {}),
      ...(entry.env ? { env: entry.env } : {}),
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      ...(entry.url ? { url: entry.url } : {}),
      ...(entry.serverUrl ? { serverUrl: entry.serverUrl } : {}),
      ...(entry.headers ? { headers: entry.headers } : {}),
      enabled: entry.disabled === true ? false : true,
      timeoutMs: 10000,
      lazy: options.lazy ?? false,
    };
    importedServers.push(name);
  }

  const proxyConfig = ProxyConfigSchema.parse({
    mode: options.mode ?? "hybrid",
    upstreamServers,
  });

  fs.mkdirSync(path.dirname(options.outPath), { recursive: true });
  fs.writeFileSync(options.outPath, JSON.stringify(proxyConfig, null, 2), "utf-8");

  let backupPath: string | undefined;
  let appliedHostRewrite = false;

  if (options.applyHostRewrite) {
    backupPath = `${options.sourcePath}.bak.${Date.now()}`;
    fs.copyFileSync(options.sourcePath, backupPath);

    const newHostConfig: RawMcpConfigFile = {
      ...raw,
      mcpServers: {
        "token-saver": {
          command: options.proxyCommand ?? "npx",
          args: options.proxyArgs ?? ["-y", "token-saver", "proxy", "--config", options.outPath],
        },
      },
    };
    fs.writeFileSync(options.sourcePath, JSON.stringify(newHostConfig, null, 2), "utf-8");
    appliedHostRewrite = true;
  }

  return {
    sourcePath: options.sourcePath,
    outPath: options.outPath,
    importedServers,
    skippedServers,
    proxyConfig,
    backupPath,
    appliedHostRewrite,
  };
}
