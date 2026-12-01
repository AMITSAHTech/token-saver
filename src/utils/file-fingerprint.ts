/**
 * File Content Fingerprinting Engine (ISSUE-41).
 *
 * Computes SHA-256 hashes of file contents and tracks which exact slices
 * `(path, sliceKey)` have already been delivered to the agent at the current
 * `compactionEpoch`, allowing redundant re-reads of unchanged files to be
 * skipped with a ~25-token stub while immediately detecting external edits
 * or post-compaction amnesia.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface FileReadRecord {
  filePath: string;
  sliceKey: string;
  sha256: string;
  tokensEmitted: number;
  compactionEpoch: number;
  readCount: number;
  lastReadAt: number;
}

export type FingerprintCheckOutcome =
  | { status: "first_read"; sha256: string }
  | {
      status: "unchanged_hit";
      sha256: string;
      previousTokens: number;
      tokensSaved: number;
      stubMessage: string;
    }
  | { status: "modified_since_read"; sha256: string; previousSha256: string };

export function hashContent(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
}

export function hashFileOnDisk(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return hashContent(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

export class FileFingerprintTracker {
  private records = new Map<string, FileReadRecord>();
  private totalSkippedReads = 0;
  private totalTokensSaved = 0;

  constructor(initialRecords?: Record<string, FileReadRecord>) {
    if (initialRecords) {
      for (const [k, v] of Object.entries(initialRecords)) {
        this.records.set(k, v);
      }
    }
  }

  private makeKey(absPath: string, sliceKey: string): string {
    return `${path.resolve(absPath).toLowerCase()}::${sliceKey}`;
  }

  check(
    absPath: string,
    sliceKey: string,
    content: string | Buffer,
    options: { force?: boolean; compactionEpoch?: number } = {},
  ): FingerprintCheckOutcome {
    const sha256 = hashContent(content);
    const key = this.makeKey(absPath, sliceKey);
    const prev = this.records.get(key);
    const epoch = options.compactionEpoch ?? 0;

    if (!prev || options.force || prev.compactionEpoch !== epoch) {
      return { status: "first_read", sha256 };
    }

    if (prev.sha256 === sha256) {
      const stubTokens = 28;
      const saved = Math.max(0, prev.tokensEmitted - stubTokens);
      this.totalSkippedReads += 1;
      this.totalTokensSaved += saved;
      prev.readCount += 1;
      prev.lastReadAt = Date.now();
      return {
        status: "unchanged_hit",
        sha256,
        previousTokens: prev.tokensEmitted,
        tokensSaved: saved,
        stubMessage: `[UNCHANGED — skipped re-read, saved ~${saved} tokens] ${path.basename(absPath)} (${sliceKey}) is identical (sha256:${sha256}) to your earlier read. Reuse from context or pass force=true if needed.`,
      };
    }

    return {
      status: "modified_since_read",
      sha256,
      previousSha256: prev.sha256,
    };
  }

  record(params: {
    absPath: string;
    sliceKey: string;
    sha256: string;
    tokensEmitted: number;
    compactionEpoch?: number;
  }): void {
    const key = this.makeKey(params.absPath, params.sliceKey);
    const prev = this.records.get(key);
    this.records.set(key, {
      filePath: path.resolve(params.absPath),
      sliceKey: params.sliceKey,
      sha256: params.sha256,
      tokensEmitted: params.tokensEmitted,
      compactionEpoch: params.compactionEpoch ?? 0,
      readCount: (prev?.readCount ?? 0) + 1,
      lastReadAt: Date.now(),
    });
  }

  exportRecords(): Record<string, FileReadRecord> {
    return Object.fromEntries(this.records.entries());
  }

  getStats(): {
    trackedSlices: number;
    skippedReads: number;
    tokensSaved: number;
  } {
    return {
      trackedSlices: this.records.size,
      skippedReads: this.totalSkippedReads,
      tokensSaved: this.totalTokensSaved,
    };
  }

  clear(): void {
    this.records.clear();
    this.totalSkippedReads = 0;
    this.totalTokensSaved = 0;
  }
}

export const sharedFileFingerprints = new FileFingerprintTracker();
