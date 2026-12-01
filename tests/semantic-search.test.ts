import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SemanticCodeSearchIndex } from "../src/ast/semantic-search.js";

describe("Semantic Code Search (BM25 + AST Chunks, ISSUE-06)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("ranks relevant AST symbol chunks from natural-language queries and domain synonyms", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sem-search-"));
    tempDirs.push(tmpDir);

    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, "src", "auth.ts"),
      [
        "export function verifyJwtExpiration(token: string, nowSec: number): boolean {",
        "  // Check bearer token expiry timestamp",
        "  return token.length > 0 && nowSec > 0;",
        "}",
        "",
        "export function formatDisplayName(name: string): string {",
        "  return name.trim();",
        "}",
      ].join("\n"),
      "utf-8",
    );

    fs.writeFileSync(
      path.join(tmpDir, "src", "postgres.ts"),
      [
        "export async function runSqlStatement(sql: string): Promise<string[]> {",
        "  // Execute PostgreSQL table query",
        "  return [sql];",
        "}",
      ].join("\n"),
      "utf-8",
    );

    const idx = new SemanticCodeSearchIndex(tmpDir);

    // 1. Multi-word natural language query finds exact AST symbol chunk
    const authHits = await idx.search("verify token expiration");
    expect(authHits.length).toBeGreaterThan(0);
    expect(authHits[0].file).toBe("src/auth.ts");
    expect(authHits[0].symbol).toBe("verifyJwtExpiration");
    expect(authHits[0].startLine).toBe(1);
    expect(authHits[0].endLine).toBe(4);

    // 2. Domain synonym expansion ("database query" -> "sql", "postgresql", "table")
    const dbHits = await idx.search("database query");
    expect(dbHits.length).toBeGreaterThan(0);
    expect(dbHits[0].file).toBe("src/postgres.ts");
    expect(dbHits[0].symbol).toBe("runSqlStatement");
  });

  it("chunks non-AST markdown/config files cleanly and updates on file edits", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sem-md-"));
    tempDirs.push(tmpDir);

    const docPath = path.join(tmpDir, "ARCHITECTURE.md");
    fs.writeFileSync(
      docPath,
      "# Caching Layer\nUse Redis and LRU cache for fast session lookups.\n",
      "utf-8",
    );

    const idx = new SemanticCodeSearchIndex(tmpDir);
    const hits1 = await idx.search("redis session cache");
    expect(hits1.length).toBeGreaterThan(0);
    expect(hits1[0].file).toBe("ARCHITECTURE.md");

    // Modify file and ensure fresh content is searchable
    fs.writeFileSync(
      docPath,
      "# Deployment Guide\nDeploy containers using Docker and Kubernetes.\n",
      "utf-8",
    );
    const hits2 = await idx.search("kubernetes container deploy");
    expect(hits2.length).toBeGreaterThan(0);
    expect(hits2[0].preview).toContain("Kubernetes");
  });
});
