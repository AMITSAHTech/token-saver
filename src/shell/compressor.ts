/**
 * Smart Shell Output & Stack-Trace Compression Engine
 * (ISSUE-25, ISSUE-22, ISSUE-27, ISSUE-28, ISSUE-30).
 *
 * Strips ANSI/progress noise, parses package managers, test suites,
 * compilers/linters, git outputs, and multi-language stack traces,
 * preserving full raw logs on disk when truncated.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { estimateTokens } from "../utils/tokens.js";
import { looksLikeJsonPayload, pruneJsonText } from "../utils/json-pruner.js";

export type ShellDomain =
  | "auto"
  | "package_install"
  | "test_runner"
  | "build_lint"
  | "git"
  | "stack_trace"
  | "json"
  | "errors_only"
  | "dedup"
  | "head_tail";

export interface CompressShellOptions {
  command?: string;
  exitCode?: number;
  domain?: ShellDomain;
  maxLines?: number;
  maxTokens?: number;
  rawLogDir?: string;
}

export interface CompressShellResult {
  domain: Exclude<ShellDomain, "auto">;
  compressed: string;
  originalTokens: number;
  compressedTokens: number;
  tokensSaved: number;
  reductionPercent: string;
  rawLogPath?: string;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)/g;

/**
 * Remove ANSI color codes, terminal cursor sequences, and `\r` spinner overwrites.
 */
export function stripTerminalNoise(raw: string): string {
  const noAnsi = raw.replace(ANSI_RE, "");
  // For lines containing \r (spinner/progress bar overwrites), keep only the final segment
  return noAnsi
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter((p) => p.length > 0);
      return parts.length > 0 ? parts[parts.length - 1] : "";
    })
    .join("\n");
}

export function deduplicateLines(text: string): string {
  const lines = text.split("\n");
  const seen = new Set<string>();
  const result: string[] = [];
  let dupCount = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (seen.has(trimmed)) {
      dupCount++;
      continue;
    }
    seen.add(trimmed);
    result.push(line);
  }
  if (dupCount > 0) {
    result.push(`(${dupCount} duplicate lines removed)`);
  }
  return result.join("\n");
}

export function extractErrors(text: string): string[] {
  const lines = text.split("\n");
  const errorLineRe =
    /\b(error|ERR!|failed|FAIL|exception|traceback|panic|fatal|SyntaxError|TypeError|ReferenceError|AssertionError|TS\d{4}|ENOENT|EACCES)\b/i;
  const found: string[] = [];
  const seen = new Set<string>();

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (errorLineRe.test(t) && !seen.has(t)) {
      seen.add(t);
      found.push(line);
    }
  }
  return found;
}

/**
 * Collapse verbose multi-language stack traces (JS/TS, Python, Go, Rust, Java)
 * keeping the error header + first 3 frames + last frame.
 */
export function compressStackTrace(text: string): string {
  const lines = text.split("\n");
  const result: string[] = [];
  let inStack = false;
  let frames: string[] = [];

  const isFrame = (line: string): boolean =>
    /^\s+at\s/.test(line) ||
    /^\s+File\s+"/.test(line) ||
    /^\s+\d+:\s+0x[0-9a-f]+/i.test(line) ||
    /^\s+[\w./\\-]+\.(go|rs|java|kt|py|ts|js):\d+/.test(line);

  const flushStack = () => {
    if (frames.length === 0) return;
    if (frames.length <= 4) {
      result.push(...frames);
    } else {
      result.push(...frames.slice(0, 3));
      result.push(`    ... (${frames.length - 4} middle frames collapsed)`);
      result.push(frames[frames.length - 1]);
    }
    frames = [];
    inStack = false;
  };

  for (const line of lines) {
    if (isFrame(line)) {
      inStack = true;
      frames.push(line);
    } else {
      if (inStack) flushStack();
      result.push(line);
    }
  }
  if (inStack) flushStack();
  return result.join("\n");
}

function parsePackageInstall(text: string, exitCode?: number): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const summaryLines = lines.filter((l) =>
    /^(added|removed|changed|up to date|audited|Successfully installed|Installed \d+|Resolved \d+|Prepared \d+|Compiling|Finished)\b/i.test(
      l,
    ) || /\bvulnerabilit/i.test(l),
  );
  const errors = extractErrors(text);

  if ((exitCode === undefined || exitCode === 0) && errors.length === 0) {
    if (summaryLines.length > 0) {
      return `Package operation OK:\n${summaryLines.slice(-4).join("\n")}`;
    }
    return "Package operation OK (no errors).";
  }

  return [
    `Package operation FAILED${exitCode !== undefined ? ` (exit ${exitCode})` : ""}:`,
    ...(errors.slice(0, 15).length > 0 ? errors.slice(0, 15) : lines.slice(-15)),
  ].join("\n");
}

