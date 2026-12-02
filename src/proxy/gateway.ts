/**
 * Token Saver Gateway Server — Dynamic Tool Schema Filtering Proxy (ISSUE-07).
 *
 * Replaces eager loading of 30-100+ upstream MCP tool schemas (10k-30k+ tokens/turn)
 * with 5 ultra-compact gateway meta-tools (~450 tokens total) plus optional pinned
 * tools, cutting schema overhead by 80-97% while maintaining 100% prompt-cache
 * prefix stability in `gateway` and `hybrid` modes.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { createLocalMcpServer, PACKAGE_VERSION } from "../index.js";
import { estimateTokens } from "../utils/tokens.js";
import { guardCallToolResult } from "../utils/output-guard.js";
import { sessionTracker } from "../context/tracker.js";
import { LoopGuard } from "../guards/loop-guard.js";
import { ToolSearchIndex } from "./indexer.js";
import { deduplicateCatalogSchemas, estimateToolSchemaTokens, sortObjectKeys } from "./sanitizer.js";
import { computePrefixHash } from "../cache/prompt-optimizer.js";
import { UpstreamManager, type TransportFactory } from "./upstream-manager.js";
import { ToolUsageTracker } from "./usage-tracker.js";
import { filterToolsByScope } from "../subagent/tool-scope.js";
import type { GatewayStats, IndexedTool, ProxyConfig } from "./types.js";

const GATEWAY_TOOLS: Tool[] = [
  {
    name: "discover_tools",
    description:
      "Search available upstream MCP & local tools by intent, keyword, or server/category. Use this FIRST before calling any external integration tool. Omit query or pass '*' to browse servers.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search intent or keywords (e.g. 'create github pull request', 'run sql query'). Omit or '*' for overview.",
        },
        server: {
          type: "string",
          description: "Filter results to a specific upstream server name",
        },
        limit: {
          type: "number",
          description: "Max results to return (default: 8, max: 25)",
        },
        detail: {
          type: "string",
          enum: ["compact", "signature", "full"],
          description: "compact=name+1-line summary (cheapest), signature=typed params, full=minified JSON schema",
        },
      },
    },
  },
  {
    name: "get_tool_schema",
    description:
      "Hydrate parameter schemas for 1-10 specific tools discovered via discover_tools. Returns compact typed signatures by default (~75% fewer tokens than raw JSON schema).",
    inputSchema: {
      type: "object",
      properties: {
        tools: {
          type: "array",
          items: { type: "string" },
          description: "Tool names (qualified `server__tool` or unique short name)",
        },
        format: {
          type: "string",
          enum: ["compact", "minified_json", "raw_json"],
          description: "Schema output format (default: compact)",
        },
      },
      required: ["tools"],
    },
  },
  {
    name: "call_upstream_tool",
    description:
      "Execute any indexed upstream (or local) tool by name. Oversized outputs are automatically capped and full payloads are stored in token_cache so no data is lost.",
    inputSchema: {
      type: "object",
      properties: {
        tool: {
          type: "string",
          description: "Tool name (`server__tool` or unique short name)",
        },
        arguments: {
          type: "object",
          description: "JSON arguments matching the tool's schema",
        },
        max_output_tokens: {
          type: "number",
          description: "Optional output token cap override (0 = unlimited)",
        },
      },
      required: ["tool"],
    },
  },
  {
    name: "batch_call_tools",
    description:
      "Execute multiple upstream or local tool calls in one turn (parallel by default). Eliminates N-1 LLM round-trips.",
    inputSchema: {
      type: "object",
      properties: {
        calls: {
          type: "array",
          items: {
            type: "object",
            properties: {
              tool: { type: "string", description: "Tool name" },
              arguments: { type: "object", description: "Tool arguments" },
            },
            required: ["tool"],
          },
          description: "List of tool calls to execute",
        },
        parallel: {
          type: "boolean",
          description: "Run calls concurrently (default: true)",
        },
        max_output_tokens_per_call: {
          type: "number",
          description: "Optional output cap per call",
        },
      },
      required: ["calls"],
    },
  },
  {
    name: "tool_catalog_status",
    description:
      "Inspect Token Saver gateway health, token savings metrics, connected upstream servers, or pin/unpin/refresh tools.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["summary", "servers", "savings", "refresh", "pin", "unpin", "usage", "prune_unused"],
          description: "Status action (default: summary)",
        },
        tool: {
          type: "string",
          description: "Tool name for pin/unpin actions",
        },
        server: {
          type: "string",
          description: "Optional server name for refresh action",
        },
        apply: {
          type: "boolean",
          description: "For prune_unused: true=unpin/hide unused tools immediately; false=dry-run report (default: true)",
        },
        stale_days: {
          type: "number",
          description: "For usage/prune_unused: consider tools unused for >N days stale (default: 14)",
        },
      },
    },
  },
];

const GATEWAY_TOOL_NAMES = new Set(GATEWAY_TOOLS.map((t) => t.name));

function textResult(text: string, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

export interface GatewayHandle {
  server: Server;
  upstreamManager: UpstreamManager;
  index: ToolSearchIndex;
  getStats: () => GatewayStats;
  close: () => Promise<void>;
}

export async function createGatewayServer(
  config: ProxyConfig,
  options: { transportFactory?: TransportFactory } = {},
): Promise<GatewayHandle> {
  const index = new ToolSearchIndex();
  const loopGuard = new LoopGuard();
  const usageTracker = new ToolUsageTracker(config.usageTrackingPath);
  let upstreamCallsCount = 0;
  let cumulativeOutputTokensSaved = 0;
  let gatewayConnected = false;

  const gatewayServer = new Server(
    { name: "token-saver-gateway", version: PACKAGE_VERSION },
    {
      capabilities: {
        tools: { listChanged: true },
      },
      instructions:
        "Token Saver Dynamic Tool Filtering Gateway is active. " +
        "Use `discover_tools` to find external/MCP tools on demand, `get_tool_schema` to inspect compact parameter types, and `call_upstream_tool` or `batch_call_tools` to execute them.",
    },
  );

  // ── Connect internal local built-in tools over InMemoryTransport ──
  const localMcp = createLocalMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const localClient = new Client(
    { name: "token-saver-local-bridge", version: PACKAGE_VERSION },
    { capabilities: {} },
  );
  await Promise.all([
    localMcp.connect(serverTransport),
    localClient.connect(clientTransport),
  ]);
  const localToolsResp = await localClient.listTools();
  const localToolNames = new Set((localToolsResp.tools ?? []).map((t) => t.name));

  let allowedScopeSet: Set<string> | null = null;
  function computeAllowedScopeSet(): Set<string> | null {
    if (!config.scope) return null;
    const candidates = upstreamManager.getAllTools().map((t) => ({
      name: t.qualifiedName,
      qualifiedName: t.qualifiedName,
      serverName: t.serverName,
      originalName: t.originalName,
      description: t.description || t.rawDescription,
      estimatedTokens: t.minifiedSchemaTokens,
    }));
    const scoped = filterToolsByScope(candidates, config.scope);
    return new Set(scoped.allowed.map((t) => t.name));
  }

  // ── Initialize UpstreamManager ──
  const upstreamManager = new UpstreamManager(config, {
    transportFactory: options.transportFactory,
    onCatalogUpdated: () => {
      usageTracker.hydrateTools(
        upstreamManager.getAllTools(),
        config.autoHideUnusedAfterSessions,
      );
      index.rebuild(upstreamManager.getAllTools());
      allowedScopeSet = computeAllowedScopeSet();
      if (config.mode === "dynamic" && gatewayConnected) {
        gatewayServer.sendToolListChanged().catch(() => {});
      }
    },
  });

  upstreamManager.setBuiltinTools(localToolsResp.tools ?? []);
  await upstreamManager.initializeAll();
  usageTracker.hydrateTools(
    upstreamManager.getAllTools(),
    config.autoHideUnusedAfterSessions,
  );
  index.rebuild(upstreamManager.getAllTools());
  allowedScopeSet = computeAllowedScopeSet();

  const gatewayToolsTokens = GATEWAY_TOOLS.reduce(
    (sum, t) => sum + estimateToolSchemaTokens(t),
    0,
  );

  const hasUpstreamServers = Object.keys(config.upstreamServers ?? {}).length > 0;

  function isToolInScope(tool: Pick<IndexedTool, "qualifiedName">): boolean {
    return allowedScopeSet === null || allowedScopeSet.has(tool.qualifiedName);
  }

  function getExposedTools(): Tool[] {
    const allTools = upstreamManager.getAllTools().filter((t) => isToolInScope(t));
    const hiddenCount = allTools.filter((t) => !t.pinned).length;
    const pinnedIndexed = allTools
      .filter((t) => t.pinned)
      .sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName))
      .map<Tool>((t) => ({
        name: t.qualifiedName,
        description: t.description || t.rawDescription,
        inputSchema: (config.schemaMinification ? t.minifiedSchema : t.inputSchema) as Tool["inputSchema"],
      }));

    // If no upstreams are configured and nothing is gated, avoid adding unused gateway meta-tool overhead
    if (!hasUpstreamServers && hiddenCount === 0 && config.mode === "hybrid") {
      return pinnedIndexed.map((t) => sortObjectKeys(t) as Tool);
    }

    // Deterministic order + canonical sorted keys for 100% KV prompt-cache stability
    return [...GATEWAY_TOOLS, ...pinnedIndexed].map((t) => sortObjectKeys(t) as Tool);
  }

  function getStats(): GatewayStats {
    const all = upstreamManager.getAllTools();
    const exposed = getExposedTools();
    const rawCatalogTokensPerTurn = all.reduce((s, t) => s + t.rawSchemaTokens, 0);
    const exposedTokensPerTurn = exposed.reduce((s, t) => s + estimateToolSchemaTokens(t), 0);
    const savedTokensPerTurn = Math.max(0, rawCatalogTokensPerTurn - exposedTokensPerTurn);
    const pct =
      rawCatalogTokensPerTurn > 0
        ? ((savedTokensPerTurn / rawCatalogTokensPerTurn) * 100).toFixed(1)
        : "0.0";

    const hiddenCount = all.filter((t) => !t.pinned).length;

    return {
      mode: config.mode,
      totalIndexedTools: all.length,
      exposedToolsCount: exposed.length,
      hiddenToolsCount: hiddenCount,
      rawCatalogTokensPerTurn,
      exposedTokensPerTurn,
      savedTokensPerTurn,
      reductionPercent: `${pct}%`,
      upstreamCallsCount,
      cumulativeTokensSavedEstimate:
        savedTokensPerTurn * Math.max(1, upstreamCallsCount) + cumulativeOutputTokensSaved,
      servers: upstreamManager.getServerStates(),
    };
  }

  async function executeResolvedTool(
    tool: IndexedTool,
    args: Record<string, unknown>,
    maxOutputOverride?: number,
  ): Promise<CallToolResult> {
    if (tool.isBuiltin) {
      usageTracker.recordCall(tool.qualifiedName);
      tool.usageCount += 1;
      const res = await localClient.callTool({
        name: tool.originalName,
        arguments: args,
      });
      return res as CallToolResult;
    }

    const loopDecision = loopGuard.checkBeforeCall(tool.qualifiedName, args);
    if (!loopDecision.allowed) {
      return textResult(loopDecision.reason!, true);
    }

    let rawResult: CallToolResult;
    try {
      rawResult = await upstreamManager.callUpstreamTool(tool, args);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const { classifiedError } = loopGuard.recordResult({
        toolName: tool.qualifiedName,
        args,
        isError: true,
        errorText: msg,
      });
      const hint = classifiedError
        ? `\n[Error Classification: ${classifiedError.category}] ${classifiedError.recoveryHint}`
        : "";
      throw new Error(`${msg}${hint}`);
    }

    upstreamCallsCount += 1;
    usageTracker.recordCall(tool.qualifiedName);

    const rawText = rawResult.content
      .filter((c) => c.type === "text")
      .map((c) => (c as { type: "text"; text: string }).text)
      .join("\n");
    const { classifiedError } = loopGuard.recordResult({
      toolName: tool.qualifiedName,
      args,
      isError: rawResult.isError === true,
      errorText: rawResult.isError ? rawText : undefined,
    });

    const cap = maxOutputOverride !== undefined ? maxOutputOverride : config.maxOutputTokens;
    const guarded = guardCallToolResult(rawResult, tool.qualifiedName, cap);
    cumulativeOutputTokensSaved += guarded.savedTokens;
    sessionTracker.recordToolCall({
      tool: tool.qualifiedName,
      tokensEmitted: guarded.finalTokens,
      tokensSaved: guarded.savedTokens,
    });

    if (rawResult.isError && classifiedError) {
      return {
        ...guarded.result,
        content: [
          ...guarded.result.content,
          {
            type: "text",
            text: `[Error Classification: ${classifiedError.category}] ${classifiedError.recoveryHint}`,
          },
        ],
      };
    }

    return guarded.result;
  }

  function resolveOrError(name: string): { tool?: IndexedTool; error?: string } {
    const res = upstreamManager.resolveTool(name);
    if (res.tool) {
      if (!isToolInScope(res.tool)) {
        return {
          error: `[Scope Denied] Tool "${res.tool.qualifiedName}" is outside the active subagent scope.`,
        };
      }
      return { tool: res.tool };
    }
    if (res.ambiguousMatches) {
      return {
        error: `Ambiguous tool name "${name}". Specify one of: ${res.ambiguousMatches
          .map((m) => m.qualifiedName)
          .join(", ")}`,
      };
    }
    return {
      error: `Tool "${name}" not found in catalog. Call discover_tools to search available tools.`,
    };
  }

  // ── Register ListTools handler ──
  gatewayServer.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: getExposedTools() };
  });

  // ── Register CallTool handler ──
  gatewayServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs ?? {}) as Record<string, unknown>;

    // 1. Gateway tool: discover_tools
    if (name === "discover_tools") {
      const query = typeof args.query === "string" ? args.query : "";
      const serverFilter = typeof args.server === "string" ? args.server : undefined;
      const limit = typeof args.limit === "number" ? args.limit : 8;
      const detail =
        args.detail === "signature" || args.detail === "full" ? args.detail : "compact";

      if ((!query.trim() || query.trim() === "*") && !serverFilter) {
        const overview = index.getCatalogOverview();
        const stats = getStats();
        const scopedOverview = overview
          .map((s) => {
            const scopedTools = upstreamManager
              .getAllTools()
              .filter((t) => t.serverName === s.serverName && isToolInScope(t));
            return {
              serverName: s.serverName,
              count: scopedTools.length,
              sampleTools: scopedTools.slice(0, 5).map((t) => t.originalName),
            };
          })
          .filter((s) => s.count > 0);
        const lines = [
          `# Tool Catalog Overview (${stats.totalIndexedTools} tools across ${scopedOverview.length} source(s))`,
          `Mode: ${stats.mode} | Exposed: ${stats.exposedToolsCount} (~${stats.exposedTokensPerTurn} tok/turn) | Saving ~${stats.savedTokensPerTurn} tok/turn (${stats.reductionPercent})`,
          ...(config.scope ? [`Active Subagent Scope: ${config.scope.role ?? config.scope.task ?? "custom"}`] : []),
          "",
          ...scopedOverview.map(
            (s) =>
              `- **${s.serverName}** (${s.count} tools): ${s.sampleTools.join(", ")}${s.count > 5 ? ", ..." : ""}`,
          ),
          "",
          "Pass a specific `query` or `server` to `discover_tools` to search.",
        ];
        return textResult(lines.join("\n"));
      }

      const matches = index
        .search(query, { serverFilter, limit: allowedScopeSet ? limit * 3 : limit })
        .filter((m) => isToolInScope(m.tool))
        .slice(0, limit);
      if (matches.length === 0) {
        const overview = index.getCatalogOverview();
        const availableServers = overview.map((o) => `${o.serverName} (${o.count})`).join(", ");
        return textResult(
          `No tools matched "${query}". Available servers: ${availableServers || "none"}. Try broader keywords or query="*".`,
        );
      }

      const formatted = matches.map((m) => {
        const t = m.tool;
        const warn =
          t.securityWarnings.length > 0
            ? ` [sanitized: ${t.securityWarnings.length}]`
            : "";
        if (detail === "full") {
          return `### ${t.qualifiedName} (${t.serverName})${warn}\n${t.description}\n\`\`\`json\n${JSON.stringify(t.minifiedSchema)}\n\`\`\``;
        }
        if (detail === "signature") {
          return `- \`${t.compactSignature}\`${warn}`;
        }
        const shortDesc =
          t.description.length > 90 ? t.description.slice(0, 87) + "..." : t.description;
        return `- **${t.qualifiedName}** [${t.serverName}]${warn}: ${shortDesc}`;
      });

      const header =
        `# Discovered ${matches.length} tool(s)` +
        (query ? ` for "${query}"` : "") +
        ` (next: call \`get_tool_schema\` or \`call_upstream_tool\`)`;
      return textResult(`${header}\n\n${formatted.join("\n")}`);
    }

    // 2. Gateway tool: get_tool_schema
    if (name === "get_tool_schema") {
      const requested = Array.isArray(args.tools)
        ? (args.tools.filter((x) => typeof x === "string") as string[]).slice(0, 10)
        : [];
      if (requested.length === 0) {
        return textResult("Error: `tools` must be a non-empty array of tool names.", true);
      }
      const format =
        args.format === "minified_json" || args.format === "raw_json"
          ? args.format
          : "compact";

      const sections: string[] = [];
      let rawSum = 0;
      let outSum = 0;
      let promotedAny = false;

      const resolvedList: IndexedTool[] = [];
      for (const reqName of requested) {
        const { tool, error } = resolveOrError(reqName);
        if (!tool) {
          sections.push(`## ❌ ${reqName}\n${error}`);
          continue;
        }

        rawSum += tool.rawSchemaTokens;

        if (config.mode === "dynamic" && !tool.pinned) {
          tool.pinned = true;
          promotedAny = true;
        }
        resolvedList.push(tool);
      }

      if (format === "minified_json" && resolvedList.length > 0) {
        const deduped = deduplicateCatalogSchemas(
          resolvedList.map((tool) => ({
            name: tool.qualifiedName,
            description: tool.description,
            inputSchema: tool.minifiedSchema,
          })),
        );
        if (deduped.deduplicatedRefs > 0) {
          const sharedPayload = JSON.stringify(deduped.sharedDefs);
          outSum += estimateTokens(sharedPayload);
          sections.push(`## Shared Parameter Types ($defs)\n\`\`\`json\n${sharedPayload}\n\`\`\``);
        }
        for (const item of deduped.tools) {
          const payload = JSON.stringify({
            name: item.name,
            description: item.description,
            inputSchema: item.inputSchema,
          });
          outSum += estimateTokens(payload);
          sections.push(`## ${item.name}\n\`\`\`json\n${payload}\n\`\`\``);
        }
      } else {
        for (const tool of resolvedList) {
          if (format === "raw_json") {
            const payload = JSON.stringify(
              { name: tool.qualifiedName, description: tool.description, inputSchema: tool.inputSchema },
              null,
              2,
            );
            outSum += estimateTokens(payload);
            sections.push(`## ${tool.qualifiedName}\n\`\`\`json\n${payload}\n\`\`\``);
          } else if (format === "minified_json") {
            const payload = JSON.stringify({
              name: tool.qualifiedName,
              description: tool.description,
              inputSchema: tool.minifiedSchema,
            });
            outSum += estimateTokens(payload);
            sections.push(`## ${tool.qualifiedName}\n\`\`\`json\n${payload}\n\`\`\``);
          } else {
            const props = (tool.minifiedSchema.properties ?? {}) as Record<
              string,
              { description?: string; default?: unknown }
            >;
            const paramLines = Object.entries(props).map(([pName, pDef]) => {
              const d = pDef?.description ? ` — ${pDef.description}` : "";
              const def = pDef?.default !== undefined ? ` (default: ${JSON.stringify(pDef.default)})` : "";
              return `  - \`${pName}\`${def}${d}`;
            });
            const block = [
              `### ${tool.compactSignature}`,
              ...(tool.description ? [tool.description] : []),
              ...(paramLines.length > 0 ? ["Parameters:", ...paramLines] : ["Parameters: (none)"]),
            ].join("\n");
            outSum += estimateTokens(block);
            sections.push(block);
          }
        }
      }

      if (promotedAny && gatewayConnected) {
        gatewayServer.sendToolListChanged().catch(() => {});
      }

      const saved = Math.max(0, rawSum - outSum);
      return textResult(
        `# Hydrated Schemas (${requested.length}) [format=${format}, saved ~${saved} schema tokens]\n\n${sections.join("\n\n")}`,
      );
    }

    // 3. Gateway tool: call_upstream_tool
    if (name === "call_upstream_tool") {
      const toolName = typeof args.tool === "string" ? args.tool : "";
      if (!toolName) {
        return textResult("Error: `tool` is required.", true);
      }
      if (GATEWAY_TOOL_NAMES.has(toolName)) {
        return textResult(`Error: Cannot recursively call gateway tool "${toolName}".`, true);
      }

      const { tool, error } = resolveOrError(toolName);
      if (!tool) {
        return textResult(error!, true);
      }

      const toolArgs =
        args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};
      const maxOut =
        typeof args.max_output_tokens === "number" ? args.max_output_tokens : undefined;

      try {
        return await executeResolvedTool(tool, toolArgs, maxOut);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(`Error calling "${tool.qualifiedName}": ${msg}`, true);
      }
    }

    // 4. Gateway tool: batch_call_tools
    if (name === "batch_call_tools") {
      const calls = Array.isArray(args.calls)
        ? (args.calls as Array<{ tool?: string; arguments?: Record<string, unknown> }>)
        : [];
      if (calls.length === 0) {
        return textResult("Error: `calls` must be a non-empty array.", true);
      }
      const parallel = args.parallel !== false;
      const maxOut =
        typeof args.max_output_tokens_per_call === "number"
          ? args.max_output_tokens_per_call
          : undefined;

      const runOne = async (c: { tool?: string; arguments?: Record<string, unknown> }, idx: number) => {
        const tName = typeof c.tool === "string" ? c.tool : "";
        if (!tName || GATEWAY_TOOL_NAMES.has(tName)) {
          return `## [${idx + 1}] ❌ ${tName || "(missing)"}\nInvalid tool name.`;
        }
        const { tool, error } = resolveOrError(tName);
        if (!tool) return `## [${idx + 1}] ❌ ${tName}\n${error}`;
        try {
          const res = await executeResolvedTool(tool, c.arguments ?? {}, maxOut);
          const body = res.content
            .map((b) => (b.type === "text" ? b.text : `[${b.type}]`))
            .join("\n");
          const prefix = res.isError ? "⚠️" : "✅";
          return `## [${idx + 1}] ${prefix} ${tool.qualifiedName}\n${body}`;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return `## [${idx + 1}] ❌ ${tool.qualifiedName}\nError: ${msg}`;
        }
      };

      let outputs: string[];
      if (parallel) {
        outputs = await Promise.all(calls.map((c, i) => runOne(c, i)));
      } else {
        outputs = [];
        for (let i = 0; i < calls.length; i++) {
          outputs.push(await runOne(calls[i], i));
        }
      }

      return textResult(
        `# Batch Execution (${calls.length} call(s), saved ${Math.max(0, calls.length - 1)} round-trip(s))\n\n${outputs.join("\n\n")}`,
      );
    }

    // 5. Gateway tool: tool_catalog_status
    if (name === "tool_catalog_status") {
      const action = typeof args.action === "string" ? args.action : "summary";

      if (action === "refresh") {
        const srv = typeof args.server === "string" ? args.server : undefined;
        try {
          await upstreamManager.refresh(srv);
          index.rebuild(upstreamManager.getAllTools());
          const st = getStats();
          return textResult(
            `Refreshed ${srv ?? "all upstream servers"}. Catalog now holds ${st.totalIndexedTools} tools (saving ~${st.savedTokensPerTurn} tokens/turn).`,
          );
        } catch (err) {
          return textResult(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      }

      if (action === "pin" || action === "unpin") {
        const target = typeof args.tool === "string" ? args.tool : "";
        if (!target) {
          return textResult(`Error: 'tool' is required for ${action}.`, true);
        }
        try {
          const updated = upstreamManager.setToolPinned(target, action === "pin");
          usageTracker.setHidden(updated.qualifiedName, action === "unpin");
          if (gatewayConnected) {
            gatewayServer.sendToolListChanged().catch(() => {});
          }
          return textResult(
            `${action === "pin" ? "Pinned" : "Unpinned"} \`${updated.qualifiedName}\`. ` +
              `(Note: pinning increases per-turn schema overhead by ~${updated.minifiedSchemaTokens} tokens.)`,
          );
        } catch (err) {
          return textResult(err instanceof Error ? err.message : String(err), true);
        }
      }

      if (action === "usage") {
        const staleDays = typeof args.stale_days === "number" ? args.stale_days : 14;
        const rep = usageTracker.getReport(upstreamManager.getAllTools(), staleDays);
        return textResult(
          [
            `# Tool Usage Analytics (Sessions tracked: ${rep.sessionsCount})`,
            `- **Indexed:** ${rep.totalTools} | **Exposed:** ${rep.exposedCount} | **Unused/stale pinned:** ${rep.unusedPinned.length} (~${rep.reclaimableTokensPerTurn} tok/turn reclaimable)`,
            "",
            "## Top Used Tools",
            ...(rep.topUsed.length > 0
              ? rep.topUsed.map((u) => `  - \`${u.name}\`: ${u.calls} call(s)${u.pinned ? " [pinned]" : ""}`)
              : ["  (no tool calls recorded yet)"]),
            "",
            "## Unused / Stale Pinned Tools",
            ...(rep.unusedPinned.length > 0
              ? rep.unusedPinned.map((u) => `  - \`${u.name}\` [${u.serverName}] (~${u.tokensPerTurn} tok/turn)`)
              : ["  (none — all pinned tools are actively used)"]),
          ].join("\n"),
        );
      }

      if (action === "prune_unused") {
        const staleDays = typeof args.stale_days === "number" ? args.stale_days : 14;
        const apply = args.apply !== false;
        const all = upstreamManager.getAllTools();
        if (!apply) {
          const rep = usageTracker.getReport(all, staleDays);
          return textResult(
            `Dry-run: ${rep.unusedPinned.length} unused pinned tool(s) can be hidden behind discover_tools to reclaim ~${rep.reclaimableTokensPerTurn} tokens/turn: ${rep.unusedPinned.map((u) => u.name).join(", ") || "none"}.`,
          );
        }
        const pruned = usageTracker.pruneUnused(all, { staleDays });
        if (pruned.pruned.length > 0 && gatewayConnected) {
          gatewayServer.sendToolListChanged().catch(() => {});
        }
        return textResult(
          pruned.pruned.length > 0
            ? `Hid ${pruned.pruned.length} unused pinned tool(s) behind discover_tools (reclaimed ~${pruned.reclaimedTokensPerTurn} tokens/turn): ${pruned.pruned.join(", ")}`
            : "No unused pinned tools to hide.",
        );
      }

      const st = getStats();
      const prefixHash = computePrefixHash({ tools: getExposedTools() });
      if (action === "servers") {
        const srvLines = st.servers.map((s) => {
          const errNote = s.lastError ? ` — ${s.lastError}` : "";
          return `- **${s.name}**: ${s.status} (${s.toolCount} tools)${errNote}`;
        });
        return textResult(
          `# Upstream Servers (${st.servers.length})\n\n${srvLines.join("\n") || "(none configured)"}`,
        );
      }

      if (action === "savings") {
        return textResult(
          [
            `# Token Saver Gateway — Savings Report`,
            `- **Raw catalog cost/turn:** ~${st.rawCatalogTokensPerTurn} tokens (${st.totalIndexedTools} tools)`,
            `- **Active gateway cost/turn:** ~${st.exposedTokensPerTurn} tokens (${st.exposedToolsCount} exposed tools; 5 gateway meta-tools ~${gatewayToolsTokens} tokens)`,
            `- **Saved per turn:** ~${st.savedTokensPerTurn} tokens (**${st.reductionPercent}** schema reduction)`,
            `- **Stable prefix hash:** \`${prefixHash}\``,
            `- **Upstream tool executions:** ${st.upstreamCallsCount}`,
            `- **Estimated cumulative session savings:** ~${st.cumulativeTokensSavedEstimate} tokens`,
          ].join("\n"),
        );
      }

      // Default: summary
      const srvSummary = st.servers
        .map((s) => `${s.name}:${s.status}(${s.toolCount})`)
        .join(", ");
      return textResult(
        [
          `# Gateway Status [mode=${st.mode}]`,
          `- Tools: ${st.totalIndexedTools} indexed | ${st.exposedToolsCount} exposed | ${st.hiddenToolsCount} gated`,
          `- Schema savings: ~${st.savedTokensPerTurn} tokens/turn (${st.reductionPercent} reduction) | Prefix hash: \`${prefixHash}\``,
          `- Servers: ${srvSummary || "none (local tools only)"}`,
        ].join("\n"),
      );
    }

    // 6. Direct call to a local built-in tool (exposed in hybrid/dynamic modes)
    if (localToolNames.has(name)) {
      const localIndexed = upstreamManager.resolveTool(name).tool;
      if (localIndexed && !isToolInScope(localIndexed)) {
        return textResult(
          `[Scope Denied] Tool "${name}" is outside the active subagent scope.`,
          true,
        );
      }
      usageTracker.recordCall(name);
      if (localIndexed) localIndexed.usageCount += 1;
      const res = await localClient.callTool({ name, arguments: args });
      return res as CallToolResult;
    }

    // 7. Direct call to a pinned/promoted upstream tool
    const resolved = upstreamManager.resolveTool(name);
    if (resolved.tool && resolved.tool.pinned && isToolInScope(resolved.tool)) {
      try {
        return await executeResolvedTool(resolved.tool, args);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(`Error calling "${resolved.tool.qualifiedName}": ${msg}`, true);
      }
    }

    throw new McpError(
      ErrorCode.MethodNotFound,
      `Tool "${name}" is not directly exposed. Use discover_tools + call_upstream_tool.`,
    );
  });

  // Track connection state cleanly
  const origConnect = gatewayServer.connect.bind(gatewayServer);
  gatewayServer.connect = async (transport) => {
    await origConnect(transport);
    gatewayConnected = true;
  };

  return {
    server: gatewayServer,
    upstreamManager,
    index,
    getStats,
    close: async () => {
      gatewayConnected = false;
      await Promise.allSettled([
        gatewayServer.close(),
        localClient.close(),
        localMcp.close(),
        upstreamManager.closeAll(),
      ]);
    },
  };
}

export async function startProxyServer(config: ProxyConfig): Promise<GatewayHandle> {
  const handle = await createGatewayServer(config);
  const transport = new StdioServerTransport();
  await handle.server.connect(transport);

  const stats = handle.getStats();
  console.error(
    `[token-saver-proxy] Running in ${stats.mode} mode: ${stats.totalIndexedTools} tools indexed, ` +
      `${stats.exposedToolsCount} exposed (saving ~${stats.savedTokensPerTurn} tokens/turn, ${stats.reductionPercent})`,
  );

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return handle;
}
