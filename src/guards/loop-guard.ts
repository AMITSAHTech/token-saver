/**
 * LoopGuard — Duplicate Tool Call Detector, Error Classifier & Circuit Breaker
 * (ISSUE-19, ISSUE-20, ISSUE-21).
 *
 * Prevents wasted tokens from:
 * 1. Blind retries: calling the exact same tool+args after it failed with no
 *    intervening code/state mutation (`mutationEpoch`).
 * 2. Redundant identical reads: re-reading the same unmodified file repeatedly.
 * 3. Micro-patch spirals: tripping a per-tool/target circuit breaker after N
 *    consecutive non-transient failures.
 */

import crypto from "node:crypto";
import { sortObjectKeys } from "../proxy/sanitizer.js";

export type ErrorCategory =
  | "transient"
  | "missing_resource"
  | "syntax_or_type"
  | "permission_or_auth"
  | "test_or_build_failure"
  | "unknown";

export interface ClassifiedError {
  category: ErrorCategory;
  summary: string;
  recoveryHint: string;
  retryableWithoutEdit: boolean;
}

export interface CallLedgerEntry {
  signature: string;
  toolName: string;
  target?: string;
  lastEpoch: number;
  lastStatus: "ok" | "error";
  failCountSameEpoch: number;
  successCountSameEpoch: number;
  lastErrorCategory?: ErrorCategory;
  lastErrorSummary?: string;
  lastTimestamp: number;
}

export interface LoopGuardState {
  mutationEpoch: number;
  entries: Record<string, CallLedgerEntry>;
  consecutiveFailuresByTool: Record<string, number>;
  blockedCount: number;
  tokensSavedEstimate: number;
}

export interface LoopGuardConfig {
  /** Max identical failures allowed at the same mutationEpoch before blocking (default: 1 — i.e. 2nd identical failure is blocked) */
  maxIdenticalFailuresSameEpoch: number;
  /** Max identical successful read-only calls allowed at the same mutationEpoch before warning/blocking (default: 2) */
  maxIdenticalReadsSameEpoch: number;
  /** Consecutive semantic failures for the same tool before tripping the circuit breaker (default: 5) */
  circuitBreakerThreshold: number;
}

export interface LoopCheckDecision {
  allowed: boolean;
  reason?: string;
  blockType?: "duplicate_failed_call" | "redundant_read" | "circuit_breaker";
  signature: string;
  estimatedTokensSaved: number;
}

const MUTATING_TOOL_RE =
  /^(write_file|edit_file|replace_file_content|multi_replace_file_content|create_file|delete_file|write|edit|multiedit|notebook_edit|git_commit|apply_patch)$/i;

const READ_ONLY_TOOL_RE =
  /^(read_file|view_file|smart_read|batch_read|project_map|summarize_dir|symbol_lookup|search_code|grep_search|find_by_name|list_dir|read|glob|grep|discover_tools|get_tool_schema)$/i;

const SHELL_TOOL_RE = /^(run_command|bash|shell|exec|terminal|command)$/i;

export function isMutatingTool(toolName: string, args?: Record<string, unknown>): boolean {
  if (MUTATING_TOOL_RE.test(toolName)) return true;
  if (SHELL_TOOL_RE.test(toolName) && args) {
    const cmd = String(args.CommandLine ?? args.command ?? args.cmd ?? "").trim();
    // Read-only shell inspections shouldn't reset failure locks on tests
    if (/^(ls|dir|cat|head|tail|pwd|git\s+(status|log|diff|branch)|echo|which|where)\b/i.test(cmd)) {
      return false;
    }
    // Common test/build runners don't mutate source files themselves
    if (/^(npm\s+test|npx\s+vitest|vitest|jest|pytest|cargo\s+test|go\s+test|npm\s+run\s+(test|build|lint)|tsc)\b/i.test(cmd)) {
      return false;
    }
    return cmd.length > 0;
  }
  return false;
}

export function isReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOL_RE.test(toolName);
}

function extractTarget(args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined;
  for (const k of ["path", "Path", "file_path", "filePath", "TargetFile", "CommandLine", "command", "query", "symbol", "tool"]) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 120);
  }
  return undefined;
}

/**
 * Deterministic signature for (toolName, args) independent of key ordering.
 */
export function computeCallSignature(toolName: string, args?: Record<string, unknown>): string {
  const normalized = sortObjectKeys(args ?? {});
  const hash = crypto
    .createHash("sha256")
    .update(`${toolName}:${JSON.stringify(normalized)}`)
    .digest("hex")
    .slice(0, 16);
  return `${toolName}:${hash}`;
}

