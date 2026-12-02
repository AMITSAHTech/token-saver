/**
 * JSON Response Field Pruner (ISSUE-29).
 *
 * Strips null/empty fields, redundant hypermedia/metadata URLs, oversized string
 * blobs, and excessive array tails from verbose API / MCP JSON payloads while
 * preserving structural clarity and high-signal fields.
 */

import { estimateTokens } from "./tokens.js";

export interface JsonPruneOptions {
  /** Drop `null`, `undefined`, `""`, `[]`, `{}` values (default: true) */
  dropEmpty?: boolean;
  /** Strip common boilerplate URL/avatar/node_id/etag noise keys (default: true) */
  dropBoilerplate?: boolean;
  /** Explicit field names or glob patterns to ALWAYS preserve */
  keepFields?: string[];
  /** Explicit extra field names or glob patterns to ALWAYS remove */
  dropFields?: string[];
  /** Max array elements to keep before summarizing remainder (default: 8, 0 = unlimited) */
  maxArrayItems?: number;
  /** Max characters per string value before truncation (default: 240, 0 = unlimited) */
  maxStringChars?: number;
  /** Max nesting depth before collapsing subtree (default: 8) */
  maxDepth?: number;
}

export interface JsonPruneResult {
  isJson: boolean;
  prunedText: string;
  originalTokens: number;
  prunedTokens: number;
  tokensSaved: number;
  reductionPercent: string;
  removedFieldCount: number;
  truncatedArrayCount: number;
}

const BOILERPLATE_KEYS = new Set([
  "node_id",
  "gravatar_id",
  "avatar_url",
  "followers_url",
  "following_url",
  "gists_url",
  "starred_url",
  "subscriptions_url",
  "organizations_url",
  "repos_url",
  "events_url",
  "received_events_url",
  "hooks_url",
  "issue_events_url",
  "assigns_url",
  "branches_url",
  "tags_url",
  "blobs_url",
  "git_tags_url",
  "git_refs_url",
  "trees_url",
  "statuses_url",
  "languages_url",
  "stargazers_url",
  "contributors_url",
  "subscribers_url",
  "subscription_url",
  "commits_url",
  "git_commits_url",
  "comments_url",
  "issue_comment_url",
  "contents_url",
  "compare_url",
  "merges_url",
  "archive_url",
  "downloads_url",
  "issues_url",
  "pulls_url",
  "milestones_url",
  "notifications_url",
  "labels_url",
  "releases_url",
  "deployments_url",
  "_links",
  "selfLink",
  "etag",
]);

function matchesAny(key: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return false;
  const lower = key.toLowerCase();
  for (const pat of patterns) {
    const p = pat.trim().toLowerCase();
    if (!p) continue;
    if (p === lower) return true;
    if (p.includes("*")) {
      const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
      if (re.test(key)) return true;
    }
  }
  return false;
}

function isEmptyValue(val: unknown): boolean {
  if (val === null || val === undefined || val === "") return true;
  if (Array.isArray(val)) return val.length === 0;
  if (typeof val === "object") return Object.keys(val as object).length === 0;
  return false;
}

/**
 * Recursively prune a parsed JSON value in place / copy.
 */
