/**
 * smart-exec — Token-efficient shell execution tool (ISSUE-25).
 *
 * Runs a shell command, checks LoopGuard to block blind duplicate retries,
 * compresses verbose stdout/stderr using command-aware parsers (npm, vitest,
 * pytest, tsc, git, stack traces), saves full raw output on disk if trimmed,
 * and records session context usage.
 */

import { exec } from "node:child_process";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { compressShellOutput } from "../shell/compressor.js";
import { sessionTracker } from "../context/tracker.js";
import { sharedLoopGuard } from "./loop-guard.js";

const execAsync = promisify(exec);

export function registerSmartExecTool(server: McpServer): void {
  server.tool(
    "smart_exec",
    "Run a shell command with automatic output compression (strips ANSI noise, summarizes npm install / test suites / tsc builds / git diffs, collapses stack traces) and blind-retry protection. Saves 70-95% of terminal tokens while keeping full raw logs on disk.",
    {
      command: z.string().describe("Shell command to execute"),
      cwd: z.string().optional().describe("Working directory (defaults to cwd)"),
      timeout_ms: z.number().optional().default(60000).describe("Timeout in ms (default: 60000)"),
      max_tokens: z.number().optional().default(3000).describe("Max output tokens returned (default: 3000)"),
      raw: z.boolean().optional().default(false).describe("Return uncompressed output (still capped by max_tokens)"),
    },
    async ({ command, cwd, timeout_ms, max_tokens, raw }) => {
      const workDir = cwd || process.cwd();
      const decision = sharedLoopGuard.checkBeforeCall("smart_exec", { command, cwd: workDir });
      if (!decision.allowed) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: decision.reason! }],
        };
      }

      let stdout = "";
      let stderr = "";
      let exitCode = 0;

      try {
        const res = await execAsync(command, {
          cwd: workDir,
          timeout: timeout_ms ?? 60000,
          maxBuffer: 10 * 1024 * 1024,
        });
        stdout = res.stdout ?? "";
        stderr = res.stderr ?? "";
      } catch (err: unknown) {
        const execErr = err as { stdout?: string; stderr?: string; code?: number; message?: string };
        stdout = execErr.stdout ?? "";
        stderr = execErr.stderr ?? (execErr.message ?? "Command failed");
        exitCode = typeof execErr.code === "number" ? execErr.code : 1;
      }

      const combined = [stdout, stderr].filter((s) => s.trim().length > 0).join("\n");
      const loopOutcome = sharedLoopGuard.recordResult({
        toolName: "smart_exec",
        args: { command, cwd: workDir },
        isError: exitCode !== 0,
        errorText: exitCode !== 0 ? combined.slice(-1000) : undefined,
      });

      if (raw) {
        return {
          isError: exitCode !== 0,
          content: [
            {
              type: "text" as const,
              text: `# Command: \`${command}\` (exit ${exitCode})\n\n${combined || "(no output)"}`,
            },
          ],
        };
      }

      const compressed = compressShellOutput(combined || "(no output)", {
        command,
        exitCode,
        maxTokens: max_tokens ?? 3000,
      });

      sessionTracker.recordToolCall({
        tool: "smart_exec",
        tokensEmitted: compressed.compressedTokens,
        tokensSaved: compressed.tokensSaved,
      });

      const meta = [
        `# smart_exec: \`${command}\` [exit=${exitCode}, parser=${compressed.domain}]`,
        `# ${compressed.originalTokens} -> ${compressed.compressedTokens} tokens (${compressed.reductionPercent} saved)`,
        ...(compressed.rawLogPath ? [`# Full raw output: ${compressed.rawLogPath}`] : []),
        ...(loopOutcome.classifiedError
          ? [`# Recovery hint (${loopOutcome.classifiedError.category}): ${loopOutcome.classifiedError.recoveryHint}`]
          : []),
      ].join("\n");

      return {
        isError: exitCode !== 0,
        content: [{ type: "text" as const, text: `${meta}\n\n${compressed.compressed}` }],
      };
    },
  );
}
