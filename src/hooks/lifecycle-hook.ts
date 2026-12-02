/**
 * Autonomous Lifecycle Hook Handler for Antigravity & Claude Code (ISSUE-13).
 *
 * Designed for ultra-low overhead:
 * - Fast byte-size pre-check skips parsing when transcript is well below threshold
 * - Cooldown state per conversation prevents repeated spam
 * - Automatically saves resumable handoff checkpoints when context crosses threshold
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { compactTranscript, loadLatestCheckpoint, saveCheckpoint } from "../context/compactor.js";
import { isProjectContextStale } from "../context/project-context.js";
import { WorkspaceScratchpad } from "../context/scratchpad.js";
import { estimateTokens } from "../utils/tokens.js";
import {
  createInitialLoopGuardState,
  LoopGuard,
  type LoopGuardState,
} from "../guards/loop-guard.js";
import {
  FileFingerprintTracker,
  hashFileOnDisk,
  type FileReadRecord,
} from "../utils/file-fingerprint.js";

export interface HookPayload {
  hookEventName?: string;
  conversationId?: string;
  transcriptPath?: string;
  cwd?: string;
  workspacePaths?: string[];
  invocationNum?: number;
  lastUserInput?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  error?: string;
}

export interface HookOptions {
  windowTokens?: number;
  warnRatio?: number;
  compactRatio?: number;
  cooldownInvocations?: number;
  stateDir?: string;
  /** Rewrite noisy shell commands (npm install/test, tsc, pytest, git diff/log) through `token-saver exec` */
  interceptShell?: boolean;
  /** Override path to cli.js for shell wrapping */
  cliPath?: string;
}

interface ConversationHookState {
  lastAlertedLevel?: "warning" | "critical";
  lastAlertInvocation?: number;
  lastCheckpointPath?: string;
  toolCallCount: number;
  errorCount: number;
  loopGuard?: LoopGuardState;
  fileFingerprints?: Record<string, FileReadRecord>;
}

function getDefaultStateDir(): string {
  return path.join(os.homedir(), ".token-saver", "hooks-state");
}

function loadHookState(stateDir: string, conversationId: string): ConversationHookState {
  const safeId = conversationId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const p = path.join(stateDir, `${safeId}.json`);
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, "utf-8")) as ConversationHookState;
    }
  } catch {
    // ignore corrupt state
  }
  return { toolCallCount: 0, errorCount: 0 };
}

function saveHookState(stateDir: string, conversationId: string, state: ConversationHookState): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const safeId = conversationId.replace(/[^a-zA-Z0-9._-]/g, "_");
    fs.writeFileSync(path.join(stateDir, `${safeId}.json`), JSON.stringify(state), "utf-8");
  } catch {
    // non-fatal
  }
}

const SHELL_TOOL_NAME_RE = /^(run_command|bash|shell|exec|terminal|command)$/i;
const NOISY_CMD_RE =
  /^\s*(npm|pnpm|yarn|bun|pip|pip3|uv|cargo|go|vitest|npx\s+vitest|jest|pytest|tsc|eslint|ruff|mypy|git\s+(diff|log|status|pull|push)|docker\s+(build|pull))\b/i;
const INTERACTIVE_OR_DAEMON_RE =
  /(\btoken-saver\s+exec\b|\b(watch|dev|serve|start|vim|nvim|nano|less|more|top|htop|ssh)\b|--watch\b|-w\b|\btail\s+-f\b)/i;

export function buildWrappedShellCommand(
  rawCommand: string,
  cliPath?: string,
): string {
  const cliJs =
    cliPath ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
  const b64 = Buffer.from(rawCommand, "utf-8").toString("base64");
  return `"${process.execPath}" "${cliJs}" exec --b64 ${b64}`;
}

export function shouldInterceptShellCommand(
  toolName: string,
  args?: Record<string, unknown>,
): { cmdKey: string; rawCommand: string } | null {
  if (!SHELL_TOOL_NAME_RE.test(toolName) || !args) return null;
  if (args.IsDaemon === true || args.isDaemon === true) return null;

  for (const key of ["CommandLine", "command", "cmd"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      const cmd = val.trim();
      if (INTERACTIVE_OR_DAEMON_RE.test(cmd)) return null;
      if (NOISY_CMD_RE.test(cmd)) {
        return { cmdKey: key, rawCommand: cmd };
      }
      return null;
    }
  }
  return null;
}

const READ_FILE_TOOL_RE = /^(read_file|view_file|smart_read|Read)$/i;

function extractHookReadTarget(
  args?: Record<string, unknown>,
): { filePath: string; sliceKey: string } | null {
  if (!args) return null;
  let filePath: string | undefined;
  for (const k of ["path", "Path", "file_path", "filePath", "AbsolutePath"]) {
    if (typeof args[k] === "string" && (args[k] as string).trim()) {
      filePath = (args[k] as string).trim();
      break;
    }
  }
  if (!filePath) return null;
  const start = args.StartLine ?? args.start_line ?? args.offset;
  const end = args.EndLine ?? args.end_line ?? args.limit;
  const sliceKey = start || end ? `range:${start ?? 1}-${end ?? "end"}` : "full";
  return { filePath, sliceKey };
}

