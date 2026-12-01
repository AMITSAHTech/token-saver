/**
 * Auto-Generated Project Context File Engine (ISSUE-05).
 *
 * Generates a compact, prompt-cache-safe `.token-saver/context.md` containing:
 * - Stack, runtime, and exact build/test/lint commands from project manifests
 * - High-signal directory layout
 * - AST Repo Map (entrypoints & key exported symbols per file via CodebaseSymbolIndex)
 * - Key configuration files detected
 *
 * Freshness is tracked separately in `.token-saver/context.meta.json` using a
 * deterministic fingerprint so `context.md` contains ZERO volatile timestamps
 * or hashes that could invalidate provider KV prompt caches.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getSymbolIndex } from "../ast/symbol-index.js";
import { estimateTokens } from "../utils/tokens.js";

export interface ProjectContextOptions {
  /** Max token budget for generated context.md (default: 1000) */
  maxTokens?: number;
  /** Force regeneration even if source fingerprint is unchanged */
  force?: boolean;
  /** Custom output path (default: <cwd>/.token-saver/context.md) */
  outPath?: string;
}

export interface ProjectContextResult {
  contextPath: string;
  metaPath: string;
  regenerated: boolean;
  tokens: number;
  sourceHash: string;
  content: string;
  commandsDetected: string[];
  moduleCount: number;
}

interface ManifestInfo {
  name: string;
  description?: string;
  stacks: string[];
  commands: string[];
  keyDeps: string[];
  configFiles: string[];
  manifestFingerprints: string[];
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return null;
  }
}

function inspectManifests(rootDir: string): ManifestInfo {
  const stacks: string[] = [];
  const commands: string[] = [];
  const keyDeps: string[] = [];
  const configFiles: string[] = [];
  const manifestFingerprints: string[] = [];
  let name = path.basename(rootDir);
  let description: string | undefined;

  const trackFile = (rel: string) => {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) return false;
    configFiles.push(rel);
    try {
      const st = fs.statSync(full);
      manifestFingerprints.push(`${rel}:${st.size}:${st.mtimeMs}`);
    } catch {
      manifestFingerprints.push(rel);
    }
    return true;
  };

  // Node / TypeScript
  if (trackFile("package.json")) {
    const pkg = readJsonSafe<{
      name?: string;
      description?: string;
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    }>(path.join(rootDir, "package.json"));

    if (pkg) {
      if (pkg.name) name = pkg.name;
      if (pkg.description) description = pkg.description.slice(0, 140);
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (allDeps.typescript || fs.existsSync(path.join(rootDir, "tsconfig.json"))) {
        stacks.push("TypeScript");
      } else {
        stacks.push("Node.js");
      }
      if (allDeps.react || allDeps.next) stacks.push(allDeps.next ? "Next.js" : "React");

      const priorityScripts = ["build", "test", "lint", "typecheck", "dev", "start"];
      for (const s of priorityScripts) {
        if (pkg.scripts?.[s]) {
          commands.push(`npm run ${s} (\`${pkg.scripts[s]}\`)`);
        }
      }
      for (const dep of Object.keys(pkg.dependencies ?? {}).slice(0, 10)) {
        keyDeps.push(dep);
      }
    }
  }

  trackFile("tsconfig.json");

  // Python
  if (trackFile("pyproject.toml")) {
    stacks.push("Python");
    const raw = fs.readFileSync(path.join(rootDir, "pyproject.toml"), "utf-8");
    if (/pytest/i.test(raw)) commands.push("pytest");
    if (/ruff/i.test(raw)) commands.push("ruff check .");
    if (/mypy/i.test(raw)) commands.push("mypy .");
  } else if (trackFile("requirements.txt")) {
    stacks.push("Python");
  }

  // Rust
  if (trackFile("Cargo.toml")) {
    stacks.push("Rust");
    commands.push("cargo build", "cargo test");
  }

  // Go
  if (trackFile("go.mod")) {
    stacks.push("Go");
    commands.push("go build ./...", "go test ./...");
  }

  // Dart / Flutter
  if (trackFile("pubspec.yaml")) {
    stacks.push("Dart/Flutter");
    commands.push("flutter test");
  }

  for (const extra of ["Dockerfile", "docker-compose.yml", "render.yaml", "vercel.json", "Makefile"]) {
    trackFile(extra);
  }

  return {
    name,
    description,
    stacks: [...new Set(stacks)],
    commands: [...new Set(commands)],
    keyDeps,
    configFiles,
    manifestFingerprints,
  };
}

