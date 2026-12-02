/**
 * Last-Good-State Snapshot & Auto-Rollback Engine (ISSUE-24).
 *
 * Prevents destructive "patch piling" during retry loops by saving lightweight
 * per-file content snapshots at known-good checkpoints (e.g. before a risky edit
 * or after passing tests) and deterministically reverting broken edits when
 * circuit breakers trip or explicit rollback is requested.
 *
 * Works both inside Git repositories and in standalone directories.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";

export interface SnapshotFileEntry {
  relativePath: string;
  existed: boolean;
  sha256?: string;
  contentBase64?: string;
}

export interface GoodStateSnapshot {
  id: string;
  label: string;
  createdAt: number;
  gitHead?: string;
  files: SnapshotFileEntry[];
}

export interface SnapshotSummary {
  id: string;
  label: string;
  createdAt: number;
  fileCount: number;
  gitHead?: string;
}

export interface RollbackResult {
  success: boolean;
  snapshotId: string;
  label: string;
  dryRun: boolean;
  restoredFiles: string[];
  unchangedFiles: string[];
  skippedFiles: string[];
  message: string;
}

function getSnapshotsDir(rootDir: string): string {
  return path.join(rootDir, ".token-saver", "snapshots");
}

function getGitHead(rootDir: string): string | undefined {
  try {
    return execSync("git rev-parse --short HEAD", {
      cwd: rootDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function detectGitModifiedFiles(rootDir: string): string[] {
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
      .filter((rel) => rel && !rel.startsWith(".token-saver/"));
  } catch {
    return [];
  }
}

function hashBuffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

/**
 * Capture a reversible snapshot of explicit `files` or currently modified git files.
 */
