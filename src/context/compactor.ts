/**
 * Multi-format Context Compaction & Transcript Analysis Engine (ISSUE-13).
 *
 * Supports:
 * - Antigravity `transcript.jsonl`
 * - Claude Code `.jsonl` session transcripts
 * - Standard OpenAI / Anthropic `messages[]` JSON arrays
 * - Plain text / markdown session notes
 *
 * Performs zero-LLM deterministic compaction:
 * 1. Strips old internal thinking/reasoning blocks
 * 2. Collapses superseded file reads (when later read or edited)
 * 3. Compresses verbose older tool outputs while keeping errors & recent turns intact
 * 4. Extracts sticky goals, modified/read files, key decisions, and open errors
 * 5. Enforces target token budgets and persists resumable handoff checkpoints
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { estimateTokens } from "../utils/tokens.js";

export interface NormalizedTurn {
  index: number;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  filePath?: string;
  isError: boolean;
  isRead: boolean;
  isWriteOrEdit: boolean;
  isThinking: boolean;
  tokens: number;
}

export interface TranscriptAnalysis {
  format: "jsonl" | "json_array" | "plain_text";
  turnCount: number;
  totalTokens: number;
  breakdown: {
    userTokens: number;
    assistantTokens: number;
    toolOutputTokens: number;
    thinkingTokens: number;
    systemTokens: number;
  };
  duplicateReadCount: number;
  duplicateReadTokens: number;
  oversizedToolOutputs: Array<{ index: number; tool: string; tokens: number }>;
  filesRead: string[];
  filesModified: string[];
  estimatedSavingsIfCompactedPercent: string;
}

export interface CompactOptions {
  /** Target max tokens for the compacted output (default: 4000) */
  targetTokens?: number;
  /** Number of most recent turns to preserve in high fidelity (default: 4) */
  preserveRecentTurns?: number;
  /** Only compact if total tokens >= thresholdTokens (optional; forces compaction if omitted) */
  thresholdTokens?: number;
  /** Optional custom title for the checkpoint */
  title?: string;
}

export interface CompactResult {
  wasCompacted: boolean;
  reason: string;
  format: TranscriptAnalysis["format"];
  originalTokens: number;
  compactedTokens: number;
  tokensSaved: number;
  reductionPercent: string;
  compactedMarkdown: string;
  goals: string[];
  filesModified: string[];
  filesInspected: string[];
  unresolvedErrors: string[];
  preservedRecentCount: number;
  collapsedTurnCount: number;
}

const READ_TOOL_RE = /^(read_file|view_file|smart_read|batch_read|read|cat|view_file_outline|view_code_item)$/i;
const WRITE_TOOL_RE = /^(write_file|edit_file|replace_file_content|multi_replace_file_content|write|edit|multiedit|create_file|notebook_edit)$/i;

