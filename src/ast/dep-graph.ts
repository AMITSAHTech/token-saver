/**
 * Import / Dependency Graph Builder & Change Impact Analyzer (ISSUE-03).
 *
 * Reuses `CodebaseSymbolIndex` (zero redundant file parsing) to construct a
 * directed dependency graph across TypeScript/JS (including ESM `.js -> .ts`
 * imports, barrel re-exports, and `tsconfig.json` `paths` aliases) and Python.
 */

import fs from "node:fs";
import path from "node:path";
import { getSymbolIndex, type IndexedFileEntry } from "./symbol-index.js";

export interface DependencyEdge {
  from: string;
  to: string;
  specifiers: string[];
  line: number;
}

export interface FileDependenciesResult {
  file: string;
  directImports: Array<{ target: string; specifiers: string[]; line: number }>;
  externalImports: Array<{ package: string; specifiers: string[]; line: number }>;
  directDependents: string[];
  transitiveDependents: string[];
}

export interface ImpactAnalysisResult {
  changedFiles: string[];
  directDependents: string[];
  transitiveDependents: string[];
  impactedTests: string[];
}

export interface DependencyOverview {
  totalFiles: number;
  internalEdges: number;
  externalPackages: Array<{ name: string; usedByCount: number }>;
  hubFiles: Array<{ file: string; importedByCount: number; importsCount: number }>;
  entrypoints: string[];
  cycleCount: number;
  mermaid?: string;
}

const RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py"];

function loadTsPathAliases(rootDir: string): Array<{ prefix: string; targetDir: string }> {
  const tsconfigPath = path.join(rootDir, "tsconfig.json");
  if (!fs.existsSync(tsconfigPath)) return [];
  try {
    const raw = fs
      .readFileSync(tsconfigPath, "utf-8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const parsed = JSON.parse(raw) as {
      compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
    };
    const baseUrl = parsed.compilerOptions?.baseUrl ?? ".";
    const pathsMap = parsed.compilerOptions?.paths ?? {};
    const aliases: Array<{ prefix: string; targetDir: string }> = [];

    for (const [pattern, targets] of Object.entries(pathsMap)) {
      if (!targets?.[0]) continue;
      const cleanPrefix = pattern.replace(/\*$/, "");
      const cleanTarget = targets[0].replace(/\*$/, "");
      aliases.push({
        prefix: cleanPrefix,
        targetDir: path.posix.join(baseUrl.replace(/\\/g, "/"), cleanTarget.replace(/\\/g, "/")),
      });
    }
    return aliases;
  } catch {
    return [];
  }
}

export class DependencyGraph {
  private forward = new Map<string, Map<string, { specifiers: string[]; line: number }>>();
  private reverse = new Map<string, Set<string>>();
  private externalByFile = new Map<string, Array<{ package: string; specifiers: string[]; line: number }>>();
  private allFiles = new Set<string>();

  private constructor(private rootDir: string) {}

  static async build(rootDir: string, filePattern?: string): Promise<DependencyGraph> {
    const resolvedRoot = path.resolve(rootDir);
    const index = getSymbolIndex(resolvedRoot);
    await index.refresh(filePattern);

    const graph = new DependencyGraph(resolvedRoot);
    const aliases = loadTsPathAliases(resolvedRoot);
    const entries = index.getIndexedFiles();
    const knownFiles = new Set(entries.map((e) => e.file));

    for (const { file } of entries) {
      graph.allFiles.add(file);
      graph.forward.set(file, new Map());
      graph.reverse.set(file, new Set());
      graph.externalByFile.set(file, []);
    }

    for (const { file, entry } of entries) {
      graph.addFileImports(file, entry, knownFiles, aliases);
    }

    return graph;
  }