/**
 * Process a single hook payload and return the JSON response expected by the harness.
 */
export function processHookPayload(
  payload: HookPayload,
  options: HookOptions = {},
): Record<string, unknown> {
  const event = payload.hookEventName ?? "";
  const convId = payload.conversationId || "default";
  const cwd = payload.cwd || payload.workspacePaths?.[0] || process.cwd();
  const windowTokens = options.windowTokens ?? 200_000;
  const warnRatio = options.warnRatio ?? 0.6;
  const compactRatio = options.compactRatio ?? 0.75;
  const cooldown = options.cooldownInvocations ?? 8;
  const stateDir = options.stateDir ?? getDefaultStateDir();

  if (event === "SessionStart") {
    const hints: string[] = [];
    const ctxStatus = isProjectContextStale(cwd);
    if (ctxStatus.exists) {
      hints.push(
        `[Token Saver] Project context available at ${ctxStatus.contextPath}${ctxStatus.stale ? " (stale — run project_context to refresh)" : ""}. Read it once instead of running multiple ls/manifest reads.`,
      );
    }

    const scratchpadJson = path.join(cwd, ".token-saver", "scratchpad.json");
    if (fs.existsSync(scratchpadJson)) {
      const pad = new WorkspaceScratchpad(cwd);
      if (pad.hasPendingWork()) {
        hints.push(
          `[Token Saver] Active scratchpad has pending tasks/goal at ${pad.getPaths().mdPath}. Call scratchpad(action="read") instead of re-exploring.`,
        );
      }
    }

    const latest = loadLatestCheckpoint(cwd);
    if (latest) {
      try {
        const ageMs = Date.now() - fs.statSync(latest.path).mtimeMs;
        if (ageMs <= 24 * 60 * 60 * 1000) {
          hints.push(
            `[Token Saver] Recent context checkpoint available at ${latest.path}. Call context_compact(action="resume") if continuing prior work.`,
          );
        }
      } catch {
        // ignore stat errors
      }
    }

    if (hints.length > 0) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: hints.join("\n"),
            },
          },
        ],
      };
    }
    return {};
  }

  if (event === "PreToolUse") {
    const toolName = payload.toolCall?.name;
    if (!toolName) return { decision: "allow" };

    const state = loadHookState(stateDir, convId);
    const guard = new LoopGuard(state.loopGuard ?? createInitialLoopGuardState());
    const decision = guard.checkBeforeCall(toolName, payload.toolCall?.args);
    state.loopGuard = guard.getState();

    if (!decision.allowed) {
      saveHookState(stateDir, convId, state);
      return {
        decision: "deny",
        reason: decision.reason,
      };
    }

    // Per-file SHA-256 fingerprint check for redundant re-reads
    if (READ_FILE_TOOL_RE.test(toolName) && payload.toolCall?.args?.force !== true) {
      const target = extractHookReadTarget(payload.toolCall?.args);
      if (target) {
        const absTarget = path.isAbsolute(target.filePath)
          ? target.filePath
          : path.resolve(cwd, target.filePath);
        if (fs.existsSync(absTarget)) {
          const tracker = new FileFingerprintTracker(state.fileFingerprints);
          const diskHash = hashFileOnDisk(absTarget);
          if (diskHash) {
            const check = tracker.check(absTarget, target.sliceKey, fs.readFileSync(absTarget));
            if (check.status === "unchanged_hit") {
              return {
                decision: "deny",
                reason: check.stubMessage,
              };
            }
          }
        }
      }
    }

    if (options.interceptShell) {
      const intercept = shouldInterceptShellCommand(toolName, payload.toolCall?.args);
      if (intercept) {
        return {
          decision: "allow",
          overwrite: {
            [intercept.cmdKey]: buildWrappedShellCommand(intercept.rawCommand, options.cliPath),
          },
        };
      }
    }

    return { decision: "allow" };
  }

  if (event === "PostToolUse") {
    const state = loadHookState(stateDir, convId);
    state.toolCallCount += 1;
    if (payload.error) state.errorCount += 1;

    if (payload.toolCall?.name) {
      const guard = new LoopGuard(state.loopGuard ?? createInitialLoopGuardState());
      guard.recordResult({
        toolName: payload.toolCall.name,
        args: payload.toolCall.args,
        isError: Boolean(payload.error),
        errorText: payload.error,
      });
      state.loopGuard = guard.getState();

      if (!payload.error && READ_FILE_TOOL_RE.test(payload.toolCall.name)) {
        const target = extractHookReadTarget(payload.toolCall.args);
        if (target) {
          const absTarget = path.isAbsolute(target.filePath)
            ? target.filePath
            : path.resolve(cwd, target.filePath);
          const sha = hashFileOnDisk(absTarget);
          if (sha) {
            const tracker = new FileFingerprintTracker(state.fileFingerprints);
            const approxTokens = Math.ceil((fs.statSync(absTarget).size || 0) / 4);
            tracker.record({
              absPath: absTarget,
              sliceKey: target.sliceKey,
              sha256: sha,
              tokensEmitted: approxTokens,
            });
            state.fileFingerprints = tracker.exportRecords();
          }
        }
      }
    }

    saveHookState(stateDir, convId, state);
    return {};
  }

  if (event === "PreInvocation") {
    const transcriptPath = payload.transcriptPath;
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      return {};
    }

    const invNum = payload.invocationNum ?? 0;
    const state = loadHookState(stateDir, convId);

    // Fast byte pre-check: 1 token ≈ 4 chars; JSONL metadata adds ~1.5x overhead.
    // Skip reading file if well below warn threshold.
    const byteThresholdHint = windowTokens * warnRatio * 2.5;
    let fileSize = 0;
    try {
      fileSize = fs.statSync(transcriptPath).size;
    } catch {
      return {};
    }

    if (fileSize < byteThresholdHint) {
      return {};
    }

    let raw = "";
    try {
      raw = fs.readFileSync(transcriptPath, "utf-8");
    } catch {
      return {};
    }

    // Measure normalized conversation tokens cleanly
    const compacted = compactTranscript(raw, {
      targetTokens: 4000,
      preserveRecentTurns: 4,
      title: `Auto-Checkpoint (${convId})`,
    });

    const estTokens = compacted.originalTokens || estimateTokens(raw);
    const ratio = estTokens / Math.max(1, windowTokens);

    if (ratio < warnRatio) {
      return {};
    }

    const level: "warning" | "critical" = ratio >= compactRatio ? "critical" : "warning";
    const lastInv = state.lastAlertInvocation ?? -999;

    // Cooldown check: only re-alert if escalated from warning -> critical OR cooldown elapsed
    const escalated = level === "critical" && state.lastAlertedLevel === "warning";
    if (!escalated && invNum - lastInv < cooldown) {
      return {};
    }

    const saved = saveCheckpoint(compacted.compactedMarkdown, {
      cwd,
      id: `auto-${convId}`,
    });

    state.lastAlertedLevel = level;
    state.lastAlertInvocation = invNum;
    state.lastCheckpointPath = saved.path;
    saveHookState(stateDir, convId, state);

    const pct = (ratio * 100).toFixed(0);
    const prefix = level === "critical" ? "CRITICAL" : "Notice";
    const actionHint =
      level === "critical"
        ? "Recommend running `/compact` or resuming a fresh session from the saved checkpoint."
        : "Checkpoint saved proactively so you can compact cleanly anytime.";

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `[Token Saver ${prefix}] Context at ${pct}% (~${estTokens.toLocaleString()} / ${windowTokens.toLocaleString()} tokens). Auto-compacted snapshot saved to ${saved.path} (~${saved.tokens} tok, ${compacted.reductionPercent} smaller). ${actionHint}`,
          },
        },
      ],
    };
  }

  return {};
}