export function captureGoodStateSnapshot(
  rootDir: string,
  options: { label?: string; files?: string[]; maxSnapshots?: number } = {},
): SnapshotSummary {
  const dir = getSnapshotsDir(rootDir);
  fs.mkdirSync(dir, { recursive: true });

  const targets = (
    options.files && options.files.length > 0
      ? options.files
      : detectGitModifiedFiles(rootDir)
  ).map((f) => f.replace(/\\/g, "/"));

  const entries: SnapshotFileEntry[] = [];
  for (const rel of [...new Set(targets)]) {
    const abs = path.resolve(rootDir, rel);
    if (!abs.startsWith(path.resolve(rootDir))) continue;
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const buf = fs.readFileSync(abs);
      entries.push({
        relativePath: rel,
        existed: true,
        sha256: hashBuffer(buf),
        contentBase64: buf.toString("base64"),
      });
    } else {
      entries.push({
        relativePath: rel,
        existed: false,
      });
    }
  }

  const now = Date.now();
  const id = `snap-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const snapshot: GoodStateSnapshot = {
    id,
    label: options.label?.trim() || "good-state",
    createdAt: now,
    gitHead: getGitHead(rootDir),
    files: entries,
  };

  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(snapshot), "utf-8");
  fs.writeFileSync(path.join(dir, "LATEST"), id, "utf-8");

  // Retain at most maxSnapshots to keep disk usage bounded
  const keepMax = options.maxSnapshots ?? 15;
  const allSnapFiles = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  if (allSnapFiles.length > keepMax) {
    for (const stale of allSnapFiles.slice(0, allSnapFiles.length - keepMax)) {
      fs.rmSync(path.join(dir, stale), { force: true });
    }
  }

  return {
    id,
    label: snapshot.label,
    createdAt: snapshot.createdAt,
    fileCount: entries.length,
    gitHead: snapshot.gitHead,
  };
}

/**
 * List available good-state snapshots (most recent first).
 */
export function listSnapshots(rootDir: string): SnapshotSummary[] {
  const dir = getSnapshotsDir(rootDir);
  if (!fs.existsSync(dir)) return [];

  const summaries: SnapshotSummary[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const snap = JSON.parse(
        fs.readFileSync(path.join(dir, file), "utf-8"),
      ) as GoodStateSnapshot;
      summaries.push({
        id: snap.id,
        label: snap.label,
        createdAt: snap.createdAt,
        fileCount: snap.files.length,
        gitHead: snap.gitHead,
      });
    } catch {
      // skip corrupt snapshot
    }
  }

  return summaries.sort((a, b) => b.createdAt - a.createdAt);
}

function loadSnapshot(rootDir: string, snapshotId?: string): GoodStateSnapshot | null {
  const dir = getSnapshotsDir(rootDir);
  if (!fs.existsSync(dir)) return null;

  let targetId = snapshotId?.trim();
  if (!targetId) {
    const latestFile = path.join(dir, "LATEST");
    if (fs.existsSync(latestFile)) {
      targetId = fs.readFileSync(latestFile, "utf-8").trim();
    } else {
      const list = listSnapshots(rootDir);
      targetId = list[0]?.id;
    }
  }
  if (!targetId) return null;

  const snapPath = path.join(dir, `${targetId}.json`);
  if (!fs.existsSync(snapPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(snapPath, "utf-8")) as GoodStateSnapshot;
  } catch {
    return null;
  }
}

/**
 * Restore workspace files to a recorded good-state snapshot.
 * Creates an automatic pre-rollback backup snapshot unless `dryRun` is true.
 */
export function rollbackToSnapshot(
  rootDir: string,
  options: { snapshotId?: string; files?: string[]; dryRun?: boolean } = {},
): RollbackResult {
  const snap = loadSnapshot(rootDir, options.snapshotId);
  if (!snap) {
    return {
      success: false,
      snapshotId: options.snapshotId ?? "latest",
      label: "",
      dryRun: Boolean(options.dryRun),
      restoredFiles: [],
      unchangedFiles: [],
      skippedFiles: [],
      message: "No good-state snapshot found to roll back to.",
    };
  }

  const filterSet =
    options.files && options.files.length > 0
      ? new Set(options.files.map((f) => f.replace(/\\/g, "/")))
      : null;

  const targetEntries = filterSet
    ? snap.files.filter((e) => filterSet.has(e.relativePath))
    : snap.files;

  const restoredFiles: string[] = [];
  const unchangedFiles: string[] = [];
  const skippedFiles: string[] = [];

  if (!options.dryRun && targetEntries.length > 0) {
    captureGoodStateSnapshot(rootDir, {
      label: `pre-rollback-${snap.id}`,
      files: targetEntries.map((e) => e.relativePath),
    });
  }

  for (const entry of targetEntries) {
    const abs = path.resolve(rootDir, entry.relativePath);
    if (!abs.startsWith(path.resolve(rootDir))) {
      skippedFiles.push(entry.relativePath);
      continue;
    }

    const existsNow = fs.existsSync(abs) && fs.statSync(abs).isFile();
    if (!entry.existed) {
      if (!existsNow) {
        unchangedFiles.push(entry.relativePath);
      } else {
        if (!options.dryRun) {
          fs.rmSync(abs, { force: true });
        }
        restoredFiles.push(entry.relativePath);
      }
      continue;
    }

    const buf = Buffer.from(entry.contentBase64 ?? "", "base64");
    const currentHash = existsNow ? hashBuffer(fs.readFileSync(abs)) : "";
    if (existsNow && currentHash === entry.sha256) {
      unchangedFiles.push(entry.relativePath);
      continue;
    }

    if (!options.dryRun) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, buf);
    }
    restoredFiles.push(entry.relativePath);
  }

  const modeTag = options.dryRun ? "[Dry-Run] Would restore" : "Rolled back";
  return {
    success: true,
    snapshotId: snap.id,
    label: snap.label,
    dryRun: Boolean(options.dryRun),
    restoredFiles,
    unchangedFiles,
    skippedFiles,
    message: `${modeTag} ${restoredFiles.length} file(s) to snapshot "${snap.label}" (${snap.id}); ${unchangedFiles.length} already matched.`,
  };
}

/**
 * Automatically roll back when consecutive failures cross `failureThreshold`.
 */
export function autoRollbackIfTripped(
  rootDir: string,
  consecutiveFailures: number,
  options: { failureThreshold?: number; snapshotId?: string; dryRun?: boolean } = {},
): RollbackResult | null {
  const threshold = options.failureThreshold ?? 3;
  if (consecutiveFailures < threshold) return null;
  return rollbackToSnapshot(rootDir, {
    snapshotId: options.snapshotId,
    dryRun: options.dryRun,
  });
}
