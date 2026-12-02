/**
 * smart-test — Targeted Single-Test Runner with Dependency Impact & Delta Mode (ISSUE-23).
 */

import { exec } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  computeTestDelta,
  resolveTargetedTestRun,
  type TestFramework,
} from "../shell/test-runner.js";
import { compressShellOutput } from "../shell/compressor.js";
import { sessionTracker } from "../context/tracker.js";
import { sharedLoopGuard } from "./loop-guard.js";

const execAsync = promisify(exec);

export function registerSmartTestTool(server: McpServer): void {
  server.tool(
    "smart_test",
    "Run only targeted/impacted tests instead of the full suite. Auto-detects framework (vitest, jest, pytest, go, cargo, flutter), resolves impacted test files from changed files + DependencyGraph, supports single-test filtering (-t/-k), compresses passing noise, and computes failure deltas vs the previous run.",
    {
      directory: z.string().optional().describe("Project root directory (defaults to cwd)"),
      test_files: z.array(z.string()).optional().describe("Explicit test file(s) to run"),
      test_name: z.string().optional().describe("Single test name/pattern filter (-t / -k / -run)"),
      changed_files: z.array(z.string()).optional().describe("Changed source files to auto-resolve impacted tests (defaults to git status)"),
      framework: z.enum(["vitest", "jest", "pytest", "go", "cargo", "flutter", "node_test", "unknown"]).optional().describe("Override detected test framework"),
      all: z.boolean().optional().default(false).describe("Force full test suite run"),
      delta: z.boolean().optional().default(true).describe("Include NEW / RESOLVED / UNCHANGED failure delta vs previous run"),
      dry_run: z.boolean().optional().default(false).describe("Preview resolved command & target test files without executing"),
      max_tokens: z.number().optional().default(2500).describe("Max output tokens (default: 2500)"),
    },
    async ({
      directory,
      test_files,
      test_name,
      changed_files,
      framework,
      all,
      delta,
      dry_run,
      max_tokens,
    }) => {
      const rootDir = path.resolve(directory || process.cwd());
      const plan = await resolveTargetedTestRun(rootDir, {
        framework: framework as TestFramework | undefined,
        testFiles: test_files,
        changedFiles: changed_files,
        testName: test_name,
        runAll: all ?? false,
      });

      if (dry_run) {
        return {
          content: [
            {
              type: "text" as const,
              text: [
                `# Smart Test Plan [framework=${plan.framework}]`,
                `- **Reason:** ${plan.reason}`,
                `- **Command:** \`${plan.command}\``,
                `- **Target files (${plan.testFiles.length}):** ${plan.testFiles.join(", ") || "(full suite)"}`,
              ].join("\n"),
            },
          ],
        };
      }

      const loopDecision = sharedLoopGuard.checkBeforeCall("smart_test", {
        command: plan.command,
        rootDir,
      });
      if (!loopDecision.allowed) {
        return { isError: true, content: [{ type: "text" as const, text: loopDecision.reason! }] };
      }

      let stdout = "";
      let stderr = "";
      let exitCode = 0;

      try {
        const res = await execAsync(plan.command, {
          cwd: rootDir,
          timeout: 120_000,
          maxBuffer: 10 * 1024 * 1024,
        });
        stdout = res.stdout ?? "";
        stderr = res.stderr ?? "";
      } catch (err: unknown) {
        const execErr = err as { stdout?: string; stderr?: string; code?: number; message?: string };
        stdout = execErr.stdout ?? "";
        stderr = execErr.stderr ?? (execErr.message ?? "Test execution failed");
        exitCode = typeof execErr.code === "number" ? execErr.code : 1;
      }

      const combined = [stdout, stderr].filter((s) => s.trim().length > 0).join("\n");
      sharedLoopGuard.recordResult({
        toolName: "smart_test",
        args: { command: plan.command, rootDir },
        isError: exitCode !== 0,
        errorText: exitCode !== 0 ? combined.slice(-1000) : undefined,
      });

      const compressed = compressShellOutput(combined || "(no output)", {
        command: plan.command,
        exitCode,
        domain: "test_runner",
        maxTokens: max_tokens ?? 2500,
      });

      const deltaLines: string[] = [];
      if (delta !== false) {
        const d = computeTestDelta(rootDir, combined, exitCode);
        if (d.hasPrevious) {
          deltaLines.push(
            `# Delta vs previous run: +${d.newFailures.length} new | ✅ ${d.resolvedFailures.length} resolved | ${d.unchangedFailures.length} unchanged`,
          );
          if (d.newFailures.length > 0) {
            deltaLines.push(`# NEW failures: ${d.newFailures.slice(0, 5).join(" | ")}`);
          }
          if (d.resolvedFailures.length > 0) {
            deltaLines.push(`# RESOLVED: ${d.resolvedFailures.slice(0, 5).join(" | ")}`);
          }
        }
      }

      sessionTracker.recordToolCall({
        tool: "smart_test",
        tokensEmitted: compressed.compressedTokens,
        tokensSaved: compressed.tokensSaved,
      });

      const header = [
        `# smart_test: \`${plan.command}\` [exit=${exitCode}, framework=${plan.framework}]`,
        `# ${plan.reason} | ${compressed.originalTokens} -> ${compressed.compressedTokens} tokens (${compressed.reductionPercent} saved)`,
        ...deltaLines,
        ...(compressed.rawLogPath ? [`# Full raw log: ${compressed.rawLogPath}`] : []),
      ].join("\n");

      return {
        isError: exitCode !== 0,
        content: [{ type: "text" as const, text: `${header}\n\n${compressed.compressed}` }],
      };
    },
  );
}
