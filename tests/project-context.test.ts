import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateProjectContext, isProjectContextStale } from "../src/context/project-context.js";
import { auditPromptCache } from "../src/cache/prompt-optimizer.js";
import { processHookPayload } from "../src/hooks/lifecycle-hook.js";

describe("Auto-Generated Project Context (ISSUE-05)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("generates prompt-cache-clean .token-saver/context.md with stack, commands, and AST symbols", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-proj-ctx-"));
    tempDirs.push(tmpDir);

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({
        name: "demo-api",
        description: "Fast payment API service",
        scripts: { build: "tsc", test: "vitest run", lint: "eslint ." },
        dependencies: { zod: "^3.24.0" },
        devDependencies: { typescript: "^5.7.0" },
      }),
      "utf-8",
    );
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "src", "index.ts"),
      "export function startServer() {}\nexport class PaymentRouter {}\n",
      "utf-8",
    );

    const first = await generateProjectContext(tmpDir, { maxTokens: 800 });
    expect(first.regenerated).toBe(true);
    expect(first.tokens).toBeLessThanOrEqual(800);
    expect(first.content).toContain("# Project Context: demo-api");
    expect(first.content).toContain("TypeScript");
    expect(first.content).toContain("npm run test");
    expect(first.content).toContain("startServer");
    expect(first.content).toContain("PaymentRouter");

    // Verify zero dynamic timestamps/UUIDs that would break KV prompt caching
    const audit = auditPromptCache({ system: first.content }, { minCacheTokens: 0 });
    expect(audit.issues).toHaveLength(0);
    expect(audit.score).toBe(100);

    // Second run with no changes -> reuses cached context.md
    const second = await generateProjectContext(tmpDir, { maxTokens: 800 });
    expect(second.regenerated).toBe(false);
    expect(second.sourceHash).toBe(first.sourceHash);

    // Adding a new exported symbol invalidates fingerprint and regenerates
    fs.writeFileSync(
      path.join(tmpDir, "src", "billing.ts"),
      "export function createInvoice() {}\n",
      "utf-8",
    );
    const third = await generateProjectContext(tmpDir, { maxTokens: 800 });
    expect(third.regenerated).toBe(true);
    expect(third.content).toContain("createInvoice");
  });

  it("reports staleness and surfaces context hint on SessionStart", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-proj-ctx-hook-"));
    tempDirs.push(tmpDir);

    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "app" }), "utf-8");
    await generateProjectContext(tmpDir);

    const fresh = isProjectContextStale(tmpDir);
    expect(fresh.exists).toBe(true);
    expect(fresh.stale).toBe(false);

    const hookRes = processHookPayload({ hookEventName: "SessionStart", cwd: tmpDir });
    expect(hookRes.injectSteps).toBeDefined();
    const msg = (hookRes.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]
      .systemMessage.systemMessage;
    expect(msg).toContain("context.md");
  });
});