  private resolveInternalTarget(
    fromFile: string,
    spec: string,
    knownFiles: Set<string>,
    aliases: Array<{ prefix: string; targetDir: string }>,
  ): string | null {
    // 1. Check tsconfig path aliases (e.g. `@/utils/foo` -> `src/utils/foo`)
    let candidateBase: string | null = null;
    for (const alias of aliases) {
      if (spec.startsWith(alias.prefix)) {
        const rest = spec.slice(alias.prefix.length);
        candidateBase = path.posix.normalize(path.posix.join(alias.targetDir, rest));
        break;
      }
    }

    // 2. Relative JS/TS import (`./foo.js`, `../bar`)
    if (!candidateBase && (spec.startsWith("./") || spec.startsWith("../") || spec === ".")) {
      const fromDir = path.posix.dirname(fromFile);
      candidateBase = path.posix.normalize(path.posix.join(fromDir, spec));
    }

    // 3. Python dotted import (`src.auth` or `.auth`)
    if (!candidateBase && fromFile.endsWith(".py")) {
      if (spec.startsWith(".")) {
        const dots = spec.match(/^\.+/)?.[0].length ?? 1;
        let dir = path.posix.dirname(fromFile);
        for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
        const mod = spec.slice(dots).replace(/\./g, "/");
        candidateBase = mod ? path.posix.join(dir, mod) : dir;
      } else {
        const asPath = spec.replace(/\./g, "/");
        if (knownFiles.has(`${asPath}.py`) || knownFiles.has(`${asPath}/__init__.py`)) {
          candidateBase = asPath;
        }
      }
    }

    if (!candidateBase) return null;

    // Exact match
    if (knownFiles.has(candidateBase)) return candidateBase;

    // TypeScript ESM `.js` / `.jsx` / `.mjs` -> `.ts` / `.tsx` / `.mts` mapping
    const mappedTs = candidateBase
      .replace(/\.js$/, ".ts")
      .replace(/\.jsx$/, ".tsx")
      .replace(/\.mjs$/, ".mts")
      .replace(/\.cjs$/, ".cts");
    if (mappedTs !== candidateBase && knownFiles.has(mappedTs)) return mappedTs;
    if (candidateBase.endsWith(".js")) {
      const tsxAlt = candidateBase.replace(/\.js$/, ".tsx");
      if (knownFiles.has(tsxAlt)) return tsxAlt;
    }

    // Extensionless resolution + index file
    for (const ext of RESOLVE_EXTS) {
      if (knownFiles.has(`${candidateBase}${ext}`)) return `${candidateBase}${ext}`;
    }
    for (const ext of RESOLVE_EXTS) {
      const idx = path.posix.join(candidateBase, `index${ext}`);
      if (knownFiles.has(idx)) return idx;
    }
    if (knownFiles.has(path.posix.join(candidateBase, "__init__.py"))) {
      return path.posix.join(candidateBase, "__init__.py");
    }

    return null;
  }

  private addFileImports(
    fromFile: string,
    entry: IndexedFileEntry,
    knownFiles: Set<string>,
    aliases: Array<{ prefix: string; targetDir: string }>,
  ): void {
    for (const imp of entry.imports) {
      const target = this.resolveInternalTarget(fromFile, imp.source, knownFiles, aliases);
      if (target) {
        if (target !== fromFile) {
          this.forward.get(fromFile)?.set(target, {
            specifiers: imp.specifiers,
            line: imp.line,
          });
          this.reverse.get(target)?.add(fromFile);
        }
      } else if (!imp.source.startsWith("./") && !imp.source.startsWith("../")) {
        const pkgName = imp.source.startsWith("@")
          ? imp.source.split("/").slice(0, 2).join("/")
          : imp.source.split("/")[0];
        this.externalByFile.get(fromFile)?.push({
          package: pkgName,
          specifiers: imp.specifiers,
          line: imp.line,
        });
      }
    }
  }

  normalizeFileArg(fileArg: string): string {
    const abs = path.isAbsolute(fileArg) ? fileArg : path.resolve(this.rootDir, fileArg);
    return path.relative(this.rootDir, abs).replace(/\\/g, "/");
  }

  private collectTransitive(startFiles: string[], adj: Map<string, Set<string>>, maxDepth = 10): string[] {
    const visited = new Set<string>();
    const queue: Array<{ file: string; depth: number }> = startFiles.map((f) => ({
      file: f,
      depth: 0,
    }));
    const startSet = new Set(startFiles);

    while (queue.length > 0) {
      const { file, depth } = queue.shift()!;
      if (depth >= maxDepth) continue;
      const neighbors = adj.get(file);
      if (!neighbors) continue;

      for (const next of neighbors) {
        if (!visited.has(next) && !startSet.has(next)) {
          visited.add(next);
          queue.push({ file: next, depth: depth + 1 });
        }
      }
    }

    return [...visited].sort();
  }

  getFileDependencies(fileArg: string, maxDepth = 5): FileDependenciesResult {
    const rel = this.normalizeFileArg(fileArg);
    const fwdMap = this.forward.get(rel);
    const directImports = fwdMap
      ? [...fwdMap.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([target, info]) => ({
            target,
            specifiers: info.specifiers,
            line: info.line,
          }))
      : [];

    const directDependents = [...(this.reverse.get(rel) ?? [])].sort();
    const transitiveDependents = this.collectTransitive([rel], this.reverse, maxDepth);

    return {
      file: rel,
      directImports,
      externalImports: this.externalByFile.get(rel) ?? [],
      directDependents,
      transitiveDependents,
    };
  }

