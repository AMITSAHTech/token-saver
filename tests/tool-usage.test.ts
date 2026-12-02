import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { ToolUsageTracker } from "../src/proxy/usage-tracker.js";
import { createGatewayServer } from "../src/proxy/gateway.js";
import { ProxyConfigSchema, type IndexedTool } from "../src/proxy/types.js";

function makePinnedTool(name: string, tokens = 250): IndexedTool {
  return {
    qualifiedName: name,
    serverName: "mock",
    originalName: name,
    isBuiltin: false,
    rawDescription: "Mock tool",
    description: "Mock tool",
    securityWarnings: [],
    inputSchema: { type: "object", properties: {} },
    compactSignature: `${name}()`,
    minifiedSchema: { type: "object", properties: {} },
    rawSchemaTokens: tokens,
    compactTokens: 10,
    minifiedSchemaTokens: tokens,
    category: "mock",
    keywords: [name],
    usageCount: 0,
    pinned: true,
  };
}

describe("Tool Usage Tracking & Auto-Prune Unused (ISSUE-09)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("persists usage counts across sessions and prunes unused pinned tools", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-usage-"));
    tempDirs.push(tmpDir);
    const usageFile = path.join(tmpDir, "tool-usage.json");

    // Session 1: use tool_a, ignore tool_b and tool_c
    const t1 = new ToolUsageTracker(usageFile);
    expect(t1.getSessionsCount()).toBe(1);
    t1.recordCall("tool_a");
    t1.recordCall("tool_a");

    // Session 2: hydrate new tool instances from disk
    const t2 = new ToolUsageTracker(usageFile);
    expect(t2.getSessionsCount()).toBe(2);
    const tools = [makePinnedTool("tool_a", 200), makePinnedTool("tool_b", 300), makePinnedTool("tool_c", 250)];
    t2.hydrateTools(tools, 0);

    expect(tools[0].usageCount).toBe(2);
    expect(tools[1].usageCount).toBe(0);

    const report = t2.getReport(tools);
    expect(report.topUsed[0]).toEqual({ name: "tool_a", calls: 2, pinned: true });
    expect(report.unusedPinned.map((u) => u.name)).toEqual(["tool_b", "tool_c"]);
    expect(report.reclaimableTokensPerTurn).toBe(550);

    // Prune unused pinned tools
    const pruned = t2.pruneUnused(tools);
    expect(pruned.pruned).toEqual(["tool_b", "tool_c"]);
    expect(pruned.reclaimedTokensPerTurn).toBe(550);
    expect(tools[0].pinned).toBe(true);
    expect(tools[1].pinned).toBe(false);
    expect(tools[2].pinned).toBe(false);

    // Session 3 with autoHideUnusedAfterSessions=3 remembers hidden state
    const t3 = new ToolUsageTracker(usageFile);
    const toolsS3 = [makePinnedTool("tool_a", 200), makePinnedTool("tool_b", 300)];
    const hidden = t3.hydrateTools(toolsS3, 3);
    expect(hidden).toContain("tool_b");
    expect(toolsS3[0].pinned).toBe(true);
    expect(toolsS3[1].pinned).toBe(false);
  });

  it("tracks usage and prunes unused pinned tools end-to-end in the MCP gateway", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-gw-usage-"));
    tempDirs.push(tmpDir);

    const mockSrv = new McpServer({ name: "mock-crm", version: "1.0.0" });
    mockSrv.registerTool("used_tool", { description: "Used", inputSchema: { id: z.string() } }, async ({ id }) => ({
      content: [{ type: "text", text: `ok:${id}` }],
    }));
    mockSrv.registerTool("unused_tool", { description: "Never called", inputSchema: { x: z.string() } }, async ({ x }) => ({
      content: [{ type: "text", text: x }],
    }));

    const cfg = ProxyConfigSchema.parse({
      mode: "hybrid",
      pinBuiltins: false,
      pinnedTools: ["crm__used_tool", "crm__unused_tool"],
      usageTrackingPath: path.join(tmpDir, "usage.json"),
      catalogCachePath: path.join(tmpDir, "catalog.json"),
      upstreamServers: { crm: { type: "stdio", command: "mock" } },
    });

    const gw = await createGatewayServer(cfg, {
      transportFactory: async () => {
        const [cT, sT] = InMemoryTransport.createLinkedPair();
        await mockSrv.connect(sT);
        return cT;
      },
    });
    cleanups.push(() => gw.close());

    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "usage-test", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([gw.server.connect(sT), client.connect(cT)]);
    cleanups.push(() => client.close());

    // Execute crm__used_tool
    await client.callTool({ name: "crm__used_tool", arguments: { id: "42" } });

    // Inspect usage report
    const usageResp = await client.callTool({ name: "tool_catalog_status", arguments: { action: "usage" } });
    const usageText = (usageResp.content[0] as { text: string }).text;
    expect(usageText).toContain("crm__used_tool`: 1 call(s)");
    expect(usageText).toContain("crm__unused_tool");

    // Prune unused pinned tools -> removes crm__unused_tool from tools/list, keeps crm__used_tool
    const pruneResp = await client.callTool({
      name: "tool_catalog_status",
      arguments: { action: "prune_unused", apply: true },
    });
    expect((pruneResp.content[0] as { text: string }).text).toContain("crm__unused_tool");

    const listedAfter = await client.listTools();
    const names = listedAfter.tools.map((t) => t.name);
    expect(names).toContain("crm__used_tool");
    expect(names).not.toContain("crm__unused_tool");

    // Hidden tool is still discoverable via discover_tools!
    const disc = await client.callTool({ name: "discover_tools", arguments: { query: "unused_tool" } });
    expect((disc.content[0] as { text: string }).text).toContain("crm__unused_tool");
  });
});
