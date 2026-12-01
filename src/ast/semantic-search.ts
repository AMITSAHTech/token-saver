/**
 * AST-Chunked BM25 Semantic Code Search Engine (ISSUE-06).
 *
 * Indexes codebase chunks (AST symbols for code files; sliding line windows
 * for non-AST files) with field-weighted BM25 + camelCase/snake_case
 * tokenization + bidirectional domain synonym expansion — zero LLM calls or
 * external vector DB required.
 */

import fs from "node:fs";
import path from "node:path";
import { glob } from "glob";
import ignore from "ignore";
import { getSymbolIndex } from "./symbol-index.js";
import { expandQueryTokens, tokenize } from "../proxy/indexer.js";

export interface CodeChunk {
  file: string;
  symbol?: string;
  kind?: string;
  startLine: number;
  endLine: number;
  lines: string[];
  termFreq: Map<string, number>;
  docLen: number;
}

export interface SemanticCodeMatch {
  file: string;
  symbol?: string;
  kind?: string;
  startLine: number;
  endLine: number;
  score: number;
  matchedTerms: string[];
  preview: string;
  bestLine: number;
}

interface CachedFileChunks {
  mtimeMs: number;
  size: number;
  chunks: CodeChunk[];
}

export class SemanticCodeSearchIndex {
  private fileCache = new Map<string, CachedFileChunks>();

  constructor(private rootDir: string) {}

  private buildChunksForFile(
    relPath: string,
    lines: string[],
    symbols: Array<{ qualifiedName: string; kind: string; startLine: number; endLine: number; docSummary?: string }>,
  ): CodeChunk[] {
    const pathTokens = tokenize(relPath);
    const chunks: CodeChunk[] = [];

    const makeChunk = (
      startLine: number,
      endLine: number,
      symbol?: string,
      kind?: string,
      docSummary?: string,
    ): CodeChunk => {
      const slice = lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine));
      const termFreq = new Map<string, number>();
      const addWeighted = (toks: string[], weight: number) => {
        for (const t of toks) {
          termFreq.set(t, (termFreq.get(t) ?? 0) + weight);
        }
      };

      addWeighted(pathTokens, 2.5);
      if (symbol) addWeighted(tokenize(symbol), 3.0);
      if (docSummary) addWeighted(tokenize(docSummary), 1.8);
      const bodyToks = tokenize(slice.join("\n"));
      addWeighted(bodyToks, 1.0);

