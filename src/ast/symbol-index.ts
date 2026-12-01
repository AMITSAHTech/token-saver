/**
 * Incremental Cached AST Symbol Index (ISSUE-02).
 *
 * Indexes source files via `parseSourceFileAst` and caches results keyed by
 * `(relativePath, mtimeMs, size)`. Unchanged files are never re-parsed;
 * deleted files are automatically pruned; disk cache `.token-saver/symbol-index.json`
 * speeds up cold-start queries across sessions.
 */

import fs from "node:fs";
import path from "node:path";
import { glob } from "glob";
import ignore from "ignore";
import {
  parseSourceFileAst,
  type AstSymbol,
  type FileImport,
  type SymbolKind,
} from "./parser.js";

export interface IndexedFileEntry {
  mtimeMs: number;
  size: number;
  language: string;
  lineCount: number;
  symbols: AstSymbol[];
  imports: FileImport[];
}

interface DiskSymbolCache {
  version: number;
  files: Record<string, IndexedFileEntry>;
}

export interface SymbolSearchResult {
  file: string;
  symbol: AstSymbol;
  score: number;
}

export interface LookupOptions {
  kinds?: SymbolKind[];
  exportedOnly?: boolean;
  exact?: boolean;
  maxResults?: number;
  filePattern?: string;
}

const DEFAULT_GLOB = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py,go,rs,java,kt,dart,cs,cpp,c}";

export class CodebaseSymbolIndex {
  private files = new Map<string, IndexedFileEntry>();
  private cacheLoaded = false;

  constructor(
    private rootDir: string,
    private cacheFilePath = path.join(rootDir, ".token-saver", "symbol-index.json"),
  ) {}