function extractFilePath(args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined;
  for (const key of ["path", "Path", "file_path", "filePath", "TargetFile", "AbsolutePath", "file"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function flattenContent(content: unknown): { text: string; thinking: string; toolCalls: Array<{ name: string; args?: Record<string, unknown> }>; toolResults: Array<{ text: string; isError: boolean }> } {
  if (typeof content === "string") {
    return { text: content, thinking: "", toolCalls: [], toolResults: [] };
  }
  if (!Array.isArray(content)) {
    return {
      text: content ? JSON.stringify(content) : "",
      thinking: "",
      toolCalls: [],
      toolResults: [],
    };
  }

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: Array<{ name: string; args?: Record<string, unknown> }> = [];
  const toolResults: Array<{ text: string; isError: boolean }> = [];

  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    const bType = typeof b.type === "string" ? b.type : "";

    if (bType === "thinking" && typeof b.thinking === "string") {
      thinkingParts.push(b.thinking);
    } else if (bType === "text" && typeof b.text === "string") {
      textParts.push(b.text);
    } else if (bType === "tool_use" && typeof b.name === "string") {
      toolCalls.push({
        name: b.name,
        args: (b.input && typeof b.input === "object" ? b.input : undefined) as Record<string, unknown> | undefined,
      });
    } else if (bType === "tool_result") {
      const inner = flattenContent(b.content);
      toolResults.push({
        text: inner.text || (typeof b.output === "string" ? b.output : ""),
        isError: b.is_error === true,
      });
    } else if (typeof b.text === "string") {
      textParts.push(b.text);
    }
  }

  return {
    text: textParts.join("\n"),
    thinking: thinkingParts.join("\n"),
    toolCalls,
    toolResults,
  };
}

function makeTurn(
  index: number,
  role: NormalizedTurn["role"],
  text: string,
  extra: Partial<Omit<NormalizedTurn, "index" | "role" | "text" | "tokens">> = {},
): NormalizedTurn {
  const toolName = extra.toolName;
  const isRead = extra.isRead ?? (role === "tool" && toolName ? READ_TOOL_RE.test(toolName) : false);
  const isWriteOrEdit = extra.isWriteOrEdit ?? (role === "tool" && toolName ? WRITE_TOOL_RE.test(toolName) : false);
  const filePath = extra.filePath ?? extractFilePath(extra.toolArgs);
  const isError =
    extra.isError ??
    (/\b(error|failed|exception|traceback|ENOENT|exit code [1-9])\b/i.test(text) && role === "tool");

  return {
    index,
    role,
    text,
    toolName,
    toolArgs: extra.toolArgs,
    filePath,
    isError,
    isRead,
    isWriteOrEdit,
    isThinking: extra.isThinking ?? false,
    tokens: estimateTokens(text),
  };
}

function parseEntryToTurns(entry: Record<string, unknown>, startIdx: number): NormalizedTurn[] {
  const turns: NormalizedTurn[] = [];
  let idx = startIdx;

  // Handle Claude Code / Anthropic JSONL wrapper: { type: "user"|"assistant", message: { role, content } }
  const msgObj =
    entry.message && typeof entry.message === "object"
      ? (entry.message as Record<string, unknown>)
      : entry;

  const rawRole =
    typeof msgObj.role === "string"
      ? msgObj.role
      : typeof entry.type === "string"
        ? entry.type
        : "assistant";

  const roleLower = rawRole.toLowerCase();

  // Antigravity transcript shapes or generic step shapes
  if (typeof entry.toolName === "string" || typeof entry.tool === "string") {
    const tName = (entry.toolName ?? entry.tool) as string;
    const tArgs = (entry.args ?? entry.arguments ?? entry.input) as Record<string, unknown> | undefined;
    const output =
      typeof entry.output === "string"
        ? entry.output
        : typeof entry.result === "string"
          ? entry.result
          : typeof entry.content === "string"
            ? entry.content
            : JSON.stringify(entry.output ?? entry.result ?? "");

    turns.push(
      makeTurn(idx++, "tool", output, {
        toolName: tName,
        toolArgs: tArgs,
        isError: entry.isError === true || Boolean(entry.error),
      }),
    );
    return turns;
  }

  const content = msgObj.content ?? entry.text ?? entry.userInput ?? entry.response;
  const flat = flattenContent(content);

  if (flat.thinking.trim()) {
    turns.push(makeTurn(idx++, "assistant", flat.thinking, { isThinking: true }));
  }

  if (roleLower === "user" || roleLower === "human") {
    if (flat.text.trim()) {
      turns.push(makeTurn(idx++, "user", flat.text));
    }
    for (const tr of flat.toolResults) {
      turns.push(makeTurn(idx++, "tool", tr.text, { isError: tr.isError }));
    }
  } else if (roleLower === "tool" || roleLower === "tool_result" || roleLower === "function") {
    const tName = typeof msgObj.name === "string" ? msgObj.name : undefined;
    turns.push(makeTurn(idx++, "tool", flat.text, { toolName: tName }));
  } else if (roleLower === "system") {
    if (flat.text.trim()) {
      turns.push(makeTurn(idx++, "system", flat.text));
    }
  } else {
    // assistant
    if (flat.text.trim()) {
      turns.push(makeTurn(idx++, "assistant", flat.text));
    }
    for (const tc of flat.toolCalls) {
      turns.push(
        makeTurn(idx++, "assistant", `[call ${tc.name}(${tc.args ? JSON.stringify(tc.args).slice(0, 140) : ""})]`, {
          toolName: tc.name,
          toolArgs: tc.args,
        }),
      );
    }
    for (const tr of flat.toolResults) {
      turns.push(makeTurn(idx++, "tool", tr.text, { isError: tr.isError }));
    }
  }

  return turns;
}

/**
 * Parse raw input (JSONL, JSON array, or plain text) into normalized turns.
 */
export function parseTranscriptInput(raw: string): {
  format: TranscriptAnalysis["format"];
  turns: NormalizedTurn[];
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { format: "plain_text", turns: [] };
  }

  // 1. JSON array of messages
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed) as unknown;
      if (Array.isArray(arr)) {
        const turns: NormalizedTurn[] = [];
        for (const item of arr) {
          if (item && typeof item === "object") {
            turns.push(...parseEntryToTurns(item as Record<string, unknown>, turns.length + 1));
          }
        }
        return { format: "json_array", turns };
      }
    } catch {
      // fall through
    }
  }

  // 2. JSONL (each non-empty line is a JSON object)
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length >= 1 && lines[0].trim().startsWith("{")) {
    const turns: NormalizedTurn[] = [];
    let parsedLines = 0;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          parsedLines += 1;
          turns.push(...parseEntryToTurns(obj as Record<string, unknown>, turns.length + 1));
        }
      } catch {
        // skip partial/corrupt line in live JSONL
      }
    }
    if (parsedLines > 0) {
      return { format: "jsonl", turns };
    }
  }

  // 3. Plain text / markdown fallback: split by role markers or double-newlines
  const blocks = trimmed.split(/\n(?=(?:User|Assistant|Tool|System|##\s)\b)/i);
  const turns: NormalizedTurn[] = blocks.map((block, i) => {
    const b = block.trim();
    const isUser = /^(?:User|Human)\s*:/i.test(b);
    const isTool = /^(?:Tool|Output|Result)\s*:/i.test(b);
    const isSys = /^System\s*:/i.test(b);
    const role: NormalizedTurn["role"] = isUser
      ? "user"
      : isTool
        ? "tool"
        : isSys
          ? "system"
          : "assistant";
    return makeTurn(i + 1, role, b);
  });

  return { format: "plain_text", turns };
}

/**
 * Analyze where tokens are spent in a transcript or conversation dump.
 */
export function analyzeTranscript(raw: string): TranscriptAnalysis {
  const { format, turns } = parseTranscriptInput(raw);
  const breakdown = {
    userTokens: 0,
    assistantTokens: 0,
    toolOutputTokens: 0,
    thinkingTokens: 0,
    systemTokens: 0,
  };

  const filesRead = new Set<string>();
  const filesModified = new Set<string>();
  const readCountByFile = new Map<string, { count: number; tokens: number }>();
  const oversizedToolOutputs: Array<{ index: number; tool: string; tokens: number }> = [];

  for (const t of turns) {
    if (t.isThinking) breakdown.thinkingTokens += t.tokens;
    else if (t.role === "user") breakdown.userTokens += t.tokens;
    else if (t.role === "tool") breakdown.toolOutputTokens += t.tokens;
    else if (t.role === "system") breakdown.systemTokens += t.tokens;
    else breakdown.assistantTokens += t.tokens;

    if (t.filePath && t.isRead) {
      filesRead.add(t.filePath);
      const prev = readCountByFile.get(t.filePath) ?? { count: 0, tokens: 0 };
      prev.count += 1;
      prev.tokens += t.tokens;
      readCountByFile.set(t.filePath, prev);
    }
    if (t.filePath && t.isWriteOrEdit) {
      filesModified.add(t.filePath);
    }
    if (t.role === "tool" && t.tokens >= 400) {
      oversizedToolOutputs.push({
        index: t.index,
        tool: t.toolName ?? "tool",
        tokens: t.tokens,
      });
    }
  }

  let duplicateReadCount = 0;
  let duplicateReadTokens = 0;
  for (const stats of readCountByFile.values()) {
    if (stats.count > 1) {
      duplicateReadCount += stats.count - 1;
      duplicateReadTokens += Math.round((stats.tokens * (stats.count - 1)) / stats.count);
    }
  }

  const totalTokens = turns.reduce((s, t) => s + t.tokens, 0);
  const addressableWaste =
    breakdown.thinkingTokens +
    duplicateReadTokens +
    oversizedToolOutputs.reduce((s, o) => s + Math.max(0, o.tokens - 60), 0);
  const estPct =
    totalTokens > 0
      ? `${Math.min(95, (addressableWaste / totalTokens) * 100).toFixed(1)}%`
      : "0.0%";

  return {
    format,
    turnCount: turns.length,
    totalTokens,
    breakdown,
    duplicateReadCount,
    duplicateReadTokens,
    oversizedToolOutputs: oversizedToolOutputs.sort((a, b) => b.tokens - a.tokens).slice(0, 10),
    filesRead: [...filesRead],
    filesModified: [...filesModified],
    estimatedSavingsIfCompactedPercent: estPct,
  };
}

function summarizeErrorLines(text: string): string {
  const errLines = text
    .split(/\r?\n/)
    .filter((l) => /\b(error|ERR!|failed|exception|traceback|panic|fatal|ENOENT|SyntaxError|TypeError)\b/i.test(l))
    .slice(0, 4)
    .map((l) => l.trim().slice(0, 140));
  if (errLines.length > 0) return errLines.join(" | ");
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

function collapseOlderTurn(
  turn: NormalizedTurn,
  supersededByStep?: number,
): string | null {
  if (turn.isThinking) {
    return null; // Strip old internal thinking completely
  }

  if (supersededByStep !== undefined && turn.filePath) {
    return `- [step ${turn.index}] superseded ${turn.toolName ?? "read"}(${turn.filePath}) -> refreshed at step ${supersededByStep}`;
  }

  if (turn.role === "tool") {
    const label = turn.toolName ?? "tool";
    const target = turn.filePath ? `(${path.basename(turn.filePath)})` : "";
    if (turn.isError) {
      return `- [step ${turn.index}] ⚠️ ${label}${target}: ${summarizeErrorLines(turn.text)}`;
    }
    const lineCount = turn.text.split(/\r?\n/).length;
    if (turn.tokens > 75) {
      return `- [step ${turn.index}] ✓ ${label}${target} -> OK (${lineCount} lines, ~${turn.tokens} tok collapsed)`;
    }
    return `- [step ${turn.index}] ${label}${target}: ${turn.text.replace(/\s+/g, " ").trim()}`;
  }

  if (turn.role === "user") {
    const clean = turn.text.replace(/\s+/g, " ").trim();
    return `- [step ${turn.index}] User: ${clean.length > 180 ? clean.slice(0, 177) + "..." : clean}`;
  }

  if (turn.role === "system") {
    return null; // System prompts are already pinned by the harness
  }

  // Assistant text
  const clean = turn.text.replace(/\s+/g, " ").trim();
  if (!clean || clean.startsWith("[call ")) {
    return turn.toolName
      ? `- [step ${turn.index}] Called ${turn.toolName}${turn.filePath ? `(${path.basename(turn.filePath)})` : ""}`
      : null;
  }
  return `- [step ${turn.index}] Assistant: ${clean.length > 180 ? clean.slice(0, 177) + "..." : clean}`;
}

function renderCompactedMarkdown(
  turns: NormalizedTurn[],
  preserveRecent: number,
  options: { title?: string; maxRecentTurnChars: number; maxTimelineItems: number },
): {
  markdown: string;
  goals: string[];
  filesModified: string[];
  filesInspected: string[];
  unresolvedErrors: string[];
  collapsedCount: number;
} {
  // Identify last access/edit index for each file so older reads can be marked superseded
  const latestFileActionIdx = new Map<string, number>();
  for (const t of turns) {
    if (t.filePath && (t.isRead || t.isWriteOrEdit)) {
      latestFileActionIdx.set(t.filePath, t.index);
    }
  }

  const userTurns = turns.filter((t) => t.role === "user" && t.text.trim().length > 0);
  const goals: string[] = [];
  if (userTurns.length > 0) {
    const first = userTurns[0].text.replace(/\s+/g, " ").trim();
    goals.push(first.length > 260 ? first.slice(0, 257) + "..." : first);
    if (userTurns.length > 1) {
      const latest = userTurns[userTurns.length - 1].text.replace(/\s+/g, " ").trim();
      if (latest !== first) {
        goals.push(`Latest request: ${latest.length > 220 ? latest.slice(0, 217) + "..." : latest}`);
      }
    }
  }

  const filesModified = [...new Set(turns.filter((t) => t.filePath && t.isWriteOrEdit).map((t) => t.filePath!))];
  const filesInspected = [
    ...new Set(
      turns
        .filter((t) => t.filePath && t.isRead && !filesModified.includes(t.filePath))
        .map((t) => t.filePath!),
    ),
  ];

  // Unresolved errors: error turns in the latter half or not followed by a non-error of same tool
  const lastSuccessByTool = new Map<string, number>();
  for (const t of turns) {
    if (t.role === "tool" && !t.isError && t.toolName) {
      lastSuccessByTool.set(t.toolName, t.index);
    }
  }
  const unresolvedErrors = turns
    .filter(
      (t) =>
        t.isError &&
        (!t.toolName || (lastSuccessByTool.get(t.toolName) ?? 0) < t.index),
    )
    .slice(-4)
    .map((t) => `[step ${t.index}] ${t.toolName ?? "tool"}: ${summarizeErrorLines(t.text)}`);

  const cutoff = Math.max(0, turns.length - preserveRecent);
  const olderTurns = turns.slice(0, cutoff);
  const recentTurns = turns.slice(cutoff);

  const timeline: string[] = [];
  for (const t of olderTurns) {
    const latestForFile = t.filePath ? latestFileActionIdx.get(t.filePath) : undefined;
    const superseded =
      t.isRead && latestForFile !== undefined && latestForFile > t.index
        ? latestForFile
        : undefined;
    const line = collapseOlderTurn(t, superseded);
    if (line) timeline.push(line);
  }

  const cappedTimeline =
    timeline.length > options.maxTimelineItems
      ? [
          `- ... (${timeline.length - options.maxTimelineItems} earlier steps omitted)`,
          ...timeline.slice(-options.maxTimelineItems),
        ]
      : timeline;

  const recentBlocks = recentTurns
    .filter((t) => !(t.isThinking && t.index < turns[turns.length - 1]?.index))
    .map((t) => {
      const header = `**[step ${t.index} | ${t.role}${t.toolName ? `:${t.toolName}` : ""}]**`;
      const body = t.text.trim();
      const clipped =
        body.length > options.maxRecentTurnChars
          ? `${body.slice(0, options.maxRecentTurnChars - 40)}\n... (trimmed ${body.length - options.maxRecentTurnChars} chars)`
          : body;
      return `${header}\n${clipped}`;
    });

  const sections: string[] = [
    `# Context Checkpoint${options.title ? `: ${options.title}` : ""}`,
    "",
    "## Active Goal",
    ...(goals.length > 0 ? goals.map((g) => `- ${g}`) : ["- (none recorded)"]),
    "",
    "## Files Touched",
    `- Modified (${filesModified.length}): ${filesModified.join(", ") || "none"}`,
    `- Inspected (${filesInspected.length}): ${filesInspected.slice(0, 15).join(", ") || "none"}${filesInspected.length > 15 ? `, +${filesInspected.length - 15} more` : ""}`,
  ];

  if (unresolvedErrors.length > 0) {
    sections.push("", "## Open Errors / Blockers", ...unresolvedErrors.map((e) => `- ${e}`));
  }

  if (cappedTimeline.length > 0) {
    sections.push("", `## Compacted History (${olderTurns.length} earlier steps)`, ...cappedTimeline);
  }

  if (recentBlocks.length > 0) {
    sections.push("", `## Recent Context (last ${recentTurns.length} steps)`, ...recentBlocks);
  }

  return {
    markdown: sections.join("\n"),
    goals,
    filesModified,
    filesInspected,
    unresolvedErrors,
    collapsedCount: olderTurns.length,
  };
}

/**
 * Compact a transcript string (JSONL, JSON array, or text) to fit within `targetTokens`.
 */
export function compactTranscript(raw: string, options: CompactOptions = {}): CompactResult {
  const targetTokens = Math.max(300, options.targetTokens ?? 4000);
  const initialPreserve = Math.max(1, options.preserveRecentTurns ?? 4);
  const { format, turns } = parseTranscriptInput(raw);
  const originalTokens = turns.reduce((s, t) => s + t.tokens, 0);

  if (options.thresholdTokens !== undefined && originalTokens < options.thresholdTokens) {
    return {
      wasCompacted: false,
      reason: `Transcript (${originalTokens} tokens) is below threshold (${options.thresholdTokens} tokens).`,
      format,
      originalTokens,
      compactedTokens: originalTokens,
      tokensSaved: 0,
      reductionPercent: "0.0%",
      compactedMarkdown: raw,
      goals: [],
      filesModified: [],
      filesInspected: [],
      unresolvedErrors: [],
      preservedRecentCount: turns.length,
      collapsedTurnCount: 0,
    };
  }

  // Progressive budget-enforcement ladder
  const attempts = [
    { preserve: initialPreserve, maxRecentChars: 1600, maxTimeline: 30 },
    { preserve: Math.min(initialPreserve, 3), maxRecentChars: 900, maxTimeline: 20 },
    { preserve: Math.min(initialPreserve, 2), maxRecentChars: 500, maxTimeline: 12 },
    { preserve: 1, maxRecentChars: 350, maxTimeline: 8 },
  ];

  let best = renderCompactedMarkdown(turns, attempts[0].preserve, {
    title: options.title,
    maxRecentTurnChars: attempts[0].maxRecentChars,
    maxTimelineItems: attempts[0].maxTimeline,
  });
  let usedPreserve = attempts[0].preserve;

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const rendered = renderCompactedMarkdown(turns, attempt.preserve, {
      title: options.title,
      maxRecentTurnChars: attempt.maxRecentChars,
      maxTimelineItems: attempt.maxTimeline,
    });
    best = rendered;
    usedPreserve = attempt.preserve;
    if (estimateTokens(rendered.markdown) <= targetTokens) {
      break;
    }
  }

  // Final hard guard if single remaining recent turn is massive
  let finalMd = best.markdown;
  let compactedTokens = estimateTokens(finalMd);
  if (compactedTokens > targetTokens) {
    const maxChars = targetTokens * 4;
    finalMd = finalMd.slice(0, maxChars - 45) + "\n\n... (hard-capped to target token budget)";
    compactedTokens = estimateTokens(finalMd);
  }

  const tokensSaved = Math.max(0, originalTokens - compactedTokens);
  const pct = originalTokens > 0 ? ((tokensSaved / originalTokens) * 100).toFixed(1) : "0.0";

  return {
    wasCompacted: true,
    reason: `Compacted ${turns.length} steps from ~${originalTokens} to ~${compactedTokens} tokens.`,
    format,
    originalTokens,
    compactedTokens,
    tokensSaved,
    reductionPercent: `${pct}%`,
    compactedMarkdown: finalMd,
    goals: best.goals,
    filesModified: best.filesModified,
    filesInspected: best.filesInspected,
    unresolvedErrors: best.unresolvedErrors,
    preservedRecentCount: Math.min(usedPreserve, turns.length),
    collapsedTurnCount: best.collapsedCount,
  };
}

export function getCheckpointDir(cwd = process.cwd()): string {
  const localDir = path.join(cwd, ".token-saver", "checkpoints");
  try {
    fs.mkdirSync(localDir, { recursive: true });
    return localDir;
  } catch {
    const homeDir = path.join(os.homedir(), ".token-saver", "checkpoints");
    fs.mkdirSync(homeDir, { recursive: true });
    return homeDir;
  }
}

export function saveCheckpoint(
  content: string,
  options: { cwd?: string; id?: string } = {},
): { path: string; tokens: number } {
  const dir = getCheckpointDir(options.cwd);
  const safeId = (options.id || `checkpoint-${Date.now()}`).replace(/[^a-zA-Z0-9._-]/g, "_");
  const filePath = path.join(dir, `${safeId}.md`);
  fs.writeFileSync(filePath, content, "utf-8");
  fs.writeFileSync(path.join(dir, "LATEST"), filePath, "utf-8");
  return { path: filePath, tokens: estimateTokens(content) };
}

export function loadLatestCheckpoint(cwd = process.cwd()): { path: string; content: string } | null {
  const candidates = [
    path.join(cwd, ".token-saver", "checkpoints"),
    path.join(os.homedir(), ".token-saver", "checkpoints"),
  ];

  for (const dir of candidates) {
    const latestMarker = path.join(dir, "LATEST");
    if (fs.existsSync(latestMarker)) {
      const target = fs.readFileSync(latestMarker, "utf-8").trim();
      if (target && fs.existsSync(target)) {
        return { path: target, content: fs.readFileSync(target, "utf-8") };
      }
    }
    if (fs.existsSync(dir)) {
      const mdFiles = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".md"))
        .map((f) => ({ name: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (mdFiles.length > 0) {
        const p = path.join(dir, mdFiles[0].name);
        return { path: p, content: fs.readFileSync(p, "utf-8") };
      }
    }
  }
  return null;
}