  analyzeImpact(fileArgs: string[], maxDepth = 8): ImpactAnalysisResult {
    const changedFiles = fileArgs.map((f) => this.normalizeFileArg(f));
    const directSet = new Set<string>();
    for (const f of changedFiles) {
      for (const dep of this.reverse.get(f) ?? []) {
        if (!changedFiles.includes(dep)) directSet.add(dep);
      }
    }
    const transitiveDependents = this.collectTransitive(changedFiles, this.reverse, maxDepth);
    const impactedTests = transitiveDependents.filter((f) =>
      /(?:^|\/)(?:tests?|__tests__)\/|(?:\.test\.|\.spec\.|_test\.)/i.test(f),
    );

    return {
      changedFiles,
      directDependents: [...directSet].sort(),
      transitiveDependents,
      impactedTests,
    };
  }

  detectCycles(): string[][] {
    const WHITE = 0;
    const GRAY = 1;
    const BLACK = 2;
    const color = new Map<string, number>();
    const stack: string[] = [];
    const cycles: string[][] = [];
    const seenCycleKeys = new Set<string>();

    const dfs = (u: string) => {
      color.set(u, GRAY);
      stack.push(u);

      const neighbors = [...(this.forward.get(u)?.keys() ?? [])].sort();
      for (const v of neighbors) {
        const c = color.get(v) ?? WHITE;
        if (c === GRAY) {
          const idx = stack.indexOf(v);
          const cycle = [...stack.slice(idx), v];
          const minNode = cycle.slice(0, -1).reduce((m, cur) => (cur < m ? cur : m));
          const minIdx = cycle.indexOf(minNode);
          const norm = [...cycle.slice(minIdx, -1), ...cycle.slice(0, minIdx), minNode];
          const key = norm.join("->");
          if (!seenCycleKeys.has(key)) {
            seenCycleKeys.add(key);
            cycles.push(cycle);
          }
        } else if (c === WHITE) {
          dfs(v);
        }
      }

      stack.pop();
      color.set(u, BLACK);
    };

    for (const f of [...this.allFiles].sort()) {
      if ((color.get(f) ?? WHITE) === WHITE) {
        dfs(f);
      }
    }

    return cycles;
  }

  getOverview(options: { includeMermaid?: boolean } = {}): DependencyOverview {
    let internalEdges = 0;
    for (const m of this.forward.values()) internalEdges += m.size;

    const pkgCounts = new Map<string, Set<string>>();
    for (const [file, exts] of this.externalByFile.entries()) {
      for (const e of exts) {
        let s = pkgCounts.get(e.package);
        if (!s) {
          s = new Set<string>();
          pkgCounts.set(e.package, s);
        }
        s.add(file);
      }
    }

    const externalPackages = [...pkgCounts.entries()]
      .map(([name, files]) => ({ name, usedByCount: files.size }))
      .sort((a, b) => b.usedByCount - a.usedByCount || a.name.localeCompare(b.name));

    const hubFiles = [...this.allFiles]
      .map((file) => ({
        file,
        importedByCount: this.reverse.get(file)?.size ?? 0,
        importsCount: this.forward.get(file)?.size ?? 0,
      }))
      .sort((a, b) => b.importedByCount - a.importedByCount || b.importsCount - a.importsCount)
      .slice(0, 10);

    const entrypoints = [...this.allFiles]
      .filter((f) => (this.reverse.get(f)?.size ?? 0) === 0 && (this.forward.get(f)?.size ?? 0) > 0)
      .sort();

    const cycles = this.detectCycles();

    let mermaid: string | undefined;
    if (options.includeMermaid) {
      const lines = ["flowchart LR"];
      const edgeLimit = 40;
      let count = 0;
      for (const from of [...this.allFiles].sort()) {
        for (const to of [...(this.forward.get(from)?.keys() ?? [])].sort()) {
          if (count >= edgeLimit) break;
          const idA = from.replace(/[^a-zA-Z0-9_]/g, "_");
          const idB = to.replace(/[^a-zA-Z0-9_]/g, "_");
          lines.push(`  ${idA}["${from}"] --> ${idB}["${to}"]`);
          count++;
        }
        if (count >= edgeLimit) break;
      }
      mermaid = lines.join("\n");
    }

    return {
      totalFiles: this.allFiles.size,
      internalEdges,
      externalPackages,
      hubFiles,
      entrypoints,
      cycleCount: cycles.length,
      mermaid,
    };
  }
}
