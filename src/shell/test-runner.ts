/**
 * Targeted Single-Test Runner & Delta Tracker (ISSUE-23).
 *
 * Automatically:
 * 1. Detects the project's test framework (vitest, jest, pytest, cargo, go, flutter, node_test).
 * 2. Maps modified source files -> impacted test files via DependencyGraph + naming conventions.
 * 3. Builds framework-native single-file / single-test-name commands.
 * 4. Compresses output via `compressShellOutput` and diffs consecutive runs (Delta Mode).
 */

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { DependencyGraph } from "../ast/dep-graph.js";

export type TestFramework =
  | "vitest"
  | "jest"
  | "pytest"
  | "go"
  | "cargo"
  | "flutter"
  | "node_test"
  | "unknown";

export interface TargetResolution {
  framework: TestFramework;
  testFiles: string[];
  command: string;
  reason: string;
}

export interface TestDeltaSummary {
  hasPrevious: boolean;
  newFailures: string[];
  resolvedFailures: string[];
  unchangedFailures: string[];
  currentFailures: string[];
}

export function detectTestFramework(rootDir: string): TestFramework {
  const pkgPath = path.join(rootDir, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      const testScript = pkg.scripts?.test ?? "";
      if (allDeps.vitest || /\bvitest\b/i.test(testScript)) return "vitest";
      if (allDeps.jest || /\bjest\b/i.test(testScript)) return "jest";
      if (/\bnode\s+--test\b/i.test(testScript)) return "node_test";
    } catch {
      // ignore malformed package.json
    }
  }

  if (
    fs.existsSync(path.join(rootDir, "pytest.ini")) ||
    fs.existsSync(path.join(rootDir, "pyproject.toml")) ||
    fs.existsSync(path.join(rootDir, "conftest.py"))
  ) {
    return "pytest";
  }
  if (fs.existsSync(path.join(rootDir, "Cargo.toml"))) return "cargo";
  if (fs.existsSync(path.join(rootDir, "go.mod"))) return "go";
  if (fs.existsSync(path.join(rootDir, "pubspec.yaml"))) return "flutter";
  return "unknown";
}

