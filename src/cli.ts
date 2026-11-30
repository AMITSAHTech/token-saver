#!/usr/bin/env node
/**
 * Token Saver CLI — standalone launcher, proxy gateway, and MCP auto-importer.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { PACKAGE_VERSION, startStandaloneServer } from "./index.js";
import {
  getStandardMcpConfigPaths,
  importMcpConfig,
  loadProxyConfig,
} from "./proxy/config.js";
import { createGatewayServer, startProxyServer } from "./proxy/gateway.js";
import type { ProxyMode } from "./proxy/types.js";

const args = process.argv.slice(2);

function getFlagValue(flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  const eq = args.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

function hasFlag(flag: string): boolean {
  return args.includes(flag);
}

function printHelp(): void {
  console.log(`
token-saver v${PACKAGE_VERSION} — AI Agent Token Optimization MCP Server & Proxy

Usage:
  token-saver                              Start standard 9-tool MCP server on stdio
  token-saver proxy [options]              Start Dynamic Tool Filtering Proxy MCP server
  token-saver import-mcp [options]         Import existing MCP servers into proxy.json
  token-saver stats [--config <path>]      Measure schema token savings for configured upstreams

Proxy Options:
  --config <path>                          Path to proxy.json (auto-discovers .token-saver/proxy.json or ~/.token-saver/proxy.json)
  --mode <hybrid|gateway|dynamic>          Exposure mode (default: hybrid)

Import Options:
  --source <path>                          Source mcp_config.json (auto-detects Antigravity/Claude/Cursor if omitted)
  --out <path>                             Output proxy.json path (default: ~/.token-saver/proxy.json)
  --mode <hybrid|gateway|dynamic>          Proxy mode for generated config (default: hybrid)
  --lazy                                   Mark imported upstream servers as lazy (spawn on first call)
  --apply                                  Rewrite source mcp_config.json to route through token-saver proxy (creates .bak backup)

Examples:
  token-saver import-mcp                   Preview & generate ~/.token-saver/proxy.json from detected MCP config
  token-saver import-mcp --apply --lazy    Migrate existing MCP config + enable lazy upstream spawning
  token-saver proxy                        Run unified Token Saver + Filtered Upstream Gateway
`);
}

async function main(): Promise<void> {
  if (hasFlag("--help") || hasFlag("-h")) {
    printHelp();
    process.exit(0);
  }

  if (hasFlag("--version") || hasFlag("-v")) {
    console.log(PACKAGE_VERSION);
    process.exit(0);
  }

  const subcommand = args[0] && !args[0].startsWith("-") ? args[0] : undefined;

  if (subcommand === "proxy" || hasFlag("--proxy")) {
    const configPath = getFlagValue("--config");
    const modeOverride = getFlagValue("--mode") as ProxyMode | undefined;
    const { config, configPath: loadedFrom } = loadProxyConfig(configPath);
    if (modeOverride) {
      config.mode = modeOverride;
    }
    if (loadedFrom) {
      console.error(`[token-saver-proxy] Loaded config from ${loadedFrom}`);
    } else {
      console.error("[token-saver-proxy] No proxy.json found; running with local tools only");
    }
    await startProxyServer(config);
    return;
  }

  if (subcommand === "import-mcp") {
    let sourcePath = getFlagValue("--source");
    if (!sourcePath) {
      const found = getStandardMcpConfigPaths().find((c) => fs.existsSync(c.path));
      if (!found) {
        console.error(
          "No standard mcp_config.json found. Pass --source <path> explicitly.",
        );
        process.exit(1);
      }
      sourcePath = found.path;
      console.log(`Detected MCP config: ${found.label} (${sourcePath})`);
    }

    const outPath =
      getFlagValue("--out") ?? path.join(os.homedir(), ".token-saver", "proxy.json");
    const mode = (getFlagValue("--mode") as ProxyMode | undefined) ?? "hybrid";
    const lazy = hasFlag("--lazy");
    const apply = hasFlag("--apply");

    const result = importMcpConfig({
      sourcePath,
      outPath,
      mode,
      lazy,
      applyHostRewrite: apply,
    });

    console.log(`\n✅ Wrote proxy config: ${result.outPath}`);
    console.log(`   Imported servers (${result.importedServers.length}): ${result.importedServers.join(", ") || "none"}`);
    if (result.skippedServers.length > 0) {
      console.log(`   Skipped: ${result.skippedServers.join(", ")}`);
    }
    if (result.appliedHostRewrite) {
      console.log(`   Backup saved: ${result.backupPath}`);
      console.log(`   Updated ${result.sourcePath} to route via token-saver proxy.`);
    } else {
      console.log(`\nNext step: Run with --apply to rewrite ${result.sourcePath}, or run:`);
      console.log(`  token-saver proxy --config "${result.outPath}"`);
    }
    return;
  }

  if (subcommand === "stats") {
    const configPath = getFlagValue("--config");
    const { config, configPath: loadedFrom } = loadProxyConfig(configPath);
    console.log(`Config: ${loadedFrom ?? "(defaults — no proxy.json found)"}`);
    const handle = await createGatewayServer(config);
    try {
      const st = handle.getStats();
      console.log(`\nToken Saver Gateway Stats [mode=${st.mode}]`);
      console.log(`  Indexed tools:         ${st.totalIndexedTools}`);
      console.log(`  Exposed tools:         ${st.exposedToolsCount}`);
      console.log(`  Gated (hidden) tools:  ${st.hiddenToolsCount}`);
      console.log(`  Raw catalog/turn:      ~${st.rawCatalogTokensPerTurn} tokens`);
      console.log(`  Gateway/turn:          ~${st.exposedTokensPerTurn} tokens`);
      console.log(`  Saved per turn:        ~${st.savedTokensPerTurn} tokens (${st.reductionPercent})`);
      console.log(`\nServers:`);
      for (const s of st.servers) {
        console.log(`  - ${s.name}: ${s.status} (${s.toolCount} tools)${s.lastError ? ` [${s.lastError}]` : ""}`);
      }
    } finally {
      await handle.close();
    }
    return;
  }

  // Default: standard 9-tool MCP server
  await startStandaloneServer();
}

main().catch((err) => {
  console.error("[token-saver] Fatal error:", err);
  process.exit(1);
});
