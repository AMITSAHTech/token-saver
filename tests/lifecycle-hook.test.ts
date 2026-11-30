import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installAntigravityHooks, processHookPayload } from "../src/hooks/lifecycle-hook.js";
import { saveCheckpoint } from "../src/context/compactor.js";

describe("Autonomous Lifecycle Hook (Antigravity / Claude)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("returns {} quickly when transcript is below threshold, then auto-checkpoints and enforces cooldown", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-hook-"));
    tempDirs.push(tmpDir);
    const stateDir = path.join(tmpDir, "state");
    const transcriptPath = path.join(tmpDir, "transcript.jsonl");

    // 1. Small transcript -> zero output overhead
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({ role: "user", content: "Hello" }) + "\n",
      "utf-8",
    );
    const smallRes = processHookPayload(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-1",
        transcriptPath,
        cwd: tmpDir,
        invocationNum: 1,
      },
      { windowTokens: 2000, warnRatio: 0.6, compactRatio: 0.8, stateDir },
    );
    expect(smallRes).toEqual({});

    // 2. Grow transcript past warning threshold (60% of 2000 = 1200 tokens)
    const bigLines = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({ role: "tool", toolName: "read_file", args: { path: "src/app.ts" }, output: `line_${i}: ${"x".repeat(120)}` }),
    ).join("\n");
    fs.writeFileSync(transcriptPath, bigLines, "utf-8");

    const warnRes = processHookPayload(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-1",
        transcriptPath,
        cwd: tmpDir,
        invocationNum: 3,
      },
      { windowTokens: 2000, warnRatio: 0.5, compactRatio: 0.95, cooldownInvocations: 8, stateDir },
    );
    expect(warnRes.injectSteps).toBeDefined();
    const warnMsg = (warnRes.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]
      .systemMessage.systemMessage;
    expect(warnMsg).toContain("Token Saver");
    expect(fs.existsSync(path.join(tmpDir, ".token-saver", "checkpoints", "auto-conv-1.md"))).toBe(true);

    // 3. Cooldown prevents immediate repeat spam at same severity level
    const cooledDownRes = processHookPayload(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-1",
        transcriptPath,
        cwd: tmpDir,
        invocationNum: 4,
      },
      { windowTokens: 2000, warnRatio: 0.5, compactRatio: 0.95, cooldownInvocations: 8, stateDir },
    );
    expect(cooledDownRes).toEqual({});
  });

  it("announces recent workspace checkpoint on SessionStart", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-hook-start-"));
    tempDirs.push(tmpDir);

    saveCheckpoint("# Checkpoint\n- Continue API refactor", { cwd: tmpDir, id: "latest-work" });

    const startRes = processHookPayload({
      hookEventName: "SessionStart",
      conversationId: "conv-2",
      cwd: tmpDir,
    });

    expect(startRes.injectSteps).toBeDefined();
    const msg = (startRes.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]
      .systemMessage.systemMessage;
    expect(msg).toContain("context_compact(action=\"resume\")");
  });

  it("installs Antigravity hooks.json cleanly preserving existing entries", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-install-hooks-"));
    tempDirs.push(tmpDir);
    const hooksPath = path.join(tmpDir, ".agents", "hooks.json");

    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    fs.writeFileSync(hooksPath, JSON.stringify({ "existing-hook": { enabled: true } }), "utf-8");

    const installed = installAntigravityHooks({
      hooksPath,
      windowTokens: 200_000,
      warnRatio: 0.6,
      compactRatio: 0.75,
    });

    expect(installed.events).toEqual(["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse"]);
    const saved = JSON.parse(fs.readFileSync(hooksPath, "utf-8"));
    expect(saved["existing-hook"]).toEqual({ enabled: true });
    expect(saved["token-saver-context-guard"].enabled).toBe(true);
    expect(saved["token-saver-context-guard"].PreInvocation[0].command).toContain("hook");
  });
});