function getGitChangedFiles(rootDir: string): string[] {
  try {
    const out = execSync("git status --porcelain", {
      cwd: rootDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 3)
      .map((l) => l.slice(3).trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.test\.|\.spec\.|_test\.|^test_)/i;

function quoteArg(s: string): string {
  return /\s/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

export function buildTargetedTestCommand(options: {
  framework: TestFramework;
  testFiles: string[];
  testName?: string;
}): string {
  const filesStr = options.testFiles.map(quoteArg).join(" ");
  const name = options.testName?.trim();

  switch (options.framework) {
    case "vitest": {
      const base = filesStr ? `npx vitest run ${filesStr}` : "npx vitest run";
      return name ? `${base} -t "${name.replace(/"/g, '\\"')}"` : base;
    }
    case "jest": {
      const base = filesStr ? `npx jest ${filesStr}` : "npx jest";
      return name ? `${base} -t "${name.replace(/"/g, '\\"')}"` : base;
    }
    case "node_test": {
      const base = filesStr ? `node --test ${filesStr}` : "node --test";
      return name ? `${base} --test-name-pattern="${name.replace(/"/g, '\\"')}"` : base;
    }
    case "pytest": {
      const base = filesStr ? `pytest ${filesStr}` : "pytest";
      return name ? `${base} -k "${name.replace(/"/g, '\\"')}"` : base;
    }
    case "go": {
      const dirs =
        options.testFiles.length > 0
          ? [...new Set(options.testFiles.map((f) => `./${path.posix.dirname(f.replace(/\\/g, "/"))}`))]
              .map((d) => (d === "./." ? "." : d))
              .join(" ")
          : "./...";
      return name ? `go test ${dirs} -run "${name.replace(/"/g, '\\"')}"` : `go test ${dirs}`;
    }
    case "cargo": {
      return name ? `cargo test ${quoteArg(name)}` : "cargo test";
    }
    case "flutter": {
      const base = filesStr ? `flutter test ${filesStr}` : "flutter test";
      return name ? `${base} --name "${name.replace(/"/g, '\\"')}"` : base;
    }
    default:
      return "npm test";
  }
}

/**
 * Resolve which test files to run based on explicit `testFiles`, `changedFiles`,
 * git status, DependencyGraph reverse dependents, and test-filename matching.
 */
export async function resolveTargetedTestRun(
  rootDir: string,
  options: {
    framework?: TestFramework;
    testFiles?: string[];
    changedFiles?: string[];
    testName?: string;
    runAll?: boolean;
  } = {},
): Promise<TargetResolution> {
  const framework =
    options.framework && options.framework !== "unknown"
      ? options.framework
      : detectTestFramework(rootDir);

  if (options.runAll) {
    return {
      framework,
      testFiles: [],
      command: buildTargetedTestCommand({ framework, testFiles: [], testName: options.testName }),
      reason: "Explicitly running full test suite (all=true).",
    };
  }

  if (options.testFiles && options.testFiles.length > 0) {
    const normalized = options.testFiles.map((f) => f.replace(/\\/g, "/"));
    return {
      framework,
      testFiles: normalized,
      command: buildTargetedTestCommand({
        framework,
        testFiles: normalized,
        testName: options.testName,
      }),
      reason: `Explicitly targeting ${normalized.length} test file(s).`,
    };
  }

  const changed =
    options.changedFiles && options.changedFiles.length > 0
      ? options.changedFiles
      : getGitChangedFiles(rootDir);

  if (changed.length === 0) {
    return {
      framework,
      testFiles: [],
      command: buildTargetedTestCommand({ framework, testFiles: [], testName: options.testName }),
      reason: "No changed files detected; running suite" + (options.testName ? ` filtered by "${options.testName}"` : "."),
    };
  }

  const matchedTests = new Set<string>();

  // 1. Direct test files among changed files
  for (const f of changed) {
    const norm = f.replace(/\\/g, "/");
    if (TEST_FILE_RE.test(norm) && fs.existsSync(path.join(rootDir, norm))) {
      matchedTests.add(norm);
    }
  }

  // 2. AST DependencyGraph transitive test impact
  try {
    const graph = await DependencyGraph.build(rootDir);
    const impact = graph.analyzeImpact(changed);
    for (const t of impact.impactedTests) {
      matchedTests.add(t);
    }
  } catch {
    // non-fatal if graph fails
  }

  // 3. Naming convention fallback (`src/auth.ts` -> `tests/auth.test.ts` etc.)
  if (matchedTests.size === 0) {
    const overviewFiles = (() => {
      const results: string[] = [];
      const testsDir = path.join(rootDir, "tests");
      if (fs.existsSync(testsDir)) {
        for (const f of fs.readdirSync(testsDir)) {
          results.push(`tests/${f}`);
        }
      }
      return results;
    })();

    for (const cf of changed) {
      const stem = path.basename(cf, path.extname(cf)).toLowerCase();
      if (!stem || stem === "index") continue;
      for (const tf of overviewFiles) {
        if (tf.toLowerCase().includes(stem)) {
          matchedTests.add(tf);
        }
      }
    }
  }

  const targetList = [...matchedTests].sort();
  return {
    framework,
    testFiles: targetList,
    command: buildTargetedTestCommand({
      framework,
      testFiles: targetList,
      testName: options.testName,
    }),
    reason:
      targetList.length > 0
        ? `Auto-targeted ${targetList.length} test file(s) impacted by ${changed.length} changed file(s).`
        : "No impacted test files matched changed files; falling back to full suite.",
  };
}

/**
 * Extract failing test lines from compressed/raw test output and compute delta
 * against the previous run persisted in `.token-saver/last-test-run.json`.
 */
export function computeTestDelta(
  rootDir: string,
  testOutput: string,
  exitCode: number,
): TestDeltaSummary {
  const failureLines =
    exitCode === 0
      ? []
      : [...new Set(
          testOutput
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => /^(❯|×|✘|FAIL\b|FAILED\b|--- FAIL:|AssertionError:|Error:)/i.test(l))
            .map((l) => l.slice(0, 140)),
        )];

  const statePath = path.join(rootDir, ".token-saver", "last-test-run.json");
  let prevFailures: string[] | null = null;
  try {
    if (fs.existsSync(statePath)) {
      const prev = JSON.parse(fs.readFileSync(statePath, "utf-8")) as { failures?: string[] };
      if (Array.isArray(prev.failures)) prevFailures = prev.failures;
    }
  } catch {
    // ignore corrupt state
  }

  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(
      statePath,
      JSON.stringify({ updatedAt: Date.now(), exitCode, failures: failureLines }, null, 2),
      "utf-8",
    );
  } catch {
    // non-fatal
  }

  if (!prevFailures) {
    return {
      hasPrevious: false,
      newFailures: failureLines,
      resolvedFailures: [],
      unchangedFailures: [],
      currentFailures: failureLines,
    };
  }

  const prevSet = new Set(prevFailures);
  const currSet = new Set(failureLines);

  return {
    hasPrevious: true,
    newFailures: failureLines.filter((f) => !prevSet.has(f)),
    resolvedFailures: prevFailures.filter((f) => !currSet.has(f)),
    unchangedFailures: failureLines.filter((f) => prevSet.has(f)),
    currentFailures: failureLines,
  };
}