export interface InstallHooksResult {
  hooksPath: string;
  command: string;
  events: string[];
}

/**
 * Install or update Antigravity `hooks.json` with Token Saver's lifecycle hooks.
 */
export function installAntigravityHooks(options: {
  hooksPath: string;
  windowTokens?: number;
  warnRatio?: number;
  compactRatio?: number;
  interceptShell?: boolean;
  cliPath?: string;
}): InstallHooksResult {
  const cliJs =
    options.cliPath ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js");

  const windowFlag = options.windowTokens ? ` --window ${options.windowTokens}` : "";
  const warnFlag = options.warnRatio ? ` --warn ${options.warnRatio}` : "";
  const compactFlag = options.compactRatio ? ` --compact ${options.compactRatio}` : "";
  const shellFlag = options.interceptShell ? " --intercept-shell" : "";
  const command = `"${process.execPath}" "${cliJs}" hook${windowFlag}${warnFlag}${compactFlag}${shellFlag}`;

  let existing: Record<string, unknown> = {};
  if (fs.existsSync(options.hooksPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(options.hooksPath, "utf-8")) as Record<string, unknown>;
    } catch {
      existing = {};
    }
  }

  existing["token-saver-context-guard"] = {
    enabled: true,
    SessionStart: [{ type: "command", command, timeout: 5 }],
    PreInvocation: [{ type: "command", command, timeout: 10 }],
    PreToolUse: [
      {
        matcher: "*",
        hooks: [{ type: "command", command, timeout: 5 }],
      },
    ],
    PostToolUse: [
      {
        matcher: "*",
        hooks: [{ type: "command", command, timeout: 5 }],
      },
    ],
  };

  fs.mkdirSync(path.dirname(options.hooksPath), { recursive: true });
  fs.writeFileSync(options.hooksPath, JSON.stringify(existing, null, 2), "utf-8");

  return {
    hooksPath: options.hooksPath,
    command,
    events: ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse"],
  };
}
