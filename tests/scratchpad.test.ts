import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkspaceScratchpad } from "../src/context/scratchpad.js";
import { processHookPayload } from "../src/hooks/lifecycle-hook.js";

describe("External Scratchpad & Computation Ledger (ISSUE-16, ISSUE-42, ISSUE-43)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("persists goals, todos, verified facts, and computation ledger across restarts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-scratch-"));
    tempDirs.push(tmpDir);

    const pad1 = new WorkspaceScratchpad(tmpDir);
    pad1.setGoal("Refactor auth middleware without breaking existing JWT sessions");
    const t1 = pad1.upsertTodo({ id: "t1", text: "Audit token verification", status: "in_progress" });
    expect(t1.status).toBe("in_progress");
    pad1.upsertTodo({ id: "t1", status: "done" });
    pad1.upsertTodo({ id: "t2", text: "Update unit tests", status: "pending" });
    pad1.setFact("jwt_alg", "RS256 only");
    pad1.logWork({
      task: "audit_auth_module",
      outcome: "No HS256 fallback found",
      files: ["src/auth.ts"],
    });

    // Reload from disk in a fresh instance
    const pad2 = new WorkspaceScratchpad(tmpDir);
    const data = pad2.getData();
    expect(data.goal).toContain("Refactor auth middleware");
    expect(data.todos.find((t) => t.id === "t1")?.status).toBe("done");
    expect(data.facts.jwt_alg.value).toBe("RS256 only");
    expect(pad2.hasPendingWork()).toBe(true);

    // Ledger query finds completed work
    const hits = pad2.checkLedger("auth");
    expect(hits).toHaveLength(1);
    expect(hits[0].outcome).toBe("No HS256 fallback found");

    // Compact render & query filtering
    const compact = pad2.renderCompact(600);
    expect(compact).toContain("1/2 done");
    expect(compact).toContain("RS256 only");
    expect(fs.existsSync(pad2.getPaths().mdPath)).toBe(true);

    // Clear with keepFacts=true preserves verified facts
    pad2.clear(true);
    expect(pad2.getData().todos).toHaveLength(0);
    expect(pad2.getData().facts.jwt_alg.value).toBe("RS256 only");
  });

  it("surfaces active scratchpad hint on SessionStart when pending work exists", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-scratch-hook-"));
    tempDirs.push(tmpDir);

    const pad = new WorkspaceScratchpad(tmpDir);
    pad.upsertTodo({ text: "Finish migration", status: "in_progress" });

    const res = processHookPayload({ hookEventName: "SessionStart", cwd: tmpDir });
    expect(res.injectSteps).toBeDefined();
    const msg = (res.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]
      .systemMessage.systemMessage;
    expect(msg).toContain("scratchpad");
  });
});
