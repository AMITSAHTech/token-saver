import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSourceFileAst } from "../src/ast/parser.js";
import { CodebaseSymbolIndex } from "../src/ast/symbol-index.js";

describe("AST Parser & Incremental Symbol Index (ISSUE-02)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("extracts exact TypeScript AST symbols, methods, interfaces, imports, and line spans", () => {
    const code = [
      'import { z } from "zod";',
      "",
      "export interface UserRecord {",
      "  id: string;",
      "  email: string;",
      "}",
      "",
      "export class AuthService {",
      "  /** Verify bearer token */",
      "  async verifyToken(token: string): Promise<boolean> {",
      "    const brace = \"}\";",
      "    return token.length > 0;",
      "  }",
      "}",
      "",
      "export const hashPassword = (pw: string): string => {",
      "  return pw;",
      "};",
    ].join("\n");

    const ast = parseSourceFileAst(code, "src/auth.ts");
    expect(ast.imports).toHaveLength(1);
    expect(ast.imports[0].source).toBe("zod");

    const iface = ast.symbols.find((s) => s.name === "UserRecord");
    expect(iface?.kind).toBe("interface");
    expect(iface?.exported).toBe(true);
    expect(iface?.startLine).toBe(3);
    expect(iface?.endLine).toBe(6);

    const method = ast.symbols.find((s) => s.qualifiedName === "AuthService.verifyToken");
    expect(method?.kind).toBe("method");
    expect(method?.startLine).toBe(10);
    expect(method?.endLine).toBe(13);
    expect(method?.docSummary).toBe("Verify bearer token");

    const arrowFn = ast.symbols.find((s) => s.name === "hashPassword");
    expect(arrowFn?.kind).toBe("function");
    expect(arrowFn?.exported).toBe(true);
    expect(arrowFn?.startLine).toBe(16);
    expect(arrowFn?.endLine).toBe(18);
  });

  it("extracts Python classes, methods, and functions with indentation-based spans", () => {
    const py = [
      "from typing import Optional",
      "",
      "class Worker:",
      "    def run(self, job_id: str) -> bool:",
      "        # comment",
      "        return True",
      "",
      "def helper_fn(x: int) -> int:",
      "    return x + 1",
    ].join("\n");

    const ast = parseSourceFileAst(py, "worker.py");
    expect(ast.imports[0].source).toBe("typing");

    const cls = ast.symbols.find((s) => s.name === "Worker");
    expect(cls?.kind).toBe("class");
    expect(cls?.startLine).toBe(3);
    expect(cls?.endLine).toBe(6);

    const method = ast.symbols.find((s) => s.qualifiedName === "Worker.run");
    expect(method?.kind).toBe("method");
    expect(method?.startLine).toBe(4);
    expect(method?.endLine).toBe(6);

    const fn = ast.symbols.find((s) => s.name === "helper_fn");
    expect(fn?.kind).toBe("function");
    expect(fn?.startLine).toBe(8);
    expect(fn?.endLine).toBe(9);
  });

  it("extracts Go/Rust symbols ignoring braces inside strings and comments", () => {
    const goCode = [
      "package main",
      "",
      "func BuildQuery(name string) string {",
      '  // ignored } comment',
      '  s := "{}"',
      "  return s + name",
      "}",
      "",
      "type Config struct {",
      "  Port int",
      "}",
    ].join("\n");

    const ast = parseSourceFileAst(goCode, "main.go");
    const fn = ast.symbols.find((s) => s.name === "BuildQuery");
    expect(fn?.startLine).toBe(3);
    expect(fn?.endLine).toBe(7);
    expect(fn?.exported).toBe(true);

    const st = ast.symbols.find((s) => s.name === "Config");
    expect(st?.kind).toBe("class");
    expect(st?.startLine).toBe(9);
    expect(st?.endLine).toBe(11);
  });

  it("incrementally indexes workspace files, persists cache, and prunes deleted files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-ast-idx-"));
    tempDirs.push(tmpDir);

    const fileA = path.join(tmpDir, "a.ts");
    const fileB = path.join(tmpDir, "b.ts");
    fs.writeFileSync(fileA, "export function alphaTask() { return 1; }\n", "utf-8");
    fs.writeFileSync(fileB, "function internalBeta() { return 2; }\n", "utf-8");

    const idx = new CodebaseSymbolIndex(tmpDir);
    const first = await idx.lookup("alphaTask");
    expect(first.stats.reParsedFiles).toBe(2);
    expect(first.stats.cacheHits).toBe(0);
    expect(first.results[0].symbol.name).toBe("alphaTask");

    // Second run with no changes -> 100% cache hits
    const idxReloaded = new CodebaseSymbolIndex(tmpDir);
    const second = await idxReloaded.lookup("internalBeta");
    expect(second.stats.reParsedFiles).toBe(0);
    expect(second.stats.cacheHits).toBe(2);
    expect(second.results[0].symbol.name).toBe("internalBeta");

    // exportedOnly excludes internalBeta
    const exportedRes = await idxReloaded.lookup("Beta", { exportedOnly: true });
    expect(exportedRes.results).toHaveLength(0);

    // Delete fileB -> pruned cleanly
    fs.unlinkSync(fileB);
    const afterDelete = await idxReloaded.lookup("internalBeta");
    expect(afterDelete.results).toHaveLength(0);
    expect(afterDelete.stats.totalFiles).toBe(1);

    // File outline works cleanly
    const outline = idxReloaded.getFileOutline("a.ts");
    expect(outline.symbols.map((s) => s.name)).toContain("alphaTask");
  });
});
