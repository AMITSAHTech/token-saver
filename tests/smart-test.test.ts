import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  detectTestFramework,
  buildTargetedTestCommand,
  resolveTargetedTestRun,
  computeTestDelta,
} from "../src/shell/test-runner.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "token-saver-smart-test-"));
}

describe("Targeted Test Runner & Delta Mode (ISSUE-23)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("detectTestFramework", () => {
    it("detects vitest, jest, and node_test from package.json", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ devDependencies: { vitest: "^3.0.0" } }),
      );
      expect(detectTestFramework(tmpDir)).toBe("vitest");

      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ scripts: { test: "jest --coverage" } }),
      );
      expect(detectTestFramework(tmpDir)).toBe("jest");

      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ scripts: { test: "node --test" } }),
      );
      expect(detectTestFramework(tmpDir)).toBe("node_test");
    });

    it("detects pytest, cargo, go, flutter, and unknown", () => {
      expect(detectTestFramework(tmpDir)).toBe("unknown");

      fs.writeFileSync(path.join(tmpDir, "pytest.ini"), "[pytest]\n");
      expect(detectTestFramework(tmpDir)).toBe("pytest");
      fs.rmSync(path.join(tmpDir, "pytest.ini"));

      fs.writeFileSync(path.join(tmpDir, "Cargo.toml"), "[package]\nname = \"demo\"\n");
      expect(detectTestFramework(tmpDir)).toBe("cargo");
      fs.rmSync(path.join(tmpDir, "Cargo.toml"));

      fs.writeFileSync(path.join(tmpDir, "go.mod"), "module example.com/demo\n");
      expect(detectTestFramework(tmpDir)).toBe("go");
      fs.rmSync(path.join(tmpDir, "go.mod"));

      fs.writeFileSync(path.join(tmpDir, "pubspec.yaml"), "name: demo\n");
      expect(detectTestFramework(tmpDir)).toBe("flutter");
    });
  });

  describe("buildTargetedTestCommand", () => {
    it("builds framework-specific commands with files and testName filters", () => {
      expect(
        buildTargetedTestCommand({
          framework: "vitest",
          testFiles: ["tests/auth.test.ts"],
          testName: "rejects expired token",
        }),
      ).toBe('npx vitest run tests/auth.test.ts -t "rejects expired token"');

      expect(
        buildTargetedTestCommand({
          framework: "jest",
          testFiles: ["tests/my space.test.ts"],
          testName: "works",
        }),
      ).toBe('npx jest "tests/my space.test.ts" -t "works"');

      expect(
        buildTargetedTestCommand({
          framework: "node_test",
          testFiles: ["tests/unit.test.js"],
          testName: "handles edge case",
        }),
      ).toBe('node --test tests/unit.test.js --test-name-pattern="handles edge case"');

      expect(
        buildTargetedTestCommand({
          framework: "pytest",
          testFiles: ["tests/test_auth.py"],
          testName: "test_login",
        }),
      ).toBe('pytest tests/test_auth.py -k "test_login"');

      expect(
        buildTargetedTestCommand({
          framework: "go",
          testFiles: ["pkg/auth/auth_test.go", "pkg/auth/token_test.go"],
          testName: "TestVerify",
        }),
      ).toBe('go test ./pkg/auth -run "TestVerify"');

      expect(
        buildTargetedTestCommand({
          framework: "cargo",
          testFiles: [],
          testName: "auth_checks",
        }),
      ).toBe("cargo test auth_checks");

      expect(
        buildTargetedTestCommand({
          framework: "flutter",
          testFiles: ["test/widget_test.dart"],
          testName: "renders counter",
        }),
      ).toBe('flutter test test/widget_test.dart --name "renders counter"');

      expect(
        buildTargetedTestCommand({
          framework: "unknown",
          testFiles: [],
        }),
      ).toBe("npm test");
    });
  });

  describe("resolveTargetedTestRun", () => {
    it("honors runAll=true and explicit testFiles", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ devDependencies: { vitest: "^3.0.0" } }),
      );

      const allRes = await resolveTargetedTestRun(tmpDir, {
        testFiles: ["tests/a.test.ts"],
        runAll: true,
      });
      expect(allRes.testFiles).toEqual([]);
      expect(allRes.command).toBe("npx vitest run");

      const explicitRes = await resolveTargetedTestRun(tmpDir, {
        testFiles: ["tests\\a.test.ts"],
        testName: "should pass",
      });
      expect(explicitRes.testFiles).toEqual(["tests/a.test.ts"]);
      expect(explicitRes.command).toBe('npx vitest run tests/a.test.ts -t "should pass"');
    });

    it("resolves impacted test files via DependencyGraph from changedFiles", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ devDependencies: { vitest: "^3.0.0" } }),
      );
      fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "src", "core.ts"),
        "export const add = (a: number, b: number) => a + b;\n",
      );
      fs.writeFileSync(
        path.join(tmpDir, "tests", "math.test.ts"),
        'import { add } from "../src/core.js";\nconsole.log(add(1, 2));\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, "tests", "unrelated.test.ts"),
        "export const x = 1;\n",
      );

      const res = await resolveTargetedTestRun(tmpDir, {
        changedFiles: ["src/core.ts"],
      });
      expect(res.framework).toBe("vitest");
      expect(res.testFiles).toEqual(["tests/math.test.ts"]);
      expect(res.command).toBe("npx vitest run tests/math.test.ts");
    });

    it("falls back to test-filename stem matching when AST graph has no direct import edge", async () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ devDependencies: { vitest: "^3.0.0" } }),
      );
      fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "src", "billing.ts"), "export const x = 1;\n");
      fs.writeFileSync(path.join(tmpDir, "tests", "billing.test.ts"), "export const t = 1;\n");

      const res = await resolveTargetedTestRun(tmpDir, {
        changedFiles: ["src/billing.ts"],
      });
      expect(res.testFiles).toEqual(["tests/billing.test.ts"]);
    });
  });

  describe("computeTestDelta", () => {
    it("tracks first run, new/resolved/unchanged failures, and green clear", () => {
      const first = computeTestDelta(
        tmpDir,
        [
          "FAIL tests/a.test.ts",
          "❯ rejects invalid input",
          "AssertionError: expected 1 to be 2",
        ].join("\n"),
        1,
      );
      expect(first.hasPrevious).toBe(false);
      expect(first.currentFailures).toHaveLength(3);
      expect(first.newFailures).toHaveLength(3);

      const second = computeTestDelta(
        tmpDir,
        [
          "FAIL tests/a.test.ts",
          "❯ handles null header",
        ].join("\n"),
        1,
      );
      expect(second.hasPrevious).toBe(true);
      expect(second.unchangedFailures).toEqual(["FAIL tests/a.test.ts"]);
      expect(second.newFailures).toEqual(["❯ handles null header"]);
      expect(second.resolvedFailures).toEqual([
        "❯ rejects invalid input",
        "AssertionError: expected 1 to be 2",
      ]);

      const third = computeTestDelta(tmpDir, "All tests passed!", 0);
      expect(third.hasPrevious).toBe(true);
      expect(third.currentFailures).toEqual([]);
      expect(third.newFailures).toEqual([]);
      expect(third.resolvedFailures).toEqual([
        "FAIL tests/a.test.ts",
        "❯ handles null header",
      ]);
    });
  });
});
