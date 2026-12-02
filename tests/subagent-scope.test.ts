import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import {
  filterToolsByScope,
  isMutatingTool,
  matchToolPattern,
  parseScopeFromArgsOrEnv,
  type ScopableTool,
} from "../src/subagent/tool-scope.js";
import { createLocalMcpServer } from "../src/index.js";
import { createGatewayServer } from "../src/proxy/gateway.js";

const SAMPLE_TOOLS: ScopableTool[] = [
  { name: "smart_read", description: "Read specific file sections or outlines" },
  { name: "search_code", description: "Search repository code with BM25 + AST" },
  { name: "project_map", description: "Generate compact project structure tree" },
  { name: "smart_exec", description: "Execute shell command and compress output" },
  { name: "smart_test", description: "Run targeted unit tests and compute deltas" },
  { name: "scratchpad", description: "External session goals and work ledger" },
  {
    name: "github__get_pull_request",
    qualifiedName: "github__get_pull_request",
    serverName: "github",
    originalName: "get_pull_request",
    description: "Fetch details for a GitHub pull request",
  },
  {
    name: "github__create_pull_request",
    qualifiedName: "github__create_pull_request",
    serverName: "github",
    originalName: "create_pull_request",
    description: "Create a new GitHub pull request",
  },
  {
    name: "postgres__query_rows",
    qualifiedName: "postgres__query_rows",
    serverName: "postgres",
    originalName: "query_rows",
    description: "Run a read-only SQL select query",
  },
  {
    name: "postgres__drop_table",
    qualifiedName: "postgres__drop_table",
    serverName: "postgres",
    originalName: "drop_table",
    description: "Drop a database table",
  },
];

