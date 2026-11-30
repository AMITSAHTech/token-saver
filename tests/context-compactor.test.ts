import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  analyzeTranscript,
  compactTranscript,
  loadLatestCheckpoint,
  saveCheckpoint,
} from "../src/context/compactor.js";
import { sessionTracker } from "../src/context/tracker.js";
import { guardTextOutput } from "../src/utils/output-guard.js";
import { cacheGet } from "../src/utils/cache.js";

function buildBloatedJsonlTranscript(): string {
  const bigFileContent = Array.from({ length: 120 }, (_, i) => `const line_${i} = "auth logic ${i}";`).join("\n");
  const bigTestLog = Array.from({ length: 150 }, (_, i) => `PASS tests/unit_${i}.test.ts`).join("\n") +
    "\nFAIL tests/auth.test.ts\nTypeError: Cannot read properties of undefined (reading 'token')";

  const lines = [
    JSON.stringify({ role: "user", content: "Fix the failing auth token validation bug and add unit tests." }),
    JSON.stringify({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Let me think through every possible edge case for 500 words... ".repeat(20) },
        { type: "tool_use", name: "read_file", input: { path: "src/auth.ts" } },
      ],
    }),
    JSON.stringify({ role: "tool", toolName: "read_file", args: { path: "src/auth.ts" }, output: bigFileContent }),
    JSON.stringify({ role: "tool", toolName: "read_file", args: { path: "src/auth.ts" }, output: bigFileContent }),
    JSON.stringify({ role: "tool", toolName: "run_command", args: { CommandLine: "npm test" }, output: bigTestLog, isError: true }),
    JSON.stringify({ role: "tool", toolName: "edit_file", args: { path: "src/auth.ts" }, output: "Edited src/auth.ts cleanly." }),
    JSON.stringify({ role: "assistant", content: "Applied the null check in src/auth.ts and verified the test passes." }),
    JSON.stringify({ role: "user", content: "Now check src/session.ts as well." }),
  ];

  return lines.join("\n");
}

describe("Context Compactor & Budget Tracker", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    sessionTracker.reset();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("analyzes JSONL transcripts for thinking waste, duplicate reads, and oversized outputs", () => {
    const raw = buildBloatedJsonlTranscript();
    const analysis = analyzeTranscript(raw);

    expect(analysis.format).toBe("jsonl");
    expect(analysis.duplicateReadCount).toBe(1);
    expect(analysis.breakdown.thinkingTokens).toBeGreaterThan(100);
    expect(analysis.oversizedToolOutputs.length).toBeGreaterThanOrEqual(2);
    expect(analysis.filesModified).toContain("src/auth.ts");
  });

  it("compacts bloated JSONL transcripts while preserving goals, modified files, errors, and recent turns", () => {
    const raw = buildBloatedJsonlTranscript();
    const res = compactTranscript(raw, {
      targetTokens: 900,
      preserveRecentTurns: 3,
      title: "Auth Bug Fix",
    });

    expect(res.wasCompacted).toBe(true);
    expect(res.compactedTokens).toBeLessThanOrEqual(900);
    expect(res.tokensSaved).toBeGreaterThan(1000);
    expect(res.goals[0]).toContain("Fix the failing auth token validation bug");
    expect(res.filesModified).toContain("src/auth.ts");
    expect(res.compactedMarkdown).toContain("superseded read_file(src/auth.ts)");
    expect(res.compactedMarkdown).toContain("Now check src/session.ts as well.");
  });

  it("respects thresholdTokens and skips compaction when below threshold", () => {
    const shortConv = JSON.stringify([
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello!" },
    ]);
    const res = compactTranscript(shortConv, { thresholdTokens: 5000 });
    expect(res.wasCompacted).toBe(false);
    expect(res.tokensSaved).toBe(0);
  });

  it("saves and resumes checkpoints cleanly on disk", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-ckpt-"));
    tempDirs.push(tmpDir);

    const saved = saveCheckpoint("# Goal\n- Ship v0.2", { cwd: tmpDir, id: "task-1" });
    expect(fs.existsSync(saved.path)).toBe(true);

    const loaded = loadLatestCheckpoint(tmpDir);
    expect(loaded).not.toBeNull();
    expect(loaded!.content).toContain("Ship v0.2");
  });

  it("guards oversized text output and spills full payload to token_cache", () => {
    const huge = Array.from({ length: 300 }, (_, i) => `line_${i}: ${"a".repeat(30)}`).join("\n");
    const guarded = guardTextOutput(huge, "test_tool", 250);

    expect(guarded.wasCapped).toBe(true);
    expect(guarded.finalTokens).toBeLessThan(guarded.originalTokens);
    expect(guarded.cacheKey).toBeDefined();
    expect(cacheGet(guarded.cacheKey!)?.data).toBe(huge);
  });

  it("tracks session context pressure transitions accurately", () => {
    sessionTracker.configure({ windowTokens: 10_000, warnRatio: 0.6, compactRatio: 0.8, baseSystemTokens: 2_000 });
    expect(sessionTracker.getSnapshot().pressure).toBe("healthy");

    sessionTracker.recordToolCall({ tool: "smart_read", tokensEmitted: 4_500, filePath: "a.ts" });
    expect(sessionTracker.getSnapshot().pressure).toBe("warning");

    sessionTracker.recordToolCall({ tool: "batch_read", tokensEmitted: 2_000, filePath: "b.ts" });
    expect(sessionTracker.getSnapshot().pressure).toBe("critical");

    sessionTracker.markCompacted(1_000);
    expect(sessionTracker.getSnapshot().pressure).toBe("healthy");
    expect(sessionTracker.getSnapshot().compactionCount).toBe(1);
  });
});