      return {
        file: relPath,
        symbol,
        kind,
        startLine,
        endLine,
        lines: slice,
        termFreq,
        docLen: pathTokens.length + bodyToks.length + (symbol ? 3 : 0),
      };
    };

    // Prefer top-level / method AST chunks
    const validSymbols = symbols.filter(
      (s) => s.endLine >= s.startLine && s.kind !== "variable",
    );

    if (validSymbols.length > 0) {
      for (const sym of validSymbols) {
        chunks.push(
          makeChunk(sym.startLine, sym.endLine, sym.qualifiedName, sym.kind, sym.docSummary),
        );
      }
      return chunks;
    }

    // Fallback: 30-line sliding windows for docs/config/unstructured files
    const step = 25;
    const win = 30;
    for (let start = 1; start <= lines.length; start += step) {
      const end = Math.min(lines.length, start + win - 1);
      chunks.push(makeChunk(start, end));
      if (end >= lines.length) break;
    }

    return chunks;
  }

  async search(
    query: string,
    options: { filePattern?: string; maxResults?: number; contextLines?: number } = {},
  ): Promise<SemanticCodeMatch[]> {
    const maxResults = Math.max(1, Math.min(40, options.maxResults ?? 10));
    const ctxLines = Math.max(0, Math.min(5, options.contextLines ?? 2));
    const filePattern =
      options.filePattern ?? "**/*.{ts,tsx,mts,js,jsx,py,rs,go,java,kt,dart,md,json}";

    const symIndex = getSymbolIndex(this.rootDir);
    await symIndex.refresh();
    const symMap = new Map(symIndex.getIndexedFiles().map((e) => [e.file, e.entry]));

    const ig = ignore();
    ig.add(["node_modules", ".git", "dist", "build", "__pycache__", ".next", "coverage", ".token-saver"]);
    const gp = path.join(this.rootDir, ".gitignore");
    if (fs.existsSync(gp)) ig.add(fs.readFileSync(gp, "utf-8"));

    const absFiles = await glob(filePattern, {
      cwd: this.rootDir,
      absolute: true,
      nodir: true,
      ignore: ["**/node_modules/**", "**/dist/**", "**/.git/**", "**/build/**", "**/__pycache__/**"],
    });

    const allChunks: CodeChunk[] = [];
    for (const absPath of absFiles) {
      const rel = path.relative(this.rootDir, absPath).replace(/\\/g, "/");
      if (ig.ignores(rel)) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(absPath);
      } catch {
        continue;
      }

      const cached = this.fileCache.get(rel);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        allChunks.push(...cached.chunks);
        continue;
      }

      try {
        const content = fs.readFileSync(absPath, "utf-8");
        const lines = content.split(/\r?\n/);
        const symEntry = symMap.get(rel);
        const chunks = this.buildChunksForFile(rel, lines, symEntry?.symbols ?? []);
        this.fileCache.set(rel, { mtimeMs: stat.mtimeMs, size: stat.size, chunks });
        allChunks.push(...chunks);
      } catch {
        // skip unreadable
      }
    }

    if (allChunks.length === 0) return [];

    const expandedTerms = expandQueryTokens(query, 0.45);
    if (expandedTerms.size === 0) return [];

    // Document frequency across chunks
    const df = new Map<string, number>();
    let totalLen = 0;
    for (const chunk of allChunks) {
      totalLen += chunk.docLen;
      for (const term of chunk.termFreq.keys()) {
        df.set(term, (df.get(term) ?? 0) + 1);
      }
    }

    const N = allChunks.length;
    const avgDocLen = Math.max(1, totalLen / N);
    const k1 = 1.4;
    const b = 0.65;
    const qLower = query.trim().toLowerCase();

    const scored: SemanticCodeMatch[] = [];

    for (const chunk of allChunks) {
      let score = 0;
      const matchedTerms: string[] = [];

      for (const [term, qWeight] of expandedTerms.entries()) {
        const tf = chunk.termFreq.get(term) ?? 0;
        if (tf === 0) continue;

        const docFreq = df.get(term) ?? 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const denom = tf + k1 * (1 - b + b * (chunk.docLen / avgDocLen));
        score += idf * ((tf * (k1 + 1)) / denom) * qWeight;
        if (qWeight >= 1.0) matchedTerms.push(term);
      }

      if (score <= 0) continue;

      const joined = chunk.lines.join("\n").toLowerCase();
      if (qLower.length >= 4 && joined.includes(qLower)) {
        score += 12;
      }

      // Find the highest-density line inside the chunk for compact preview
      let bestOffset = 0;
      let bestLineHits = -1;
      for (let i = 0; i < chunk.lines.length; i++) {
        const lineToks = new Set(tokenize(chunk.lines[i]));
        let hits = 0;
        for (const [t, w] of expandedTerms.entries()) {
          if (lineToks.has(t)) hits += w;
        }
        if (hits > bestLineHits) {
          bestLineHits = hits;
          bestOffset = i;
        }
      }

      const pStart = Math.max(0, bestOffset - ctxLines);
      const pEnd = Math.min(chunk.lines.length, bestOffset + ctxLines + 1);
      const preview = chunk.lines
        .slice(pStart, pEnd)
        .map((l, i) => `${(chunk.startLine + pStart + i).toString().padStart(4)}│ ${l}`)
        .join("\n");

      scored.push({
        file: chunk.file,
        symbol: chunk.symbol,
        kind: chunk.kind,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        score,
        matchedTerms: [...new Set(matchedTerms)],
        preview,
        bestLine: chunk.startLine + bestOffset,
      });
    }

    scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

    // Deduplicate overlapping class+method hits on the exact same line range if redundant
    const results: SemanticCodeMatch[] = [];
    const seenKeys = new Set<string>();
    for (const m of scored) {
      const key = `${m.file}:${m.bestLine}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      results.push(m);
      if (results.length >= maxResults) break;
    }

    return results;
  }
}

const searchIndexPool = new Map<string, SemanticCodeSearchIndex>();

export function getSemanticSearchIndex(rootDir: string): SemanticCodeSearchIndex {
  const resolved = path.resolve(rootDir);
  let idx = searchIndexPool.get(resolved);
  if (!idx) {
    idx = new SemanticCodeSearchIndex(resolved);
    searchIndexPool.set(resolved, idx);
  }
  return idx;
}