describe("Subagent Tool Scope Filtering (ISSUE-31)", () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it("classifies mutating vs read-safe tools and matches wildcard patterns", () => {
    expect(isMutatingTool({ name: "smart_exec" })).toBe(true);
    expect(isMutatingTool({ name: "github__create_pull_request" })).toBe(true);
    expect(isMutatingTool({ name: "postgres__drop_table" })).toBe(true);
    expect(isMutatingTool({ name: "github__get_pull_request" })).toBe(false);
    expect(isMutatingTool({ name: "smart_read" })).toBe(false);

    expect(matchToolPattern({ name: "github__get_pull_request" }, "github__*")).toBe(true);
    expect(matchToolPattern({ name: "github__get_pull_request" }, "get_pull_request")).toBe(true);
    expect(matchToolPattern({ name: "smart_read" }, "smart_*")).toBe(true);
    expect(matchToolPattern({ name: "smart_read" }, "github__*")).toBe(false);
  });

  it("filters by explorer role + task intent while preserving read-only safety", () => {
    const res = filterToolsByScope(SAMPLE_TOOLS, {
      role: "research",
      task: "inspect github pull request changes",
    });

    const names = res.allowed.map((t) => t.name);
    expect(res.resolvedRole).toBe("explorer");
    expect(res.effectiveReadOnly).toBe(true);
    expect(names).toContain("smart_read");
    expect(names).toContain("project_map");
    expect(names).toContain("github__get_pull_request");
    expect(names).not.toContain("github__create_pull_request");
    expect(names).not.toContain("smart_exec");
    expect(names).not.toContain("postgres__drop_table");
    expect(res.tokensSaved).toBeGreaterThan(0);
    expect(names).toEqual([...names].sort());
  });

  it("enforces deny overrides and maxTools cap", () => {
    const res = filterToolsByScope(SAMPLE_TOOLS, {
      role: "minimal",
      allow: ["postgres__*"],
      deny: ["*drop*", "search_code"],
      maxTools: 2,
    });

    expect(res.allowed.length).toBeLessThanOrEqual(2);
    const names = res.allowed.map((t) => t.name);
    expect(names).not.toContain("postgres__drop_table");
    expect(names).not.toContain("search_code");
  });

  it("parses scope configuration from CLI args and environment variables", () => {
    expect(parseScopeFromArgsOrEnv([], {})).toBeUndefined();

    const fromArgs = parseScopeFromArgsOrEnv([
      "--scope",
      "reviewer",
      "--task=check diffs",
      "--allow-tools",
      "github__get_*,diff_summary",
      "--deny-tools=smart_exec",
      "--read-only",
      "--max-tools",
      "6",
    ], {});
    expect(fromArgs).toEqual({
      role: "reviewer",
      task: "check diffs",
      allow: ["github__get_*", "diff_summary"],
      deny: ["smart_exec"],
      readOnly: true,
      maxTools: 6,
    });

    const fromEnv = parseScopeFromArgsOrEnv([], {
      TOKEN_SAVER_SCOPE: "minimal",
      TOKEN_SAVER_READ_ONLY: "true",
    });
    expect(fromEnv).toEqual({ role: "minimal", readOnly: true });
  });

  it("restricts exposed MCP tools in standalone createLocalMcpServer({ scope })", async () => {
    const server = createLocalMcpServer({ scope: { role: "minimal" } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "scoped-subagent", version: "1.0.0" }, { capabilities: {} });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    cleanups.push(() => client.close(), () => server.close());

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      "scratchpad",
      "search_code",
      "smart_read",
    ]);

    const subagentScopeOnly = createLocalMcpServer({ scope: { allow: ["subagent_scope"] } });
    const [c2t, s2t] = InMemoryTransport.createLinkedPair();
    const c2 = new Client({ name: "coord", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([subagentScopeOnly.connect(s2t), c2.connect(c2t)]);
    cleanups.push(() => c2.close(), () => subagentScopeOnly.close());

    const rec = await c2.callTool({
      name: "subagent_scope",
      arguments: { action: "recommend", role: "tester" },
    });
    const text = (rec.content[0] as { text: string }).text;
    expect(text).toContain("smart_test");
    expect(text).toContain("--scope tester");
  });

  it("enforces subagent scope across gateway listTools, discover_tools, and call_upstream_tool", async () => {
    const mockUpstream = new McpServer({ name: "mock-gh", version: "1.0.0" });
    mockUpstream.tool(
      "get_pull_request",
      "Fetch a GitHub pull request",
      { pr: z.number() },
      async ({ pr }) => ({ content: [{ type: "text" as const, text: `PR #${pr}` }] }),
    );
    mockUpstream.tool(
      "create_pull_request",
      "Create a new GitHub pull request",
      { title: z.string() },
      async ({ title }) => ({ content: [{ type: "text" as const, text: `Created ${title}` }] }),
    );

    const gateway = await createGatewayServer(
      {
        mode: "hybrid",
        pinBuiltins: true,
        pinnedTools: [],
        maxOutputTokens: 4000,
        schemaSanitization: true,
        schemaMinification: true,
        autoHideUnusedAfterSessions: 0,
        scope: {
          role: "explorer",
          task: "fetch github pull request",
        },
        upstreamServers: {
          github: { type: "stdio", command: "mock", enabled: true, timeoutMs: 5000, lazy: false },
        },
      },
      {
        transportFactory: async () => {
          const [clientT, serverT] = InMemoryTransport.createLinkedPair();
          await mockUpstream.connect(serverT);
          cleanups.push(() => mockUpstream.close());
          return clientT;
        },
      },
    );
    cleanups.push(() => gateway.close());

    const [gwClientT, gwServerT] = InMemoryTransport.createLinkedPair();
    const agent = new Client({ name: "subagent", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([gateway.server.connect(gwServerT), agent.connect(gwClientT)]);
    cleanups.push(() => agent.close());

    // 1. Pinned list omits out-of-scope mutating tools like smart_exec / smart_test
    const listed = await agent.listTools();
    const exposedNames = listed.tools.map((t) => t.name);
    expect(exposedNames).toContain("discover_tools");
    expect(exposedNames).toContain("smart_read");
    expect(exposedNames).not.toContain("smart_exec");
    expect(exposedNames).not.toContain("smart_test");

    // 2. discover_tools finds github__get_pull_request but hides github__create_pull_request
    const disc = await agent.callTool({
      name: "discover_tools",
      arguments: { query: "pull request" },
    });
    const discText = (disc.content[0] as { text: string }).text;
    expect(discText).toContain("github__get_pull_request");
    expect(discText).not.toContain("github__create_pull_request");

    // 3. call_upstream_tool allows scoped read tool and denies out-of-scope write tool
    const ok = await agent.callTool({
      name: "call_upstream_tool",
      arguments: { tool: "github__get_pull_request", arguments: { pr: 42 } },
    });
    expect(ok.isError).toBeFalsy();
    expect((ok.content[0] as { text: string }).text).toContain("PR #42");

    const blocked = await agent.callTool({
      name: "call_upstream_tool",
      arguments: { tool: "github__create_pull_request", arguments: { title: "hack" } },
    });
    expect(blocked.isError).toBe(true);
    expect((blocked.content[0] as { text: string }).text).toContain("Scope Denied");
  });
});
