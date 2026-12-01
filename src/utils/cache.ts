/**
 * Session & Persistent LRU Cache for Token Saver operations (ISSUE-40).
 * Avoids re-reading / re-computing results across turns and sessions.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { LRUCache } from "lru-cache";

export interface CacheEntry<T = string> {
  data: T;
  timestamp: number;
  tokens_saved_estimate: number;
}

const DEFAULT_MAX = 500;
const DEFAULT_TTL = 1000 * 60 * 30; // 30 min

const cache = new LRUCache<string, CacheEntry>({
  max: DEFAULT_MAX,
  ttl: DEFAULT_TTL,
});

function getDiskCachePath(): string {
  return path.join(os.homedir(), ".token-saver", "operation-cache.json");
}

let diskLoaded = false;

function ensureDiskLoaded(): void {
  if (diskLoaded) return;
  diskLoaded = true;
  try {
    const p = getDiskCachePath();
    if (!fs.existsSync(p)) return;
    const raw = JSON.parse(fs.readFileSync(p, "utf-8")) as Record<string, CacheEntry>;
    const now = Date.now();
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v.data === "string" && now - v.timestamp < DEFAULT_TTL) {
        cache.set(k, v);
      }
    }
  } catch {
    // ignore corrupt disk cache
  }
}

function flushDiskCache(): void {
  try {
    const p = getDiskCachePath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const obj: Record<string, CacheEntry> = {};
    for (const [k, v] of cache.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(p, JSON.stringify(obj), "utf-8");
  } catch {
    // non-fatal
  }
}

export function cacheGet(key: string): CacheEntry | undefined {
  ensureDiskLoaded();
  return cache.get(key);
}

export function cacheSet(key: string, data: string, tokensSaved: number): void {
  ensureDiskLoaded();
  cache.set(key, {
    data,
    timestamp: Date.now(),
    tokens_saved_estimate: tokensSaved,
  });
  flushDiskCache();
}

export function cacheStats(): {
  size: number;
  totalTokensSaved: number;
  hitRate: string;
} {
  ensureDiskLoaded();
  let totalSaved = 0;
  for (const [, v] of cache.entries()) {
    totalSaved += v.tokens_saved_estimate;
  }
  return {
    size: cache.size,
    totalTokensSaved: totalSaved,
    hitRate: `${cache.size} entries cached`,
  };
}

export function cacheClear(): void {
  diskLoaded = true;
  cache.clear();
  try {
    const p = getDiskCachePath();
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {
    // ignore
  }
}