  private loadCacheOnce(): void {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.cacheFilePath, "utf-8")) as DiskSymbolCache;
      if (parsed?.version === 1 && parsed.files) {
        for (const [rel, entry] of Object.entries(parsed.files)) {
          this.files.set(rel, entry);
        }
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  private saveCache(): void {
    try {
      const payload: DiskSymbolCache = {
        version: 1,
        files: Object.fromEntries(this.files.entries()),
      };
      fs.mkdirSync(path.dirname(this.cacheFilePath), { recursive: true });
      fs.writeFileSync(this.cacheFilePath, JSON.stringify(payload), "utf-8");
    } catch {
      // Non-fatal if directory is read-only
    }
  }

  /**
   * Incrementally refresh the symbol index for matching files in `rootDir`.
   */
  async refresh(filePattern = DEFAULT_GLOB): Promise<{
    totalFiles: number;
    reParsedFiles: number;
    cacheHits: number;
    totalSymbols: number;
  }> {
    this.loadCacheOnce();

    const ig = ignore();
    ig.add(["node_modules", ".git", "dist", "build", "__pycache__", ".next", "coverage", ".token-saver"]);
    const gitignorePath = path.join(this.rootDir, ".gitignore");
    if (fs.existsSync(gitignorePath)) {
      ig.add(fs.readFileSync(gitignorePath, "utf-8"));
    }

    const absFiles = await glob(filePattern, {
      cwd: this.rootDir,
      absolute: true,
      nodir: true,
      ignore: ["**/node_modules/**", "**/dist/**", "**/.git/**", "**/build/**", "**/__pycache__/**"],
    });

    const activeRelSet = new Set<string>();
    let reParsedFiles = 0;
    let cacheHits = 0;
    let changed = false;

    for (const absPath of absFiles) {
      const rel = path.relative(this.rootDir, absPath).replace(/\\/g, "/");
      if (ig.ignores(rel)) continue;
      activeRelSet.add(rel);

      let stat: fs.Stats;
      try {
        stat = fs.statSync(absPath);
      } catch {
        continue;
      }

      const existing = this.files.get(rel);
      if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
        cacheHits++;
        continue;
      }

      try {
        const content = fs.readFileSync(absPath, "utf-8");
        const parsed = parseSourceFileAst(content, absPath);
        this.files.set(rel, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          language: parsed.language,
          lineCount: parsed.lineCount,
          symbols: parsed.symbols,
          imports: parsed.imports,
        });
        reParsedFiles++;
        changed = true;
      } catch {
        // skip unreadable files
      }
    }

    // Prune deleted files only when scanning default full pattern
    if (filePattern === DEFAULT_GLOB) {
      for (const rel of [...this.files.keys()]) {
        if (!activeRelSet.has(rel)) {
          this.files.delete(rel);
          changed = true;
        }
      }
    }

    if (changed) {
      this.saveCache();
    }

    let totalSymbols = 0;
    for (const entry of this.files.values()) {
      totalSymbols += entry.symbols.length;
    }

    return {
      totalFiles: activeRelSet.size,
      reParsedFiles,
      cacheHits,
      totalSymbols,
    };
  }

  /**
   * Return all currently indexed files and their AST entries.
   */
  getIndexedFiles(): Array<{ file: string; entry: IndexedFileEntry }> {
    return [...this.files.entries()].map(([file, entry]) => ({ file, entry }));
  }

  /**
   * Look up symbols across the indexed workspace with ranked matching.
   */
  async lookup(query: string, opts: LookupOptions = {}): Promise<{
    results: SymbolSearchResult[];
    stats: { totalFiles: number; reParsedFiles: number; cacheHits: number; totalSymbols: number };
  }> {
    const stats = await this.refresh(opts.filePattern);
    const q = query.trim();
    const qLower = q.toLowerCase();
    const kindSet = opts.kinds ? new Set(opts.kinds) : null;
    const maxResults = Math.max(1, Math.min(50, opts.maxResults ?? 15));

    const matches: SymbolSearchResult[] = [];

    for (const [file, entry] of this.files.entries()) {
      for (const sym of entry.symbols) {
        if (kindSet && !kindSet.has(sym.kind)) continue;
        if (opts.exportedOnly && !sym.exported) continue;

        let score = 0;
        const nameLower = sym.name.toLowerCase();
        const qualLower = sym.qualifiedName.toLowerCase();

        if (opts.exact) {
          if (sym.name === q || sym.qualifiedName === q) score = 100;
        } else if (nameLower === qLower || qualLower === qLower) {
          score = sym.name === q || sym.qualifiedName === q ? 110 : 95;
        } else if (nameLower.startsWith(qLower) || qualLower.startsWith(qLower)) {
          score = 60;
        } else if (nameLower.includes(qLower) || qualLower.includes(qLower)) {
          score = 35;
        } else if (sym.signature.toLowerCase().includes(qLower)) {
          score = 12;
        }

        if (score > 0) {
          if (sym.exported) score += 5;
          matches.push({ file, symbol: sym, score });
        }
      }
    }

    matches.sort(
      (a, b) =>
        b.score - a.score ||
        a.file.localeCompare(b.file) ||
        a.symbol.startLine - b.symbol.startLine,
    );

    return {
      results: matches.slice(0, maxResults),
      stats,
    };
  }

  /**
   * Generate a compact AST structural outline for a single file.
   */
  getFileOutline(absOrRelPath: string): IndexedFileEntry & { file: string } {
    this.loadCacheOnce();
    const absPath = path.isAbsolute(absOrRelPath)
      ? absOrRelPath
      : path.resolve(this.rootDir, absOrRelPath);
    const rel = path.relative(this.rootDir, absPath).replace(/\\/g, "/");

    const stat = fs.statSync(absPath);
    const existing = this.files.get(rel);
    if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
      return { ...existing, file: rel };
    }

    const content = fs.readFileSync(absPath, "utf-8");
    const parsed = parseSourceFileAst(content, absPath);
    const entry: IndexedFileEntry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      language: parsed.language,
      lineCount: parsed.lineCount,
      symbols: parsed.symbols,
      imports: parsed.imports,
    };
    this.files.set(rel, entry);
    this.saveCache();
    return { ...entry, file: rel };
  }
}

const indexCache = new Map<string, CodebaseSymbolIndex>();

export function getSymbolIndex(rootDir: string): CodebaseSymbolIndex {
  const resolved = path.resolve(rootDir);
  let idx = indexCache.get(resolved);
  if (!idx) {
    idx = new CodebaseSymbolIndex(resolved);
    indexCache.set(resolved, idx);
  }
  return idx;
}
