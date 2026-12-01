/**
 * Zero-dependency BM25 + Synonym + Fuzzy Tool Search Indexer.
 *
 * Solves the cold-start discovery problem: when an agent searches for
 * "database query" and the upstream tool is named `execute_sql`, domain
 * synonym expansion + camelCase/snake_case tokenization ensures high recall
 * without needing external embeddings or LLM calls.
 */

import type { IndexedTool } from "./types.js";

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from",
  "has", "have", "in", "into", "is", "it", "of", "on", "or", "that",
  "the", "this", "to", "use", "used", "using", "when", "with",
]);

/**
 * Bidirectional developer domain synonym clusters.
 * Any token in a cluster expands queries to related terms with a discounted weight.
 */
const SYNONYM_CLUSTERS: string[][] = [
  ["db", "database", "sql", "postgres", "postgresql", "mysql", "sqlite", "supabase", "query", "table", "row", "schema", "migration"],
  ["git", "github", "gitlab", "pr", "pull", "commit", "branch", "diff", "merge", "repo", "repository", "blame"],
  ["issue", "ticket", "bug", "task", "jira", "linear", "plain", "thread", "support"],
  ["file", "fs", "read", "write", "edit", "dir", "directory", "folder", "path", "tree", "ls", "cat"],
  ["search", "find", "grep", "lookup", "locate", "discover", "scan", "match", "symbol"],
  ["web", "http", "https", "fetch", "url", "scrape", "crawl", "browser", "page", "html", "rest", "api"],
  ["mail", "email", "gmail", "inbox", "message", "send", "draft", "reply"],
  ["deploy", "deployment", "cloud", "cloudrun", "vercel", "render", "firebase", "docker", "container", "k8s", "kubernetes", "service"],
  ["test", "tests", "testing", "spec", "unit", "e2e", "vitest", "jest", "pytest", "flutter"],
  ["log", "logs", "trace", "error", "stack", "debug", "monitor", "telemetry", "analytics"],
  ["auth", "login", "logout", "oauth", "token", "session", "permission", "rbac", "user"],
  ["doc", "docs", "documentation", "readme", "wiki", "markdown", "knowledge", "help"],
  ["ai", "llm", "model", "prompt", "embedding", "vector", "agent", "flow", "genkit"],
  ["cache", "store", "memory", "memo", "kv", "redis"],
  ["compress", "minify", "shrink", "compact", "summarize", "summary", "trim"],
  ["image", "img", "png", "svg", "screenshot", "visual", "render", "preview"],
  ["slide", "slides", "presentation", "deck", "gslides"],
  ["protein", "gene", "dna", "rna", "molecule", "chem", "pdb", "uniprot", "ensembl", "clinvar"],
];

const SYNONYM_MAP = new Map<string, Set<string>>();
for (const cluster of SYNONYM_CLUSTERS) {
  for (const term of cluster) {
    let set = SYNONYM_MAP.get(term);
    if (!set) {
      set = new Set<string>();
      SYNONYM_MAP.set(term, set);
    }
    for (const peer of cluster) {
      if (peer !== term) set.add(peer);
    }
  }
}

/**
 * Tokenize a query and expand domain synonyms with discounted weights.
 */
export function expandQueryTokens(query: string, synonymWeight = 0.45): Map<string, number> {
  const expanded = new Map<string, number>();
  for (const qt of tokenize(query)) {
    expanded.set(qt, Math.max(expanded.get(qt) ?? 0, 1.0));
    const syns = SYNONYM_MAP.get(qt);
    if (syns) {
      for (const syn of syns) {
        if (!expanded.has(syn)) {
          expanded.set(syn, synonymWeight);
        }
      }
    }
  }
  return expanded;
}

/**
 * Tokenize identifiers and prose:
 * `get_PullRequest2` -> `["get", "pull", "request", "2"]`
 */
export function tokenize(input: string): string[] {
  if (!input) return [];
  const splitCamel = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-./:]+/g, " ");

  return splitCamel
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length > 1 && !STOP_WORDS.has(tok));
}

function buildTrigrams(str: string): Set<string> {
  const s = `  ${str.toLowerCase()}  `;
  const trigrams = new Set<string>();
  for (let i = 0; i <= s.length - 3; i++) {
    trigrams.add(s.slice(i, i + 3));
  }
  return trigrams;
}

