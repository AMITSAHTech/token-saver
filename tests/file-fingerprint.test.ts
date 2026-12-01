import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileFingerprintTracker } from "../src/utils/file-fingerprint.js";
import { processHookPayload } from "../src/hooks/lifecycle-hook.js";

describe("File Content Fingerprinting (ISSUE-41)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("skips unchanged re-reads, detects file modifications, and invalidates across compactionEpoch", () => {
    const tracker = new FileFingerprintTracker();
    const filePath = "/repo/src/auth.ts";
    const v1 = "export function auth() { return true; }\n".repeat(40);

    // 1. First read
    const c1 = tracker.check(filePath, "range:1-40", v1, { compactionEpoch: 0 });
    expect(c1.status).toBe("first_read");
    tracker.record({
      absPath: filePath,
      sliceKey: "range:1-40",
      sha256: c1.sha256,
      tokensEmitted: 400,
      compactionEpoch: 0,
    });

    // 2. Identical slice & unchanged content -> unchanged_hit!
    const c2 = tracker.check(filePath, "range:1-40", v1, { compactionEpoch: 0 });
    expect(c2.status).toBe("unchanged_hit");
    if (c2.status === "unchanged_hit") {
      expect(c2.tokensSaved).toBeGreaterThan(300);
      expect(c2.stubMessage).toContain("UNCHANGED");
    }

    // 3. Different slice of same file -> NOT skipped
    const cDiffSlice = tracker.check(filePath, "range:41-80", v1, { compactionEpoch: 0 });
    expect(cDiffSlice.status).toBe("first_read");

    // 4. force=true bypasses skip
    const cForced = tracker.check(filePath, "range:1-40", v1, { force: true, compactionEpoch: 0 });
    expect(cForced.status).toBe("first_read");

    // 5. Compaction epoch change prevents post-compaction amnesia
    const cCompacted = tracker.check(filePath, "range:1-40", v1, { compactionEpoch: 1 });
    expect(cCompacted.status).toBe("first_read");

    // 6. Content modified on disk -> modified_since_read
    const v2 = v1 + "\nexport function logout() {}\n";
    const cMod = tracker.check(filePath, "range:1-40", v2, { compactionEpoch: 0 });
    expect(cMod.status).toBe("modified_since_read");
  });

  it("blocks redundant unchanged read_file calls via PreToolUse hook, and allows after file edit", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-fp-hook-"));
    tempDirs.push(tmpDir);
    const stateDir = path.join(tmpDir, "state");
    const targetFile = path.join(tmpDir, "app.ts");

    fs.writeFileSync(targetFile, "export const x = 1;\n".repeat(30), "utf-8");

    // 1. Initial read allowed
    const pre1 = processHookPayload(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-fp",
        cwd: tmpDir,
        toolCall: { name: "read_file", args: { path: targetFile } },
      },
      { stateDir },
    );
    expect(pre1.decision).toBe("allow");

    // PostToolUse records SHA-256
    processHookPayload(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-fp",
        cwd: tmpDir,
        toolCall: { name: "read_file", args: { path: targetFile } },
      },
      { stateDir },
    );

    // 2. Unchanged file -> PreToolUse denies redundant re-read
    const pre2 = processHookPayload(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-fp",
        cwd: tmpDir,
        toolCall: { name: "read_file", args: { path: targetFile } },
      },
      { stateDir },
    );
    expect(pre2.decision).toBe("deny");
    expect(String(pre2.reason)).toContain("UNCHANGED");

    // 3. File modified on disk -> PreToolUse allows reading updated file!
    fs.writeFileSync(targetFile, "export const x = 2;\n".repeat(30), "utf-8");
    const pre3 = processHookPayload(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-fp",
        cwd: tmpDir,
        toolCall: { name: "read_file", args: { path: targetFile } },
      },
      { stateDir },
    );
    expect(pre3.decision).toBe("allow");
  });
});