export function isProjectContextStale(rootDir: string, contextPath?: string): {
  exists: boolean;
  stale: boolean;
  contextPath: string;
  metaPath: string;
} {
  const ctxPath = contextPath ?? path.join(rootDir, ".token-saver", "context.md");
  const metaPath = path.join(path.dirname(ctxPath), "context.meta.json");

  if (!fs.existsSync(ctxPath) || !fs.existsSync(metaPath)) {
    return { exists: fs.existsSync(ctxPath), stale: true, contextPath: ctxPath, metaPath };
  }

  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as {
      sourceHash?: string;
      manifestFingerprints?: string[];
    };
    const info = inspectManifests(rootDir);
    const sameManifests =
      JSON.stringify(meta.manifestFingerprints ?? []) === JSON.stringify(info.manifestFingerprints);
    return {
      exists: true,
      stale: !sameManifests,
      contextPath: ctxPath,
      metaPath,
    };
  } catch {
    return { exists: fs.existsSync(ctxPath), stale: true, contextPath: ctxPath, metaPath };
  }
}

/**
 * Build (or reuse if fresh) `.token-saver/context.md` for `rootDir`.
 */
export async function generateProjectContext(
  rootDir: string,
  options: ProjectContextOptions = {},
): Promise<ProjectContextResult> {
  const resolvedRoot = path.resolve(rootDir);
  const maxTokens = Math.max(250, options.maxTokens ?? 1000);
  const contextPath =
    options.outPath ?? path.join(resolvedRoot, ".token-saver", "context.md");
  const metaPath = path.join(path.dirname(contextPath), "context.meta.json");

  const manifest = inspectManifests(resolvedRoot);
  const index = getSymbolIndex(resolvedRoot);
  const refreshStats = await index.refresh();

  // Collect indexed files & symbols directly without result-count limits
  const fileEntries: Array<{
    file: string;
    lineCount: number;
    exportedSymbols: string[];
    allSymbols: string[];
  }> = [];

  for (const { file, entry } of index
    .getIndexedFiles()
    .sort((a, b) => a.file.localeCompare(b.file))) {
    const exported: string[] = [];
    const all: string[] = [];
    for (const sym of entry.symbols) {
      if (
        sym.kind === "function" ||
        sym.kind === "class" ||
        sym.kind === "interface" ||
        sym.kind === "type"
      ) {
        if (sym.exported) exported.push(sym.name);
        all.push(sym.name);
      }
    }
    fileEntries.push({
      file,
      lineCount: entry.lineCount,
      exportedSymbols: [...new Set(exported)],
      allSymbols: [...new Set(all)],
    });
  }

  // Deterministic content hash (stored in meta.json, NOT context.md)
  const hashInput = JSON.stringify({
    manifests: manifest.manifestFingerprints,
    files: fileEntries.map((f) => [f.file, f.exportedSymbols]),
    totalFiles: refreshStats.totalFiles,
  });
  const sourceHash = crypto.createHash("sha256").update(hashInput).digest("hex").slice(0, 16);

  if (!options.force && fs.existsSync(contextPath) && fs.existsSync(metaPath)) {
    const existingMeta = readJsonSafe<{ sourceHash?: string }>(metaPath);
    if (existingMeta?.sourceHash === sourceHash) {
      const existingContent = fs.readFileSync(contextPath, "utf-8");
      return {
        contextPath,
        metaPath,
        regenerated: false,
        tokens: estimateTokens(existingContent),
        sourceHash,
        content: existingContent,
        commandsDetected: manifest.commands,
        moduleCount: fileEntries.length,
      };
    }
  }

  // Group files by top-level directory for compact overview
  const dirCounts = new Map<string, number>();
  for (const f of fileEntries) {
    const top = f.file.includes("/") ? f.file.split("/")[0] + "/" : "(root)";
    dirCounts.set(top, (dirCounts.get(top) ?? 0) + 1);
  }

  // Prioritize entrypoints & modules with most exported symbols
  const rankedModules = fileEntries
    .slice()
    .sort((a, b) => {
      const aEntry = /\b(index|main|cli|app|server|gateway)\b/i.test(a.file) ? 10 : 0;
      const bEntry = /\b(index|main|cli|app|server|gateway)\b/i.test(b.file) ? 10 : 0;
      return (b.exportedSymbols.length + bEntry) - (a.exportedSymbols.length + aEntry) || a.file.localeCompare(b.file);
    });

  const renderWithModuleLimit = (modLimit: number): string => {
    const dirSummary = [...dirCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([d, c]) => `${d} (${c})`)
      .join(", ");

    const moduleLines = rankedModules.slice(0, modLimit).map((m) => {
      const syms = (m.exportedSymbols.length > 0 ? m.exportedSymbols : m.allSymbols).slice(0, 6);
      const more =
        (m.exportedSymbols.length > 0 ? m.exportedSymbols : m.allSymbols).length > 6
          ? ", ..."
          : "";
      return `- \`${m.file}\`: ${syms.join(", ")}${more}`;
    });

    const omittedMods =
      rankedModules.length > modLimit
        ? [`- ... (+${rankedModules.length - modLimit} more modules; use \`project_map\` or \`symbol_lookup\`)`]
        : [];

    const lines: string[] = [
      `# Project Context: ${manifest.name}`,
      ...(manifest.description ? [manifest.description] : []),
      "",
      `- **Stack:** ${manifest.stacks.join(", ") || "Unknown"}`,
      `- **Indexed modules:** ${fileEntries.length} (${refreshStats.totalSymbols} AST symbols)`,
      ...(dirSummary ? [`- **Directories:** ${dirSummary}`] : []),
      ...(manifest.keyDeps.length > 0 ? [`- **Core dependencies:** ${manifest.keyDeps.join(", ")}`] : []),
      ...(manifest.configFiles.length > 0 ? [`- **Config files:** ${manifest.configFiles.join(", ")}`] : []),
    ];

    if (manifest.commands.length > 0) {
      lines.push("", "## Commands", ...manifest.commands.map((c) => `- ${c}`));
    }

    if (moduleLines.length > 0) {
      lines.push("", "## Key Modules & Exported Symbols", ...moduleLines, ...omittedMods);
    }

    lines.push(
      "",
      "## Navigation Hint",
      "- Prefer `file_outline` + `smart_read(start_line, end_line)` or `symbol_lookup` instead of reading whole files.",
    );

    return lines.join("\n");
  };

  // Fit within maxTokens cleanly
  let content = renderWithModuleLimit(35);
  for (const cap of [35, 22, 14, 8, 4]) {
    content = renderWithModuleLimit(cap);
    if (estimateTokens(content) <= maxTokens) break;
  }

  fs.mkdirSync(path.dirname(contextPath), { recursive: true });
  fs.writeFileSync(contextPath, content, "utf-8");
  fs.writeFileSync(
    metaPath,
    JSON.stringify(
      {
        sourceHash,
        manifestFingerprints: manifest.manifestFingerprints,
        tokens: estimateTokens(content),
      },
      null,
      2,
    ),
    "utf-8",
  );

  return {
    contextPath,
    metaPath,
    regenerated: true,
    tokens: estimateTokens(content),
    sourceHash,
    content,
    commandsDetected: manifest.commands,
    moduleCount: fileEntries.length,
  };
}
