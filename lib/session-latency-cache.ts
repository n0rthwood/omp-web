// Stat-keyed memo for journal-derived turn latency (issue #186).
//
// Derived stats are rebuilt only when the journal's (mtimeMs, size,
// entryCount) identity changes, so repeat polls over unchanged journals are
// a stat call. The identity is checked against the shared journal index in
// session-history.ts, which already rescans appends/rewrites incrementally.

import type { SessionLatencyStats } from "./session-history";

export interface SessionLatencyCacheEntry {
  mtimeMs: number;
  size: number;
  entryCount: number;
  stats: SessionLatencyStats;
}

declare global {
  var __ompSessionLatencyCache: Map<string, SessionLatencyCacheEntry> | undefined;
}

/** Cap on memo entries; each rebuild is one spine walk over parsed metadata. */
const MAX_CACHED_LATENCY = 512;

export function getCachedSessionLatency(
  filePath: string,
  mtimeMs: number,
  size: number,
  entryCount: number,
): SessionLatencyStats | undefined {
  const cached = globalThis.__ompSessionLatencyCache?.get(filePath);
  if (
    cached
    && cached.mtimeMs === mtimeMs
    && cached.size === size
    && cached.entryCount === entryCount
  ) {
    return cached.stats;
  }
  return undefined;
}

export function setCachedSessionLatency(
  filePath: string,
  mtimeMs: number,
  size: number,
  entryCount: number,
  stats: SessionLatencyStats,
): void {
  if (!globalThis.__ompSessionLatencyCache) globalThis.__ompSessionLatencyCache = new Map();
  const cache = globalThis.__ompSessionLatencyCache;
  cache.delete(filePath);
  cache.set(filePath, { mtimeMs, size, entryCount, stats });
  while (cache.size > MAX_CACHED_LATENCY) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined || oldest === filePath) break;
    cache.delete(oldest);
  }
}
