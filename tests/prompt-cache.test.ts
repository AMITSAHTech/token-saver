import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditPromptCache,
  auditWorkspaceForCaching,
  CacheHitMonitor,
  optimizePromptPayload,
} from "../src/cache/prompt-optimizer.js";

describe("Prompt Cache Optimizer, Stabilizer & Hit Monitor", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("audits dynamic timestamps, UUIDs, turn counters, and unsorted tools in prompt prefixes", () => {
    const report = auditPromptCache({
      system: [
        "You are an expert software engineer.",
        "Current time: 2026-12-01T01:54:22+05:30",
        "Session ID: 550e8400-e29b-41d4-a716-446655440000",
        "Step 4 of 12",
      ].join("\n"),
      tools: [
        { name: "z_tool", inputSchema: { z: 1, a: 2 } },
        { name: "a_tool", inputSchema: { type: "object" } },
      ],
    });

    const codes = report.issues.map((i) => i.code);
    expect(codes).toContain("dynamic_timestamp_in_prefix");
    expect(codes).toContain("dynamic_uuid_in_prefix");
    expect(codes).toContain("dynamic_counter_in_prefix");
    expect(codes).toContain("unsorted_tools");
    expect(codes).toContain("unsorted_schema_keys");
    expect(report.score).toBeLessThan(30);
  });

  it("isolates dynamic lines to the user suffix, sorts tools, and adds Anthropic cache_control breakpoints", () => {
    const longStaticRule = "Always verify unit tests and keep diffs minimal. ".repeat(140);
    const res = optimizePromptPayload(
      {
        system: `${longStaticRule}\nCurrent time: 2026-12-01T01:54:22Z\nSession: 550e8400-e29b-41d4-a716-446655440000`,
        tools: [
          { name: "zeta", description: "Z tool", inputSchema: { b: 1, a: 2 } },
          { name: "alpha", description: "A tool", inputSchema: { type: "object" } },
        ],
        messages: [
          { role: "user", content: "First question" },
          { role: "assistant", content: "First answer" },
          { role: "user", content: "Fix auth.ts" },
        ],
      },
      { provider: "anthropic", anthropicTtl: "1h", minCacheTokens: 500 },
    );

    expect(res.extractedDynamicLines).toHaveLength(2);
    expect(res.toolsReordered).toBe(true);
    expect(res.breakpointsAdded).toBe(3);

    const optTools = res.optimized.tools!;
    expect(optTools.map((t) => t.name)).toEqual(["alpha", "zeta"]);
    expect(optTools[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    const sysBlocks = res.optimized.system as unknown as Array<{ text: string; cache_control?: unknown }>;
    expect(sysBlocks[0].text).not.toContain("2026-12-01");
    expect(sysBlocks[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

    const lastUser = res.optimized.messages![2];
    expect(String(lastUser.content)).toContain("[Dynamic Session Context]");
    expect(String(lastUser.content)).toContain("Fix auth.ts");
  });

  it("tracks cache hit rates and detects prefix invalidation spikes", () => {
    const monitor = new CacheHitMonitor();
    monitor.recordTurn({ inputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 10_000, prefixHash: "abc123" });
    const hit = monitor.recordTurn({ inputTokens: 10_500, cacheReadTokens: 9_800, prefixHash: "abc123" });
    expect(hit.missReason).toBeUndefined();

    const miss = monitor.recordTurn({ inputTokens: 11_000, cacheReadTokens: 0, prefixHash: "def456" });
    expect(miss.missReason).toContain("Prefix hash changed");

    const summary = monitor.getSummary();
    expect(summary.turnsTracked).toBe(3);
    expect(summary.prefixBreakCount).toBe(1);
    expect(parseFloat(summary.cacheHitRatePercent)).toBeGreaterThan(25);
  });

  it("audits workspace rule files and MCP configs", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-cache-audit-"));
    tempDirs.push(tmpDir);

    fs.writeFileSync(
      path.join(tmpDir, "AGENTS.md"),
      "# Rules\nGenerated on 2026-12-01\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { zeta: {}, alpha: {} } }),
      "utf-8",
    );

    const audit = auditWorkspaceForCaching(tmpDir);
    expect(audit.filesScanned).toContain("AGENTS.md");
    expect(audit.filesScanned).toContain(".mcp.json");
    expect(audit.findings).toHaveLength(2);
    expect(audit.overallScore).toBeLessThan(100);
  });
});
