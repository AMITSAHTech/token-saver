#!/usr/bin/env node
/**
 * Token Saver CLI — standalone launcher, proxy gateway, and MCP auto-importer.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { PACKAGE_VERSION, startStandaloneServer } from "./index.js";
import {
  getStandardMcpConfigPaths,
  importMcpConfig,
  loadProxyConfig,
} from "./proxy/config.js";
import { createGatewayServer, startProxyServer } from "./proxy/gateway.js";
import type { ProxyMode } from "./proxy/types.js";
import { analyzeTranscript, compactTranscript, saveCheckpoint } from "./context/compactor.js";
import { installAntigravityHooks, processHookPayload, type HookPayload } from "./hooks/lifecycle-hook.js";
import { compressShellOutput } from "./shell/compressor.js";
import { auditWorkspaceForCaching } from "./cache/prompt-optimizer.js";
import { generateProjectContext } from "./context/project-context.js";
import { parseScopeFromArgsOrEnv } from "./subagent/tool-scope.js";
import { recommendModelRoute, type ModelProvider, type RiskLevel } from "./subagent/model-router.js";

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
  token-saver                              Start standard MCP server on stdio
  token-saver proxy [options]              Start Dynamic Tool Filtering Proxy MCP server
  token-saver import-mcp [options]         Import existing MCP servers into proxy.json
  token-saver exec [--b64 <b64> | -- cmd]  Execute a shell command with compressed output
  token-saver compact <file> [options]     Compact a .jsonl/.json/.md transcript offline
  token-saver hook [options]               Run stdin/stdout lifecycle hook (Antigravity/Claude)
  token-saver install-hooks [options]      Install Antigravity hooks.json for auto context & shell optimization
  token-saver init [dir] [options]         Generate compact .token-saver/context.md for instant agent onboarding
  token-saver cache-audit [dir]            Audit rules/MCP configs for KV prompt-cache breakers
  token-saver route-task "<task>"          Recommend economy/standard/frontier model tier for subtask
  token-saver stats [--config <path>]      Measure schema token savings for configured upstreams

Proxy Options:
  --config <path>                          Path to proxy.json (auto-discovers .token-saver/proxy.json or ~/.token-saver/proxy.json)
  --mode <hybrid|gateway|dynamic>          Exposure mode (default: hybrid)
  --scope <role>                           Subagent tool scope preset (explorer|coder|tester|reviewer|compactor|minimal)
  --task <brief>                           Subagent task brief to auto-match relevant tool schemas
  --allow-tools <csv>                      Comma-separated tool/glob allowlist (e.g. 'smart_*,github__get_*')
  --deny-tools <csv>                       Comma-separated tool/glob denylist
  --read-only                              Exclude mutating/exec tools from exposed catalog
  --max-tools <n>                          Cap exposed tool count to top N relevant tools

Import Options:
  --source <path>                          Source mcp_config.json (auto-detects Antigravity/Claude/Cursor if omitted)
  --out <path>                             Output proxy.json path (default: ~/.token-saver/proxy.json)
  --mode <hybrid|gateway|dynamic>          Proxy mode for generated config (default: hybrid)
  --lazy                                   Mark imported upstream servers as lazy (spawn on first call)
  --apply                                  Rewrite source mcp_config.json to route through token-saver proxy (creates .bak backup)

Compact / Hook Options:
  --target-tokens <n>                      Target token budget for compaction (default: 4000)
  --preserve-recent <n>                    Recent turns to keep in full detail (default: 4)
  --analyze                                Analyze token waste without compacting
  --out <path>                             Save compacted checkpoint to a specific file
  --window <n>                             Context window size for hook threshold (default: 200000)
  --warn <ratio>                           Warning threshold ratio (default: 0.60)
  --compact <ratio>                        Critical compaction ratio (default: 0.75)
  --intercept-shell                        Auto-wrap noisy shell commands via PreToolUse overwrite
  --project                                Install hooks into ./.agents/hooks.json (default: ~/.gemini/config/hooks.json)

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
    const cliScope = parseScopeFromArgsOrEnv(args);
    if (cliScope) {
      config.scope = { ...(config.scope ?? {}), ...cliScope };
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

  if (subcommand === "compact") {
    const targetFile = args[1];
    if (!targetFile || !fs.existsSync(targetFile)) {
      console.error("Usage: token-saver compact <transcript-file> [--target-tokens 4000] [--analyze] [--out <file>]");
      process.exit(1);
    }
    const raw = fs.readFileSync(targetFile, "utf-8");
    if (hasFlag("--analyze")) {
      const a = analyzeTranscript(raw);
      console.log(JSON.stringify(a, null, 2));
      return;
    }
    const targetTokens = Number(getFlagValue("--target-tokens")) || 4000;
    const preserveRecent = Number(getFlagValue("--preserve-recent")) || 4;
    const res = compactTranscript(raw, { targetTokens, preserveRecentTurns: preserveRecent });
    const outPath = getFlagValue("--out");
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, res.compactedMarkdown, "utf-8");
      console.log(`✅ Compacted ${res.originalTokens} -> ${res.compactedTokens} tokens (${res.reductionPercent} reduction) -> ${outPath}`);
    } else {
      const saved = saveCheckpoint(res.compactedMarkdown);
      console.log(`✅ Compacted ${res.originalTokens} -> ${res.compactedTokens} tokens (${res.reductionPercent} reduction) -> ${saved.path}\n`);
      console.log(res.compactedMarkdown);
    }
    return;
  }

  if (subcommand === "exec") {
    const b64 = getFlagValue("--b64");
    let rawCmd = "";
    if (b64) {
      rawCmd = Buffer.from(b64, "base64").toString("utf-8");
    } else {
      const dashDash = args.indexOf("--");
      const cmdParts = dashDash !== -1 ? args.slice(dashDash + 1) : args.slice(1);
      rawCmd = cmdParts.join(" ").trim();
    }
    if (!rawCmd) {
      console.error("Usage: token-saver exec -- <command>");
      process.exit(1);
    }

    const res = spawnSync(rawCmd, {
      shell: true,
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    });
    const combined = [res.stdout ?? "", res.stderr ?? ""]
      .filter((s) => s.trim().length > 0)
      .join("\n");
    const exitCode = typeof res.status === "number" ? res.status : 1;

    const compressed = compressShellOutput(combined || "(no output)", {
      command: rawCmd,
      exitCode,
      maxTokens: Number(getFlagValue("--max-tokens")) || 3000,
    });

    console.log(compressed.compressed);
    if (compressed.tokensSaved > 50) {
      const rawNote = compressed.rawLogPath ? ` | raw: ${compressed.rawLogPath}` : "";
      console.log(
        `\n[token-saver exec: ${compressed.originalTokens} -> ${compressed.compressedTokens} tok (${compressed.reductionPercent} saved)${rawNote}]`,
      );
    }
    process.exit(exitCode);
  }

  if (subcommand === "hook") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    const stdinText = Buffer.concat(chunks).toString("utf-8").trim();
    if (!stdinText) {
      console.log("{}");
      return;
    }
    const payload = JSON.parse(stdinText) as HookPayload;
    const out = processHookPayload(payload, {
      windowTokens: Number(getFlagValue("--window")) || undefined,
      warnRatio: Number(getFlagValue("--warn")) || undefined,
      compactRatio: Number(getFlagValue("--compact")) || undefined,
      interceptShell: hasFlag("--intercept-shell"),
    });
    console.log(JSON.stringify(out));
    return;
  }

  if (subcommand === "install-hooks") {
    const isProject = hasFlag("--project");
    const hooksPath = isProject
      ? path.join(process.cwd(), ".agents", "hooks.json")
      : path.join(os.homedir(), ".gemini", "config", "hooks.json");

    const installed = installAntigravityHooks({
      hooksPath,
      windowTokens: Number(getFlagValue("--window")) || undefined,
      warnRatio: Number(getFlagValue("--warn")) || undefined,
      compactRatio: Number(getFlagValue("--compact")) || undefined,
      interceptShell: hasFlag("--intercept-shell"),
    });
    console.log(`✅ Installed Token Saver lifecycle hooks into ${installed.hooksPath}`);
    console.log(`   Events: ${installed.events.join(", ")}`);
    console.log(`   Command: ${installed.command}`);
    return;
  }

  if (subcommand === "init") {
    const dir = args[1] && !args[1].startsWith("-") ? path.resolve(args[1]) : process.cwd();
    const maxTokens = Number(getFlagValue("--max-tokens")) || 1000;
    const force = hasFlag("--force");
    const res = await generateProjectContext(dir, { maxTokens, force });
    console.log(
      `${res.regenerated ? "✅ Generated" : "✅ Fresh"}: ${res.contextPath} (~${res.tokens} tokens, ${res.moduleCount} modules, hash=${res.sourceHash})`,
    );
    return;
  }

  if (subcommand === "cache-audit") {
    const dir = args[1] && !args[1].startsWith("-") ? path.resolve(args[1]) : process.cwd();
    const res = auditWorkspaceForCaching(dir);
    console.log(`Workspace Prompt Cache Audit (${dir}) — Score: ${res.overallScore}/100`);
    console.log(`Scanned ${res.filesScanned.length} file(s): ${res.filesScanned.join(", ") || "none"}`);
    if (res.findings.length === 0) {
      console.log("✅ No cache-breaking dynamic prefixes or unsorted tool configs detected.");
    } else {
      for (const f of res.findings) {
        console.log(`\n📄 ${f.file}`);
        for (const iss of f.issues) {
          console.log(`  [${iss.severity.toUpperCase()}] ${iss.code} (${iss.location}): ${iss.recommendation}`);
        }
      }
    }
    return;
  }

  if (subcommand === "route-task") {
    const taskArg = args[1] && !args[1].startsWith("-") ? args[1] : getFlagValue("--task");
    const role = getFlagValue("--role") ?? getFlagValue("--scope");
    const filesRaw = getFlagValue("--files");
    const provider = getFlagValue("--provider") as ModelProvider | "all" | undefined;
    const riskLevel = getFlagValue("--risk") as RiskLevel | undefined;
    const rec = recommendModelRoute({
      task: taskArg,
      role,
      fileCount: filesRaw ? Number(filesRaw) : undefined,
      readOnly: hasFlag("--read-only") ? true : undefined,
      provider,
      riskLevel,
    });
    console.log(`Subtask Model Route: tier=${rec.tier} (complexity=${rec.complexityScore}/100, savings=${rec.costReductionPercent})`);
    console.log(`  Model (${provider ?? "antigravity"}): ${rec.recommendedModel}`);
    console.log(`  Providers: antigravity=${rec.modelsByProvider.antigravity} | anthropic=${rec.modelsByProvider.anthropic} | openai=${rec.modelsByProvider.openai} | google=${rec.modelsByProvider.google}`);
    console.log(`  Reasons:   ${rec.reasons.join("; ")}`);
    console.log(`  Guardrail: ${rec.escalationRule}`);
    return;
  }

  // Default: standard MCP server
  await startStandaloneServer();
}

main().catch((err) => {
  console.error("[token-saver] Fatal error:", err);
  process.exit(1);
});