function parseTestRunner(text: string, exitCode?: number): string {
  const lines = text.split("\n");
  const summaryLines: string[] = [];
  const failureBlocks: string[] = [];

  const passNoiseRe = /^\s*(✓|✔|PASS\b|ok\s+\S+|tests\/.*\.\.\.\s*ok)\s/i;
  const summaryRe =
    /(Test Files|Tests\s+\d+|passed|failed|skipped|Duration|Ran \d+ tests|FAILED \(|test result:|=== RUN|--- FAIL)/i;
  const failureStartRe =
    /^\s*(❯|×|✘|FAIL\b|FAILED\b|--- FAIL:|AssertionError|Error:|Expected:|Received:|E\s+assert)/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || passNoiseRe.test(line)) continue;

    if (failureStartRe.test(line)) {
      // Capture localized failure context (up to 6 lines)
      const block = lines.slice(i, Math.min(lines.length, i + 7)).join("\n");
      failureBlocks.push(compressStackTrace(block));
      i += 5; // skip ahead cleanly
      continue;
    }

    if (summaryRe.test(trimmed)) {
      summaryLines.push(trimmed);
    }
  }

  const dedupSummaries = [...new Set(summaryLines)].slice(-8);

  if (failureBlocks.length === 0 && (exitCode === undefined || exitCode === 0)) {
    return dedupSummaries.length > 0
      ? `Tests PASSED:\n${dedupSummaries.join("\n")}`
      : "Tests PASSED (all checks green).";
  }

  const out: string[] = [
    `Tests ${failureBlocks.length > 0 || (exitCode && exitCode !== 0) ? "FAILED" : "SUMMARY"}${exitCode !== undefined ? ` (exit ${exitCode})` : ""}:`,
    ...(dedupSummaries.length > 0 ? ["", "## Summary", ...dedupSummaries] : []),
    ...(failureBlocks.length > 0
      ? ["", `## Failures (${failureBlocks.length})`, ...failureBlocks.slice(0, 10)]
      : ["", ...extractErrors(text).slice(0, 15)]),
  ];
  return out.join("\n");
}

function parseBuildLint(text: string, exitCode?: number): string {
  const lines = text.split("\n");
  const diagRe =
    /(error\s+TS\d+|:\d+:\d+\s*[-:]?\s*(error|warning)|^\s*\d+:\d+\s+(error|warning)|^error\[E\d+\]|warning:|ERR!|SyntaxError)/i;
  const diagnostics = lines.filter((l) => diagRe.test(l));
  const uniqueDiags = [...new Set(diagnostics.map((d) => d.trim()))];

  if (uniqueDiags.length === 0 && (exitCode === undefined || exitCode === 0)) {
    return "Build/Lint OK (0 errors, 0 warnings).";
  }

  if (uniqueDiags.length > 0) {
    const capped = uniqueDiags.slice(0, 25);
    const extra =
      uniqueDiags.length > 25 ? `\n... (${uniqueDiags.length - 25} more diagnostics omitted)` : "";
    return `Build/Lint Diagnostics (${uniqueDiags.length}):\n${capped.join("\n")}${extra}`;
  }

  const errors = extractErrors(text);
  if (errors.length > 0) {
    return `Build/Lint Issues:\n${errors.slice(0, 20).join("\n")}`;
  }

  return lines.slice(-20).join("\n");
}

function parseGitOutput(text: string, command = ""): string {
  const lines = text.split("\n");
  // Compact diff summary if unified diff
  if (/^diff --git /m.test(text)) {
    const files: string[] = [];
    const hunks: string[] = [];
    let adds = 0;
    let dels = 0;
    for (const l of lines) {
      if (l.startsWith("diff --git ")) {
        files.push(l.replace("diff --git ", ""));
      } else if (l.startsWith("@@")) {
        hunks.push(`  ${l}`);
      } else if (l.startsWith("+") && !l.startsWith("+++")) {
        adds++;
      } else if (l.startsWith("-") && !l.startsWith("---")) {
        dels++;
      }
    }
    return [
      `Git Diff Summary: ${files.length} file(s), +${adds}/-${dels}`,
      ...files.slice(0, 25).map((f) => `  ${f}`),
      ...(hunks.length > 0 ? ["", "Hunks:", ...hunks.slice(0, 25)] : []),
    ].join("\n");
  }

  // Strip git status prose hints
  if (/\bgit\s+status\b/i.test(command) || /Changes not staged for commit:|Untracked files:/i.test(text)) {
    const filtered = lines.filter((l) => {
      const t = l.trim();
      return t && !t.startsWith("(use \"git ") && !t.startsWith("no changes added");
    });
    return filtered.join("\n");
  }

  return deduplicateLines(text);
}

