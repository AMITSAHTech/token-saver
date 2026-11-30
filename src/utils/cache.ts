/**
 * Simple LRU cache for token-saver operations.
 * Avoids re-reading / re-parsing files the agent already looked at.
 */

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

export function cacheGet(key: string): CacheEntry | undefined {
  return cache.get(key);
}

export function cacheSet(key: string, data: string, tokensSaved: number): void {
  cache.set(key, {
    data,
    timestamp: Date.now(),
    tokens_saved_estimate: tokensSaved,
  });
}

export function cacheStats(): {
  size: number;
  totalTokensSaved: number;
  hitRate: string;
} {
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
  cache.clear();
}
