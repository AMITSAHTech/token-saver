/**
 * Shared reversible output size guard (ISSUE-14).
 *
 * Caps oversized tool text responses before they bloat conversation history,
 * preserving the full raw payload in `token_cache` (CCR pattern) so zero
 * information is ever lost.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { cacheSet } from "./cache.js";
import { estimateTokens } from "./tokens.js";

export interface OutputGuardResult {
  result: CallToolResult;
  originalTokens: number;
  finalTokens: number;
  savedTokens: number;
  cacheKey?: string;
  wasCapped: boolean;
}

/**
 * Cap a raw text string at `maxTokens` using smart head+tail preservation,
 * spilling the full original text into `token_cache` when capped.
 */
export function guardTextOutput(
  text: string,
  sourceLabel: string,
  maxTokens: number,
): {
  text: string;
  originalTokens: number;
  finalTokens: number;
  savedTokens: number;
  cacheKey?: string;
  wasCapped: boolean;
} {
  const originalTokens = estimateTokens(text);
  if (!maxTokens || maxTokens <= 0 || originalTokens <= maxTokens) {
    return {
      text,
      originalTokens,
      finalTokens: originalTokens,
      savedTokens: 0,
      wasCapped: false,
    };
  }

  const cacheKey = `raw_output:${sourceLabel}:${Date.now()}`;
  cacheSet(cacheKey, text, originalTokens - maxTokens);

  const lines = text.split("\n");
  const maxChars = maxTokens * 4;
  let headStr: string;
  let tailStr = "";

  if (lines.length > 20) {
    const keepLines = Math.max(10, Math.floor((maxChars / text.length) * lines.length));
    const headCount = Math.ceil(keepLines * 0.65);
    const tailCount = Math.max(3, keepLines - headCount);
    headStr = lines.slice(0, headCount).join("\n");
    tailStr = lines.slice(-tailCount).join("\n");
  } else {
    const half = Math.floor(maxChars * 0.6);
    headStr = text.slice(0, half);
    tailStr = text.slice(-Math.floor(maxChars * 0.3));
  }

  const keptTokens = estimateTokens(headStr + tailStr);
  const omittedTokens = Math.max(0, originalTokens - keptTokens);
  const notice =
    `[Token Saver Output Guard: capped ${sourceLabel} response from ~${originalTokens} to ~${maxTokens} tokens; saved ~${omittedTokens} tokens. ` +
    `Full raw payload cached at token_cache key "${cacheKey}"]`;

  const truncated = `${notice}\n\n${headStr}\n\n... (${omittedTokens} tokens omitted) ...\n\n${tailStr}`;

  return {
    text: truncated,
    originalTokens,
    finalTokens: estimateTokens(truncated),
    savedTokens: omittedTokens,
    cacheKey,
    wasCapped: true,
  };
}

/**
 * Apply output guard to an MCP `CallToolResult`.
 */
export function guardCallToolResult(
  result: CallToolResult,
  sourceLabel: string,
  maxTokens: number,
): OutputGuardResult {
  const textBlocks = result.content.filter((c) => c.type === "text") as Array<{
    type: "text";
    text: string;
  }>;

  if (textBlocks.length === 0) {
    return {
      result,
      originalTokens: 0,
      finalTokens: 0,
      savedTokens: 0,
      wasCapped: false,
    };
  }

  const combined = textBlocks.map((b) => b.text).join("\n");
  const guarded = guardTextOutput(combined, sourceLabel, maxTokens);
  if (!guarded.wasCapped) {
    return {
      result,
      originalTokens: guarded.originalTokens,
      finalTokens: guarded.finalTokens,
      savedTokens: 0,
      wasCapped: false,
    };
  }

  const nonTextBlocks = result.content.filter((c) => c.type !== "text");
  return {
    result: {
      ...result,
      content: [{ type: "text", text: guarded.text }, ...nonTextBlocks],
    },
    originalTokens: guarded.originalTokens,
    finalTokens: guarded.finalTokens,
    savedTokens: guarded.savedTokens,
    cacheKey: guarded.cacheKey,
    wasCapped: true,
  };
}
