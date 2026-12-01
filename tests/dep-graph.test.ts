import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DependencyGraph } from "../src/ast/dep-graph.js";

describe("Dependency Graph & Impact Analyzer (ISSUE-03)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("resolves ESM .js->.ts imports, barrel re-exports, tsconfig path aliases, and impact analysis", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-dep-graph-"));
    tempDirs.push(tmpDir);

    fs.writeFileSync(
      path.join(tmpDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@/*": ["src/*"] },
        },
      }),
      "utf-8",
    );

    fs.mkdirSync(path.join(tmpDir, "src", "auth"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, "src", "auth", "token.ts"),
      'import { z } from "zod";\nexport function verifyToken() { return z.string(); }\n',
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, "src", "auth", "index.ts"),
      'export { verifyToken } from "./token.js";\n',
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, "src", "server.ts"),
      'import { verifyToken } from "@/auth/index";\nexport function handleReq() { return verifyToken(); }\n',
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, "tests", "server.test.ts"),
      'import { handleReq } from "../src/server.js";\nhandleReq();\n',
      "utf-8",
    );

    const graph = await DependencyGraph.build(tmpDir);

    // Direct + reverse + transitive checks for token.ts
    const tokenDeps = graph.getFileDependencies("src/auth/token.ts");
    expect(tokenDeps.externalImports.map((e) => e.package)).toContain("zod");
    expect(tokenDeps.directDependents).toEqual(["src/auth/index.ts"]);
    expect(tokenDeps.transitiveDependents).toEqual([
      "src/auth/index.ts",
      "src/server.ts",
      "tests/server.test.ts",
    ]);

    // Impact analysis identifies impacted tests automatically
    const impact = graph.analyzeImpact(["src/auth/token.ts"]);
    expect(impact.impactedTests).toEqual(["tests/server.test.ts"]);

    // Overview hubs & entrypoints
    const ov = graph.getOverview({ includeMermaid: true });
    expect(ov.totalFiles).toBe(4);
    expect(ov.internalEdges).toBe(3);
    expect(ov.entrypoints).toContain("tests/server.test.ts");
    expect(ov.cycleCount).toBe(0);
    expect(ov.mermaid).toContain("flowchart LR");
  });

  it("detects circular dependencies accurately", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-dep-cycle-"));
    tempDirs.push(tmpDir);

    fs.writeFileSync(path.join(tmpDir, "a.ts"), 'import { b } from "./b.js"; export const a = 1 + b;\n', "utf-8");
    fs.writeFileSync(path.join(tmpDir, "b.ts"), 'import { a } from "./a.js"; export const b = 2 + a;\n', "utf-8");

    const graph = await DependencyGraph.build(tmpDir);
    const cycles = graph.detectCycles();
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toEqual(["a.ts", "b.ts", "a.ts"]);
  });
});
