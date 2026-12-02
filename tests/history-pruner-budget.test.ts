import { describe, it, expect, beforeEach } from "vitest";
import {
  applySlidingWindowWithSticky,
  pruneConversationHistory,
} from "../src/context/history-pruner.js";
import { sessionTracker } from "../src/context/tracker.js";

describe("Context Inflation Trio (ISSUE-15, ISSUE-17, ISSUE-18)", () => {
  const sampleMessages = JSON.stringify([
    {
      role: "user",
      content: "Please fix auth token expiry bug. Constraint: never skip signature checks.",
    },
    {
      role: "assistant",
      content: [{ type: "thinking", thinking: "Very long internal chain of thought...".repeat(20) }],
    },
    {
      role: "tool",
      toolName: "smart_read",
      args: { path: "src/auth.ts" },
      output: "export function verify() { return true; }\n".repeat(40),
    },
    {
      role: "tool",
      toolName: "smart_test",
      output: "FAIL tests/auth.test.ts: AssertionError",
      isError: true,
    },
    {
      role: "tool",
      toolName: "edit_file",
      args: { path: "src/auth.ts" },
      output: "Applied edit to src/auth.ts",
    },
    {
      role: "tool",
      toolName: "search_code",
      args: { query: "verify" },
      output: "match 1\nmatch 2\nmatch 3\n".repeat(25),
    },
    {
      role: "tool",
      toolName: "search_code",
      args: { query: "verifyToken" },
      output: "src/auth.ts:10: export function verifyToken()",
    },
    {
      role: "tool",
      toolName: "smart_test",
      output: "1 passed (1)",
      isError: false,
    },
    {
      role: "user",
      content: "Now summarize what changed",
    },
  ]);

  beforeEach(() => {
    sessionTracker.reset();
  });

  it("prunes superseded file reads, resolved diagnostics, duplicate searches, and old thinking (ISSUE-15)", () => {
    const res = pruneConversationHistory(sampleMessages, {
      preserveRecentTurns: 2,
    });

    expect(res.stats.thinkingStripped).toBe(1);
    expect(res.stats.supersededReadsRemoved).toBe(1);
    expect(res.stats.staleDiagnosticsRemoved).toBe(1);
    expect(res.stats.staleSearchesRemoved).toBe(1);
    expect(res.keptTurnCount).toBeLessThan(res.originalTurnCount);
    expect(res.tokensSaved).toBeGreaterThan(100);
    expect(res.renderedMarkdown).toContain("1 passed (1)");
  });

  it("maintains sliding window with sticky goals, decisions, and touched files (ISSUE-17)", () => {
    const res = applySlidingWindowWithSticky(sampleMessages, {
      windowSize: 2,
      maxTokens: 1500,
    });

    expect(res.windowTurns.length).toBeLessThanOrEqual(2);
    expect(res.goals.length).toBeGreaterThan(0);
    expect(res.stickyDecisions.some((d) => d.includes("never skip signature checks"))).toBe(true);
    expect(res.filesModified).toContain("src/auth.ts");
    expect(res.unresolvedErrors).toEqual([]); // earlier smart_test failure was resolved by green smart_test
    expect(res.combinedMarkdown).toContain("Sticky Context Summary");
    expect(res.combinedMarkdown).toContain("Active Sliding Window");
  });

  it("allocates per-component turn token budget and recommends actions under pressure (ISSUE-18)", () => {
    sessionTracker.configure({ windowTokens: 20_000, warnRatio: 0.6, compactRatio: 0.75, baseSystemTokens: 2000 });
    sessionTracker.recordToolCall({ tool: "smart_read", tokensEmitted: 3000 });

    const healthy = sessionTracker.allocateTurnBudget({ toolSchemaTokens: 1000 });
    expect(healthy.pressure).toBe("healthy");
    expect(healthy.recommendedAction).toBe("proceed");
    expect(healthy.nextTurnToolBudget).toBeGreaterThan(250);

    sessionTracker.recordToolCall({ tool: "batch_read", tokensEmitted: 11_000 });
    const critical = sessionTracker.allocateTurnBudget({ toolSchemaTokens: 1000 });
    expect(critical.pressure).toBe("critical");
    expect(critical.recommendedAction).toBe("compact_window");

    const schemaHeavy = sessionTracker.allocateTurnBudget({ toolSchemaTokens: 6000 });
    expect(schemaHeavy.recommendedAction).toBe("trim_schemas");
  });
});
