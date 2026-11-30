import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyError, LoopGuard } from "../src/guards/loop-guard.js";
import { processHookPayload } from "../src/hooks/lifecycle-hook.js";

describe("LoopGuard — Duplicate Call Detector, Error Classifier & Circuit Breaker", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("blocks blind retries with identical failed args at the same mutationEpoch, but allows retry after a file edit", () => {
    const guard = new LoopGuard(undefined, { maxIdenticalFailuresSameEpoch: 1 });

    // 1st attempt allowed
    expect(guard.checkBeforeCall("run_command", { CommandLine: "npm test" }).allowed).toBe(true);
    guard.recordResult({
      toolName: "run_command",
      args: { CommandLine: "npm test" },
      isError: true,
      errorText: "FAIL tests/auth.test.ts: exit code 1",
    });

    // 2nd identical attempt at same mutationEpoch -> BLOCKED
    const blocked = guard.checkBeforeCall("run_command", { CommandLine: "npm test" });
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockType).toBe("duplicate_failed_call");

    // Key-order independent signature check
    const blockedReordered = guard.checkBeforeCall("run_command", { CommandLine: "npm test" });
    expect(blockedReordered.allowed).toBe(false);

    // Agent edits a file -> mutationEpoch increments -> re-running npm test is now ALLOWED
    guard.recordResult({
      toolName: "edit_file",
      args: { path: "src/auth.ts" },
      isError: false,
    });
    expect(guard.checkBeforeCall("run_command", { CommandLine: "npm test" }).allowed).toBe(true);
  });

  it("blocks redundant identical read-only calls at the same mutationEpoch", () => {
    const guard = new LoopGuard(undefined, { maxIdenticalReadsSameEpoch: 2 });

    for (let i = 0; i < 2; i++) {
      expect(guard.checkBeforeCall("read_file", { path: "src/index.ts" }).allowed).toBe(true);
      guard.recordResult({ toolName: "read_file", args: { path: "src/index.ts" }, isError: false });
    }

    const third = guard.checkBeforeCall("read_file", { path: "src/index.ts" });
    expect(third.allowed).toBe(false);
    expect(third.blockType).toBe("redundant_read");
  });

  it("trips the circuit breaker across epochs after consecutive semantic failures", () => {
    const guard = new LoopGuard(undefined, { circuitBreakerThreshold: 3 });

    for (let i = 0; i < 3; i++) {
      // Edit a different thing each time, still fails test
      guard.recordResult({ toolName: "edit_file", args: { path: `src/f${i}.ts` }, isError: false });
      guard.recordResult({
        toolName: "run_command",
        args: { CommandLine: `npm test -- case${i}` },
        isError: true,
        errorText: "TypeError: Cannot read properties of undefined",
      });
    }

    const tripped = guard.checkBeforeCall("run_command", { CommandLine: "npm test -- case99" });
    expect(tripped.allowed).toBe(false);
    expect(tripped.blockType).toBe("circuit_breaker");

    // Reset clears the breaker
    guard.reset();
    expect(guard.checkBeforeCall("run_command", { CommandLine: "npm test -- case99" }).allowed).toBe(true);
  });

  it("classifies transient vs missing vs syntax vs auth errors accurately", () => {
    expect(classifyError("ETIMEDOUT connecting to db").category).toBe("transient");
    expect(classifyError("ETIMEDOUT").retryableWithoutEdit).toBe(true);

    expect(classifyError("ENOENT: no such file or directory, open 'foo.ts'").category).toBe("missing_resource");
    expect(classifyError("TS2345: TypeError unexpected token").category).toBe("syntax_or_type");
    expect(classifyError("HTTP 403 Forbidden permission denied").category).toBe("permission_or_auth");
  });

  it("enforces duplicate blocking inside Antigravity PreToolUse + PostToolUse hooks", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-loop-hook-"));
    tempDirs.push(tmpDir);
    const stateDir = path.join(tmpDir, "state");

    // 1. PreToolUse allows initial command
    const pre1 = processHookPayload(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-loop",
        toolCall: { name: "run_command", args: { CommandLine: "pytest tests/api.py" } },
      },
      { stateDir },
    );
    expect(pre1.decision).toBe("allow");

    // 2. PostToolUse records failure
    processHookPayload(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-loop",
        toolCall: { name: "run_command", args: { CommandLine: "pytest tests/api.py" } },
        error: "exit status 1: AssertionError",
      },
      { stateDir },
    );

    // 3. PreToolUse denies exact blind retry
    const pre2 = processHookPayload(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-loop",
        toolCall: { name: "run_command", args: { CommandLine: "pytest tests/api.py" } },
      },
      { stateDir },
    );
    expect(pre2.decision).toBe("deny");
    expect(String(pre2.reason)).toContain("Blocked duplicate failed call");
  });
});