function trigramSimilarity(a: string, b: string): number {
  const ta = buildTrigrams(a);
  const tb = buildTrigrams(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersection = 0;
  for (const t of ta) {
    if (tb.has(t)) intersection++;
  }
  return (2 * intersection) / (ta.size + tb.size);
}

export interface SearchMatch {
  tool: IndexedTool;
  score: number;
  matchReason: string;
}

interface IndexedDoc {
  tool: IndexedTool;
  nameTokens: string[];
  serverTokens: string[];
  descTokens: string[];
  paramTokens: string[];
  allFreq: Map<string, number>;
  docLen: number;
}

export class ToolSearchIndex {
  private docs: IndexedDoc[] = [];
  private df = new Map<string, number>();
  private avgDocLen = 1;

  rebuild(tools: IndexedTool[]): void {
    this.docs = [];
    this.df.clear();

    let totalLen = 0;

    for (const tool of tools) {
      const nameTokens = tokenize(tool.originalName);
      const serverTokens = [...tokenize(tool.serverName), ...tokenize(tool.category)];
      const descTokens = tokenize(tool.description);
      const props = (tool.inputSchema?.properties ?? {}) as Record<string, { description?: string }>;
      const paramTokens: string[] = [];
      for (const [pName, pSchema] of Object.entries(props)) {
        paramTokens.push(...tokenize(pName));
        if (pSchema?.description) {
          paramTokens.push(...tokenize(pSchema.description));
        }
      }

      // Weighted term frequencies across fields
      const allFreq = new Map<string, number>();
      const addWeighted = (tokens: string[], weight: number) => {
        for (const t of tokens) {
          allFreq.set(t, (allFreq.get(t) ?? 0) + weight);
        }
      };

      addWeighted(nameTokens, 3.5);
      addWeighted(serverTokens, 2.0);
      addWeighted(descTokens, 1.2);
      addWeighted(paramTokens, 1.0);

      const docLen = nameTokens.length + serverTokens.length + descTokens.length + paramTokens.length;
      totalLen += docLen;

      for (const uniqueTerm of allFreq.keys()) {
        this.df.set(uniqueTerm, (this.df.get(uniqueTerm) ?? 0) + 1);
      }

      this.docs.push({
        tool,
        nameTokens,
        serverTokens,
        descTokens,
        paramTokens,
        allFreq,
        docLen,
      });
    }

    this.avgDocLen = this.docs.length > 0 ? Math.max(1, totalLen / this.docs.length) : 1;
  }

  search(
    query: string,
    options: { serverFilter?: string; categoryFilter?: string; limit?: number } = {},
  ): SearchMatch[] {
    const limit = Math.max(1, Math.min(50, options.limit ?? 8));
    const rawQuery = query.trim();

    let candidates = this.docs;
    if (options.serverFilter) {
      const sf = options.serverFilter.toLowerCase();
      candidates = candidates.filter((d) => d.tool.serverName.toLowerCase() === sf);
    }
    if (options.categoryFilter) {
      const cf = options.categoryFilter.toLowerCase();
      candidates = candidates.filter((d) => d.tool.category.toLowerCase() === cf);
    }

    if (!rawQuery || rawQuery === "*") {
      return candidates
        .slice()
        .sort((a, b) => b.tool.usageCount - a.tool.usageCount || a.tool.qualifiedName.localeCompare(b.tool.qualifiedName))
        .slice(0, limit)
        .map((d) => ({ tool: d.tool, score: 1, matchReason: "browse" }));
    }

    const qLower = rawQuery.toLowerCase();
    const queryTokens = tokenize(rawQuery);
    const expandedTerms = new Map<string, number>(); // term -> query weight

    for (const qt of queryTokens) {
      expandedTerms.set(qt, Math.max(expandedTerms.get(qt) ?? 0, 1.0));
      const syns = SYNONYM_MAP.get(qt);
      if (syns) {
        for (const syn of syns) {
          if (!expandedTerms.has(syn)) {
            expandedTerms.set(syn, 0.45);
          }
        }
      }
    }

    const N = Math.max(1, this.docs.length);
    const k1 = 1.4;
    const b = 0.65;

    const scored: SearchMatch[] = [];

    for (const doc of candidates) {
      let score = 0;
      const reasons: string[] = [];
      const origLower = doc.tool.originalName.toLowerCase();
      const qualLower = doc.tool.qualifiedName.toLowerCase();

      // Exact & prefix name match bonuses
      if (origLower === qLower || qualLower === qLower) {
        score += 50;
        reasons.push("exact_name");
      } else if (origLower.includes(qLower) || qualLower.includes(qLower)) {
        score += 20;
        reasons.push("substring_name");
      }

      // BM25 over weighted field frequencies
      let bm25 = 0;
      for (const [term, qWeight] of expandedTerms.entries()) {
        const tf = doc.allFreq.get(term) ?? 0;
        if (tf === 0) continue;

        const docFreq = this.df.get(term) ?? 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const denom = tf + k1 * (1 - b + b * (doc.docLen / this.avgDocLen));
        const termScore = idf * ((tf * (k1 + 1)) / denom) * qWeight;
        bm25 += termScore;

        if (qWeight === 1.0 && doc.nameTokens.includes(term)) {
          reasons.push(`name:${term}`);
        } else if (qWeight < 1.0) {
          reasons.push(`syn:${term}`);
        }
      }

      score += bm25;

      // Substring / fuzzy fallback for partial identifiers or slight typos
      if (score === 0) {
        const sim = Math.max(
          trigramSimilarity(qLower, origLower),
          ...doc.nameTokens.map((nt) => trigramSimilarity(qLower, nt)),
        );
        if (sim >= 0.35) {
          score += sim * 6;
          reasons.push("fuzzy");
        }
      }

      if (score > 0) {
        // Gentle frequency boost so frequently used tools win ties
        const usageBoost = Math.min(1.5, Math.log1p(doc.tool.usageCount) * 0.35);
        scored.push({
          tool: doc.tool,
          score: score + usageBoost,
          matchReason: reasons.slice(0, 3).join(", ") || "bm25",
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.tool.qualifiedName.localeCompare(b.tool.qualifiedName));
    return scored.slice(0, limit);
  }

  /**
   * Return compact summary grouped by server & category for zero-token-waste orientation.
   */
  getCatalogOverview(): Array<{ serverName: string; count: number; sampleTools: string[] }> {
    const byServer = new Map<string, IndexedTool[]>();
    for (const d of this.docs) {
      const arr = byServer.get(d.tool.serverName) ?? [];
      arr.push(d.tool);
      byServer.set(d.tool.serverName, arr);
    }

    return [...byServer.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([serverName, tools]) => ({
        serverName,
        count: tools.length,
        sampleTools: tools
          .slice()
          .sort((a, b) => a.originalName.localeCompare(b.originalName))
          .slice(0, 5)
          .map((t) => t.originalName),
      }));
  }
}