export function pruneJsonValue(
  value: unknown,
  options: JsonPruneOptions = {},
): { value: unknown; removedFieldCount: number; truncatedArrayCount: number } {
  const {
    dropEmpty = true,
    dropBoilerplate = true,
    keepFields,
    dropFields,
    maxArrayItems = 8,
    maxStringChars = 240,
    maxDepth = 8,
  } = options;

  let removedFieldCount = 0;
  let truncatedArrayCount = 0;

  function visit(node: unknown, depth: number, keyHint?: string): unknown {
    if (node === null || node === undefined) {
      return undefined;
    }
    if (typeof node === "string") {
      if (
        maxStringChars > 0 &&
        node.length > maxStringChars &&
        (!keyHint || !matchesAny(keyHint, keepFields))
      ) {
        return `${node.slice(0, maxStringChars)}... [${node.length - maxStringChars} chars trimmed]`;
      }
      return node;
    }
    if (typeof node !== "object") {
      return node;
    }

    if (depth >= maxDepth) {
      if (Array.isArray(node)) {
        return `[Array(${node.length})]`;
      }
      const keys = Object.keys(node as object);
      return `{... ${keys.length} keys: ${keys.slice(0, 4).join(", ")}}`;
    }

    if (Array.isArray(node)) {
      const limit =
        maxArrayItems > 0 && node.length > maxArrayItems ? maxArrayItems : node.length;
      const items: unknown[] = [];
      for (let i = 0; i < limit; i++) {
        const cleaned = visit(node[i], depth + 1);
        if (!(dropEmpty && isEmptyValue(cleaned))) {
          items.push(cleaned);
        }
      }
      if (node.length > limit) {
        truncatedArrayCount += 1;
        items.push(`... (+${node.length - limit} more items omitted)`);
      }
      return items;
    }

    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};

    for (const [k, rawV] of Object.entries(obj)) {
      const explicitKeep = matchesAny(k, keepFields);
      const explicitDrop = matchesAny(k, dropFields);

      if (explicitDrop && !explicitKeep) {
        removedFieldCount += 1;
        continue;
      }
      if (!explicitKeep && dropBoilerplate && (BOILERPLATE_KEYS.has(k) || (k.endsWith("_url") && k !== "url" && k !== "html_url"))) {
        removedFieldCount += 1;
        continue;
      }

      const cleaned = visit(rawV, depth + 1, k);
      if (!explicitKeep && dropEmpty && isEmptyValue(cleaned)) {
        removedFieldCount += 1;
        continue;
      }

      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }

    return out;
  }

  const pruned = visit(value, 0);
  return {
    value: pruned === undefined ? {} : pruned,
    removedFieldCount,
    truncatedArrayCount,
  };
}

/**
 * Fast heuristic check before JSON.parse on arbitrary text.
 */
export function looksLikeJsonPayload(text: string): boolean {
  const t = text.trim();
  return (
    t.length >= 2 &&
    ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]")))
  );
}

/**
 * Prune a JSON string payload if valid JSON object/array.
 */
export function pruneJsonText(
  rawText: string,
  options: JsonPruneOptions = {},
): JsonPruneResult {
  const originalTokens = estimateTokens(rawText);
  if (!looksLikeJsonPayload(rawText)) {
    return {
      isJson: false,
      prunedText: rawText,
      originalTokens,
      prunedTokens: originalTokens,
      tokensSaved: 0,
      reductionPercent: "0.0%",
      removedFieldCount: 0,
      truncatedArrayCount: 0,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      isJson: false,
      prunedText: rawText,
      originalTokens,
      prunedTokens: originalTokens,
      tokensSaved: 0,
      reductionPercent: "0.0%",
      removedFieldCount: 0,
      truncatedArrayCount: 0,
    };
  }

  if (parsed === null || typeof parsed !== "object") {
    return {
      isJson: false,
      prunedText: rawText,
      originalTokens,
      prunedTokens: originalTokens,
      tokensSaved: 0,
      reductionPercent: "0.0%",
      removedFieldCount: 0,
      truncatedArrayCount: 0,
    };
  }

  const res = pruneJsonValue(parsed, options);
  const prunedText = JSON.stringify(res.value);
  const prunedTokens = estimateTokens(prunedText);
  const tokensSaved = Math.max(0, originalTokens - prunedTokens);
  const pct =
    originalTokens > 0 ? ((tokensSaved / originalTokens) * 100).toFixed(1) : "0.0";

  return {
    isJson: true,
    prunedText,
    originalTokens,
    prunedTokens,
    tokensSaved,
    reductionPercent: `${pct}%`,
    removedFieldCount: res.removedFieldCount,
    truncatedArrayCount: res.truncatedArrayCount,
  };
}