export function detectShellDomain(command = "", text = ""): Exclude<ShellDomain, "auto"> {
  const cmd = command.toLowerCase();

  if (/\b(npm|pnpm|yarn|bun|pip|pip3|uv)\s+(install|i|add|update|ci|sync)\b/.test(cmd) || /\badded \d+ packages?\b/i.test(text)) {
    return "package_install";
  }
  if (/\b(vitest|jest|pytest|mocha|ava|cargo\s+test|go\s+test|flutter\s+test|npm\s+(run\s+)?test|npx\s+vitest)\b/.test(cmd) || /Test Files\s+\d+|=== RUN\s+/i.test(text)) {
    return "test_runner";
  }
  if (/\b(tsc|eslint|prettier|ruff|mypy|cargo\s+(build|check|clippy)|go\s+build|npm\s+run\s+(build|lint|typecheck)|vite\s+build|next\s+build)\b/.test(cmd) || /error TS\d+/i.test(text)) {
    return "build_lint";
  }
  if (/^\s*git\b/.test(cmd) || /^diff --git /m.test(text)) {
    return "git";
  }
  if (/^\s+at\s/m.test(text) || /Traceback \(most recent call last\)/i.test(text)) {
    return "stack_trace";
  }
  if (looksLikeJsonPayload(text)) {
    return "json";
  }

  const lines = text.split("\n");
  if (lines.length > 10) {
    const uniqueRatio = new Set(lines.map((l) => l.trim())).size / lines.length;
    if (uniqueRatio < 0.55) return "dedup";
  }

  if (/\b(error|ERR!|failed|exception|panic|fatal)\b/i.test(text)) {
    return "errors_only";
  }

  return "head_tail";
}

function saveRawShellLog(rawText: string, command: string, customDir?: string): string | undefined {
  try {
    const dir = customDir ?? path.join(os.homedir(), ".token-saver", "shell-logs");
    fs.mkdirSync(dir, { recursive: true });
    const slug = (command || "cmd")
      .replace(/[^a-zA-Z0-9]+/g, "_")
      .slice(0, 32)
      .replace(/^_+|_+$/g, "");
    const filePath = path.join(dir, `${Date.now()}-${slug || "log"}.log`);
    fs.writeFileSync(filePath, rawText, "utf-8");
    return filePath;
  } catch {
    return undefined;
  }
}

/**
 * Compress shell command output or verbose text deterministically.
 */
export function compressShellOutput(
  rawText: string,
  options: CompressShellOptions = {},
): CompressShellResult {
  const cleaned = stripTerminalNoise(rawText);
  const originalTokens = estimateTokens(rawText);
  const domain =
    options.domain && options.domain !== "auto"
      ? options.domain
      : detectShellDomain(options.command, cleaned);

  const maxLines = options.maxLines ?? 50;
  let compressed: string;

  switch (domain) {
    case "package_install":
      compressed = parsePackageInstall(cleaned, options.exitCode);
      break;
    case "test_runner":
      compressed = parseTestRunner(cleaned, options.exitCode);
      break;
    case "build_lint":
      compressed = parseBuildLint(cleaned, options.exitCode);
      break;
    case "git":
      compressed = parseGitOutput(cleaned, options.command);
      break;
    case "stack_trace":
      compressed = compressStackTrace(cleaned);
      break;
    case "json": {
      const jsonRes = pruneJsonText(cleaned);
      compressed = jsonRes.isJson ? jsonRes.prunedText : cleaned;
      break;
    }
    case "errors_only": {
      const errs = extractErrors(cleaned);
      compressed =
        errs.length > 0
          ? `Extracted Errors (${errs.length}):\n${errs.slice(0, 40).join("\n")}`
          : "No errors found.";
      break;
    }
    case "dedup":
      compressed = deduplicateLines(cleaned);
      break;
    case "head_tail":
    default: {
      const lines = cleaned.split("\n");
      if (lines.length > maxLines) {
        const half = Math.floor(maxLines / 2);
        compressed = [
          ...lines.slice(0, half),
          `... (${lines.length - maxLines} lines omitted) ...`,
          ...lines.slice(-half),
        ].join("\n");
      } else {
        compressed = cleaned;
      }
      break;
    }
  }

  // Enforce optional token ceiling
  const maxTokens = options.maxTokens ?? 3000;
  if (maxTokens > 0 && estimateTokens(compressed) > maxTokens) {
    const maxChars = maxTokens * 4;
    const half = Math.floor(maxChars * 0.55);
    compressed = `${compressed.slice(0, half)}\n... (trimmed to ${maxTokens} token budget) ...\n${compressed.slice(-Math.floor(maxChars * 0.35))}`;
  }

  const compressedTokens = estimateTokens(compressed);
  const tokensSaved = Math.max(0, originalTokens - compressedTokens);
  const pct =
    originalTokens > 0 ? ((tokensSaved / originalTokens) * 100).toFixed(1) : "0.0";

  let rawLogPath: string | undefined;
  if (tokensSaved > 150 && originalTokens > 300) {
    rawLogPath = saveRawShellLog(rawText, options.command ?? domain, options.rawLogDir);
  }

  return {
    domain,
    compressed,
    originalTokens,
    compressedTokens,
    tokensSaved,
    reductionPercent: `${pct}%`,
    rawLogPath,
  };
}
