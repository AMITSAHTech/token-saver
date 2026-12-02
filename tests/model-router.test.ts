import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { recommendModelRoute } from "../src/subagent/model-router.js";
import { createLocalMcpServer } from "../src/index.js";

describe("Smart Model Routing for Subtasks (ISSUE-34)", () => {
  it("routes simple search/extract/summarize subtasks to economy tier", () => {
    const res = recommendModelRoute({
      task: "Find and list all exported functions, count occurrences, and summarize logs",
      role: "explorer",
      fileCount: 2,
      readOnly: true,
    });
    expect(res.tier).toBe("economy");
    expect(res.complexityScore).toBeLessThan(32);
    expect(res.recommendedModel).toBe("flash_lite");
    expect(res.modelsByProvider.anthropic).toContain("haiku");
    expect(res.costReductionPercent).toBe("~92%");
  });

  it("routes targeted bug fixes & unit test authoring to standard tier", () => {
    const res = recommendModelRoute({
      task: "Implement unit test for parseScopeFromArgsOrEnv and fix edge-case bug",
      role: "coder",
      fileCount: 3,
      provider: "anthropic",
    });
    expect(res.tier).toBe("standard");
    expect(res.recommendedModel).toContain("sonnet");
    expect(res.costReductionPercent).toBe("~75%");
  });

  it("escalates architecture, security, concurrency, or wide-blast-radius tasks to frontier tier", () => {
    const res = recommendModelRoute({
      task: "Debug subtle race condition and authentication vulnerability across distributed architecture",
      fileCount: 14,
      provider: "openai",
    });
    expect(res.tier).toBe("frontier");
    expect(res.complexityScore).toBeGreaterThanOrEqual(65);
    expect(res.recommendedModel).toBe("o3");
  });

  it("exposes model routing via subagent_scope MCP tool (route & recommend actions)", async () => {
    const server = createLocalMcpServer({ scope: { allow: ["subagent_scope"] } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "router-client", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const routeRes = await client.callTool({
        name: "subagent_scope",
        arguments: {
          action: "route",
          task: "Scan directory and extract TODO comments",
          role: "minimal",
          provider: "all",
        },
      });
      const routeText = (routeRes.content[0] as { text: string }).text;
      expect(routeText).toContain("tier=economy");
      expect(routeText).toContain("flash_lite");
      expect(routeText).toContain("claude-haiku-4-5");

      const recRes = await client.callTool({
        name: "subagent_scope",
        arguments: {
          action: "recommend",
          role: "explorer",
          task: "locate config files and outline exported types",
        },
      });
      const recText = (recRes.content[0] as { text: string }).text;
      expect(recText).toContain("Model tier:");
      expect(recText).toContain("economy");
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
