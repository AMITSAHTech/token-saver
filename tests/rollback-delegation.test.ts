import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  autoRollbackIfTripped,
  captureGoodStateSnapshot,
  listSnapshots,
  rollbackToSnapshot,
} from "../src/guards/rollback.js";
import {
  compressSubagentReturn,
  deduplicatePollHistory,
  optimizePollingSchedule,
  optimizeSubagentBrief,
} from "../src/subagent/delegation-optimizer.js";
import { createLocalMcpServer } from "../src/index.js";

describe("Rollback (ISSUE-24) & Subagent Delegation Suite (ISSUE-32, 33, 35)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "token-saver-rb-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("snapshots good state, previews dry-run, restores modified files, removes post-snapshot files, and supports autoRollbackIfTripped (ISSUE-24)", () => {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    const target = path.join(tmpDir, "src", "auth.ts");
    const extra = path.join(tmpDir, "src", "temp.ts");
    fs.writeFileSync(target, "export const v = 1;\n", "utf-8");

    const snap = captureGoodStateSnapshot(tmpDir, {
      label: "green-tests",
      files: ["src/auth.ts", "src/temp.ts"],
    });
    expect(snap.label).toBe("green-tests");
    expect(snap.fileCount).toBe(2);
    expect(listSnapshots(tmpDir)).toHaveLength(1);

    // Simulate broken patch piling
    fs.writeFileSync(target, "export const v = BROKEN;\n", "utf-8");
    fs.writeFileSync(extra, "should be removed on rollback", "utf-8");

    const preview = rollbackToSnapshot(tmpDir, { snapshotId: snap.id, dryRun: true });
    expect(preview.success).toBe(true);
    expect(preview.restoredFiles).toEqual(["src/auth.ts", "src/temp.ts"]);
    expect(fs.readFileSync(target, "utf-8")).toContain("BROKEN");

    // Below threshold -> null; at threshold -> restores cleanly
    expect(autoRollbackIfTripped(tmpDir, 2, { failureThreshold: 3 })).toBeNull();
    const rolled = autoRollbackIfTripped(tmpDir, 3, { failureThreshold: 3, snapshotId: snap.id });
    expect(rolled?.success).toBe(true);
    expect(fs.readFileSync(target, "utf-8")).toBe("export const v = 1;\n");
    expect(fs.existsSync(extra)).toBe(false);
  });

  it("compresses parent->child brief by stripping filler, deduplicating lines, and collapsing long code dumps (ISSUE-32)", () => {
    const hugeDump = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const rawBrief = [
      "Please make sure to inspect src/auth.ts for token expiration logic.",
      "As mentioned earlier, do not change public signatures.",
      "Do not change public signatures.",
      "```ts",
      hugeDump,
      "```",
    ].join("\n");

    const res = optimizeSubagentBrief(rawBrief, {
      role: "explorer",
      targetFiles: ["src/auth.ts"],
      replyBudgetTokens: 250,
    });

    expect(res.strippedFillerCount).toBeGreaterThanOrEqual(2);
    expect(res.collapsedCodeBlocks).toBe(1);
    expect(res.deduplicatedLines).toBe(1);
    expect(res.tokensSaved).toBeGreaterThan(20);
    expect(res.optimizedBrief).toContain("Output contract (explorer): <= 250 tokens");
  });

  it("compresses verbose subagent output into status + files + checks + errors + summary (ISSUE-33)", () => {
    const verboseReturn = [
      "Let me carefully examine all the files step by step...",
      "Ran vitest on tests/smart-test.test.ts",
      "at Runner.run (node_modules/vitest/dist/chunk.js:10:5)",
      "at AsyncFunction (node_modules/vitest/dist/chunk.js:20:5)",
      ...Array.from({ length: 20 }, (_, i) => `- Checked helper detail #${i} in src/subagent/tool-scope.ts and verified behavior`),
      "- Updated src/subagent/tool-scope.ts and tests/subagent-scope.test.ts cleanly.",
      "Test Files 18 passed (18), Tests 72 passed (72)",
    ].join("\n");

    const res = compressSubagentReturn(verboseReturn, { label: "worker-1", maxTokens: 200 });
    expect(res.status).toBe("completed");
    expect(res.compressedTokens).toBeLessThanOrEqual(210);
    expect(res.tokensSaved).toBeGreaterThan(80);
    expect(res.cacheKey).toBeDefined();
    expect(res.compressed).toContain("src/subagent/tool-scope.ts");
    expect(res.compressed).toContain("72 passed");
  });

  it("optimizes background polling with exponential backoff, event switch, and poll-log dedup (ISSUE-35)", () => {
    expect(optimizePollingSchedule({ isTerminal: true }).action).toBe("stop");
    expect(optimizePollingSchedule({ supportsEvents: true, unchangedCount: 2 }).action).toBe("switch_to_event");

    const backoff = optimizePollingSchedule({
      pollCount: 4,
      unchangedCount: 3,
      currentIntervalMs: 5000,
    });
    expect(backoff.action).toBe("backoff");
    expect(backoff.nextIntervalMs).toBeGreaterThan(15000);
    expect(backoff.estimatedTokensSavedVsNaive).toBeGreaterThanOrEqual(1000);

    const hist = deduplicatePollHistory([
      "status: running (10%)",
      "status: running (10%)",
      "status: running (10%)",
      "status: completed (100%)",
    ]);
    expect(hist.transitions).toHaveLength(2);
    expect(hist.suppressedPolls).toBe(2);
  });

  it("exposes snapshot/rollback on loop_guard and brief/return/poll actions on subagent_scope via MCP", async () => {
    const server = createLocalMcpServer({ scope: { allow: ["loop_guard", "subagent_scope"] } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-mcp", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const target = path.join(tmpDir, "file.txt");
      fs.writeFileSync(target, "good-v1", "utf-8");

      const snapRes = await client.callTool({
        name: "loop_guard",
        arguments: { action: "snapshot", directory: tmpDir, files: ["file.txt"], label: "v1" },
      });
      expect((snapRes.content[0] as { text: string }).text).toContain("Saved good-state snapshot");

      fs.writeFileSync(target, "bad-v2", "utf-8");
      const rbRes = await client.callTool({
        name: "loop_guard",
        arguments: { action: "rollback", directory: tmpDir },
      });
      expect((rbRes.content[0] as { text: string }).text).toContain("Rolled back 1 file(s)");
      expect(fs.readFileSync(target, "utf-8")).toBe("good-v1");

      const pollRes = await client.callTool({
        name: "subagent_scope",
        arguments: {
          action: "optimize_poll",
          unchanged_count: 2,
          poll_outputs: ["queued", "queued", "running"],
        },
      });
      const pollText = (pollRes.content[0] as { text: string }).text;
      expect(pollText).toContain("[backoff]");
      expect(pollText).toContain("1 unchanged polls collapsed");
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
