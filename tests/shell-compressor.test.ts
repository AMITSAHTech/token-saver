import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compressShellOutput,
  compressStackTrace,
  stripTerminalNoise,
} from "../src/shell/compressor.js";
import {
  processHookPayload,
  shouldInterceptShellCommand,
} from "../src/hooks/lifecycle-hook.js";

describe("Shell Output Interceptor & Compressor", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("strips ANSI escape codes and carriage-return progress spinner noise", () => {
    const noisy = "\x1b[32mDownloading...\x1b[0m\r\x1b[32mDownloaded 100%\x1b[0m\nDone!";
    expect(stripTerminalNoise(noisy)).toBe("Downloaded 100%\nDone!");
  });

  it("compresses verbose npm install output into a compact summary and saves raw log", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-shell-npm-"));
    tempDirs.push(tmpDir);

    const npmNoise = [
      ...Array.from({ length: 80 }, (_, i) => `npm warn deprecated pkg-${i}@1.0.0: use newer`),
      "added 242 packages, and audited 243 packages in 8s",
      "found 0 vulnerabilities",
    ].join("\n");

    const res = compressShellOutput(npmNoise, {
      command: "npm install",
      exitCode: 0,
      rawLogDir: tmpDir,
    });

    expect(res.domain).toBe("package_install");
    expect(res.compressed).toContain("Package operation OK");
    expect(res.compressed).toContain("added 242 packages");
    expect(res.compressedTokens).toBeLessThan(res.originalTokens * 0.25);
    expect(res.rawLogPath && fs.existsSync(res.rawLogPath)).toBe(true);
  });

  it("extracts only failing tests and summaries from verbose test runner output", () => {
    const vitestLog = [
      ...Array.from({ length: 60 }, (_, i) => ` ✓ tests/unit_${i}.test.ts (3 tests) 4ms`),
      " ❯ tests/auth.test.ts > Auth > rejects expired token",
      "AssertionError: expected 200 to be 401",
      "    at Object.<anonymous> (src/auth.ts:42:10)",
      "    at Module._compile (node:internal/modules/cjs/loader:1358:14)",
      "    at Module._extensions..js (node:internal/modules/cjs/loader:1416:10)",
      "    at Module.load (node:internal/modules/cjs/loader:1208:32)",
      "    at Function._load (node:internal/modules/cjs/loader:1024:12)",
      " Test Files  1 failed | 60 passed (61)",
      "      Tests  1 failed | 180 passed (181)",
    ].join("\n");

    const res = compressShellOutput(vitestLog, {
      command: "npx vitest run",
      exitCode: 1,
    });

    expect(res.domain).toBe("test_runner");
    expect(res.compressed).toContain("Tests FAILED");
    expect(res.compressed).toContain("AssertionError: expected 200 to be 401");
    expect(res.compressed).not.toContain("tests/unit_10.test.ts");
    expect(res.compressed).toContain("middle frames collapsed");
  });

  it("extracts deduplicated compiler diagnostics for tsc/build failures", () => {
    const tscOut = [
      "src/a.ts(10,5): error TS2322: Type 'number' is not assignable to type 'string'.",
      "src/a.ts(10,5): error TS2322: Type 'number' is not assignable to type 'string'.",
      "src/b.ts(22,12): error TS2304: Cannot find name 'foo'.",
    ].join("\n");

    const res = compressShellOutput(tscOut, { command: "tsc --noEmit", exitCode: 2 });
    expect(res.domain).toBe("build_lint");
    expect(res.compressed).toContain("Build/Lint Diagnostics (2)");
    expect(res.compressed).toContain("TS2322");
    expect(res.compressed).toContain("TS2304");
  });

  it("collapses deep Node and Python stack traces to top 3 + bottom 1 frames", () => {
    const trace = [
      "TypeError: bad input",
      "    at fn1 (a.ts:1:1)",
      "    at fn2 (b.ts:2:2)",
      "    at fn3 (c.ts:3:3)",
      "    at fn4 (d.ts:4:4)",
      "    at fn5 (e.ts:5:5)",
      "    at fn6 (f.ts:6:6)",
    ].join("\n");

    const collapsed = compressStackTrace(trace);
    expect(collapsed).toContain("at fn1");
    expect(collapsed).toContain("at fn3");
    expect(collapsed).toContain("2 middle frames collapsed");
    expect(collapsed).toContain("at fn6");
    expect(collapsed).not.toContain("at fn4");
  });

  it("intercepts noisy shell commands via PreToolUse overwrite while skipping daemons and dev servers", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-hook-shell-"));
    tempDirs.push(tmpDir);
    const stateDir = path.join(tmpDir, "state");

    expect(shouldInterceptShellCommand("run_command", { CommandLine: "npm run dev", IsDaemon: true })).toBeNull();
    expect(shouldInterceptShellCommand("run_command", { CommandLine: "npx vitest --watch" })).toBeNull();
    expect(shouldInterceptShellCommand("run_command", { CommandLine: "npm test && tsc" })).not.toBeNull();

    const hookRes = processHookPayload(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-shell",
        toolCall: {
          name: "run_command",
          args: { CommandLine: "npm test" },
        },
      },
      { stateDir, interceptShell: true },
    );

    expect(hookRes.decision).toBe("allow");
    const overwrite = hookRes.overwrite as Record<string, string>;
    expect(overwrite.CommandLine).toContain("exec --b64");
    const b64Part = overwrite.CommandLine.split("--b64 ")[1];
    expect(Buffer.from(b64Part, "base64").toString("utf-8")).toBe("npm test");
  });
});