/**
 * Classify an error string into an actionable category (ISSUE-20).
 */
export function classifyError(errorText: string): ClassifiedError {
  const clean = errorText.replace(/\s+/g, " ").trim();
  const summary = clean.slice(0, 180);

  if (/\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|429|502|503|504|rate\s*limit|timed?\s*out|temporarily unavailable)\b/i.test(clean)) {
    return {
      category: "transient",
      summary,
      recoveryHint: "Transient network/service fault. Wait briefly or check service health before retrying.",
      retryableWithoutEdit: true,
    };
  }

  if (/\b(EACCES|EPERM|401|403|unauthorized|forbidden|permission denied|authentication failed|invalid api key)\b/i.test(clean)) {
    return {
      category: "permission_or_auth",
      summary,
      recoveryHint: "Permission or authentication failure. Retrying identical args will fail; check credentials/permissions or ask the user.",
      retryableWithoutEdit: false,
    };
  }

  if (/\b(ENOENT|file not found|no such file|cannot find module|does not exist|404|not found)\b/i.test(clean)) {
    return {
      category: "missing_resource",
      summary,
      recoveryHint: "Target path or symbol does not exist. Use `project_map` or `search_code` to locate the real path before retrying.",
      retryableWithoutEdit: false,
    };
  }

  if (/\b(SyntaxError|TypeError|ReferenceError|IndentationError|TS\d{4}|ParseError|Unexpected token|Cannot read properties)\b/i.test(clean)) {
    return {
      category: "syntax_or_type",
      summary,
      recoveryHint: "Code/type/syntax error. Inspect the exact failing line and symbol definition with `smart_read` / `symbol_lookup` before editing.",
      retryableWithoutEdit: false,
    };
  }

  if (/\b(FAIL|AssertionError|ERR!|exit status [1-9]|exit code [1-9]|npm error|Command failed)\b/i.test(clean)) {
    return {
      category: "test_or_build_failure",
      summary,
      recoveryHint: "Test or build failed. Isolate the single failing test/file instead of re-running blindly.",
      retryableWithoutEdit: false,
    };
  }

  return {
    category: "unknown",
    summary,
    recoveryHint: "Operation failed. Inspect the error details and change parameters or approach before retrying.",
    retryableWithoutEdit: false,
  };
}

export function createInitialLoopGuardState(): LoopGuardState {
  return {
    mutationEpoch: 0,
    entries: {},
    consecutiveFailuresByTool: {},
    blockedCount: 0,
    tokensSavedEstimate: 0,
  };
}

export class LoopGuard {
  private state: LoopGuardState;
  private config: LoopGuardConfig;

  constructor(
    initialState?: LoopGuardState,
    config: Partial<LoopGuardConfig> = {},
  ) {
    this.state = initialState ?? createInitialLoopGuardState();
    this.config = {
      maxIdenticalFailuresSameEpoch: config.maxIdenticalFailuresSameEpoch ?? 1,
      maxIdenticalReadsSameEpoch: config.maxIdenticalReadsSameEpoch ?? 2,
      circuitBreakerThreshold: config.circuitBreakerThreshold ?? 5,
    };
  }

  getState(): LoopGuardState {
    return this.state;
  }

  reset(): void {
    this.state = createInitialLoopGuardState();
  }

  /**
   * Check whether a tool call should proceed or be blocked as a wasteful duplicate / loop.
   */
  checkBeforeCall(toolName: string, args?: Record<string, unknown>): LoopCheckDecision {
    const signature = computeCallSignature(toolName, args);
    const entry = this.state.entries[signature];
    const consecFailures = this.state.consecutiveFailuresByTool[toolName] ?? 0;

    // 1. Circuit breaker check (across epochs for consecutive failures of same tool)
    if (consecFailures >= this.config.circuitBreakerThreshold) {
      const saved = 1200;
      this.state.blockedCount += 1;
      this.state.tokensSavedEstimate += saved;
      return {
        allowed: false,
        blockType: "circuit_breaker",
        signature,
        estimatedTokensSaved: saved,
        reason:
          `[Token Saver Circuit Breaker] "${toolName}" failed ${consecFailures} times consecutively without a passing run. ` +
          `Halting further retries to stop token burn. Re-read the failing symbol with \`smart_read\`/\`symbol_lookup\`, try a different strategy, or call \`loop_guard(action="reset")\` once root cause is addressed.`,
      };
    }

    if (!entry) {
      return { allowed: true, signature, estimatedTokensSaved: 0 };
    }

    const sameEpoch = entry.lastEpoch === this.state.mutationEpoch;

    // 2. Identical failed call at the exact same workspace mutationEpoch
    if (
      sameEpoch &&
      entry.lastStatus === "error" &&
      entry.failCountSameEpoch >= this.config.maxIdenticalFailuresSameEpoch
    ) {
      const cat = entry.lastErrorCategory ?? "unknown";
      // Allow 1 extra retry for transient faults; block semantic/missing/permission blind retries
      const allowedFailCap =
        cat === "transient"
          ? this.config.maxIdenticalFailuresSameEpoch + 1
          : this.config.maxIdenticalFailuresSameEpoch;

      if (entry.failCountSameEpoch >= allowedFailCap) {
        const saved = 800;
        this.state.blockedCount += 1;
        this.state.tokensSavedEstimate += saved;
        const hint = entry.lastErrorSummary
          ? ` Last error (${cat}): ${entry.lastErrorSummary}`
          : "";
        return {
          allowed: false,
          blockType: "duplicate_failed_call",
          signature,
          estimatedTokensSaved: saved,
          reason:
            `[Token Saver Loop Guard] Blocked duplicate failed call to "${toolName}"` +
            `${entry.target ? ` (${entry.target})` : ""}: failed ${entry.failCountSameEpoch}x with identical arguments and no intervening file changes.${hint} Change your approach or arguments instead of retrying blindly.`,
        };
      }
    }

    // 3. Redundant identical read-only calls at the same mutationEpoch
    if (
      sameEpoch &&
      isReadOnlyTool(toolName) &&
      entry.lastStatus === "ok" &&
      entry.successCountSameEpoch >= this.config.maxIdenticalReadsSameEpoch
    ) {
      const saved = 1000;
      this.state.blockedCount += 1;
      this.state.tokensSavedEstimate += saved;
      return {
        allowed: false,
        blockType: "redundant_read",
        signature,
        estimatedTokensSaved: saved,
        reason:
          `[Token Saver Loop Guard] Blocked redundant call to "${toolName}"` +
          `${entry.target ? ` (${entry.target})` : ""}: already succeeded ${entry.successCountSameEpoch}x with identical arguments and no file mutations since. Reuse the earlier result from context or \`token_cache\`.`,
      };
    }

    return { allowed: true, signature, estimatedTokensSaved: 0 };
  }

  /**
   * Record the outcome of a completed tool call and update mutationEpoch / circuit state.
   */
  recordResult(params: {
    toolName: string;
    args?: Record<string, unknown>;
    isError: boolean;
    errorText?: string;
  }): { classifiedError?: ClassifiedError; mutatedEpoch: boolean } {
    const { toolName, args, isError, errorText } = params;
    const signature = computeCallSignature(toolName, args);
    const prev = this.state.entries[signature];
    const sameEpoch = prev?.lastEpoch === this.state.mutationEpoch;

    let classifiedError: ClassifiedError | undefined;

    if (isError) {
      classifiedError = classifyError(errorText || "Tool call failed");
      this.state.entries[signature] = {
        signature,
        toolName,
        target: extractTarget(args),
        lastEpoch: this.state.mutationEpoch,
        lastStatus: "error",
        failCountSameEpoch: (sameEpoch ? prev.failCountSameEpoch : 0) + 1,
        successCountSameEpoch: sameEpoch ? prev.successCountSameEpoch : 0,
        lastErrorCategory: classifiedError.category,
        lastErrorSummary: classifiedError.summary,
        lastTimestamp: Date.now(),
      };

      // Transient faults do not trip the semantic micro-patch circuit breaker
      if (classifiedError.category !== "transient") {
        this.state.consecutiveFailuresByTool[toolName] =
          (this.state.consecutiveFailuresByTool[toolName] ?? 0) + 1;
      }
      return { classifiedError, mutatedEpoch: false };
    }

    // Success -> reset consecutive failure streak for this tool
    this.state.consecutiveFailuresByTool[toolName] = 0;

    this.state.entries[signature] = {
      signature,
      toolName,
      target: extractTarget(args),
      lastEpoch: this.state.mutationEpoch,
      lastStatus: "ok",
      failCountSameEpoch: 0,
      successCountSameEpoch: (sameEpoch ? prev.successCountSameEpoch : 0) + 1,
      lastTimestamp: Date.now(),
    };

    const mutatedEpoch = isMutatingTool(toolName, args);
    if (mutatedEpoch) {
      this.state.mutationEpoch += 1;
    }

    return { mutatedEpoch };
  }
}
