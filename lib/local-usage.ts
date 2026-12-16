/**
 * Measured local provider usage from the omp-stats index (issue #178).
 *
 * Invariants:
 * - The index (`~/.omp/stats.db`, maintained by `@oh-my-pi/omp-stats`) is
 *   treated as an external READ-ONLY file: opened with `{ readonly: true }`,
 *   never written, never synced from this module. `@oh-my-pi/omp-stats` is
 *   deliberately NOT a dependency; `options.sync` is a documented no-op.
 * - Local-only: nothing here touches the network or proxies anything.
 * - `readLocalUsage` never throws: a missing/corrupt db, a missing or
 *   changed `messages` schema, or an unreadable row all yield `null`.
 * - Day boundaries are local wall-clock days via SQLite `localtime`, so the
 *   "today" bucket matches what the host's own clock shows.
 * - Results memoize per `(provider, window)` for 60 s in a `globalThis`
 *   cache so Next.js hot reloads share one cache and repeated strip renders
 *   cost nothing.
 */

import { Database } from "bun:sqlite";
import { getStatsDbPath } from "@oh-my-pi/pi-utils";

/** One window of measured usage (local wall-clock day boundaries). */
export interface LocalUsageWindow {
	/** Totals for one window, already summed server-side. */
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
}

export interface LocalUsageModelRow extends LocalUsageWindow {
	provider: string;
	model: string;
	/** Epoch ms of that model's newest measured message inside the summary window. */
	lastAt: number;
}

/** Measured (not billed) usage for one provider, from the local omp-stats index. */
export interface LocalUsageSummary {
	/** Window the headline covers. */
	window: "1d" | "7d";
	today: LocalUsageWindow;
	total: LocalUsageWindow; // over `window`
	/** Per-model rows, biggest totalTokens first, capped at 5. */
	models: LocalUsageModelRow[];
	/** Newest measured message for this provider (epoch ms). */
	lastAt: number | null;
	/** Epoch ms the numbers were read from the index. */
	sampledAt: number;
	/** Provenance of the measurement. */
	source?: "local" | "litellm";
}

export interface LocalUsageOptions {
	/** Epoch ms to treat as "now"; defaults to `Date.now()`. Tests pin it. */
	now?: number;
	/** Headline window; defaults to "7d". */
	window?: "1d" | "7d";
	/**
	 * Documented no-op: a cold-boot one-shot background sync is future work.
	 * `@oh-my-pi/omp-stats` must not become a web-tier dependency, so a host
	 * that never built the index simply yields `null` until omp itself writes
	 * it.
	 */
	sync?: boolean;
	/**
	 * Advisory deadline. The read is two cheap provider-filtered SQL scans
	 * (~10 ms on a 30k-row table), done synchronously; the contract only
	 * requires that the call never blocks meaningfully.
	 */
	timeoutMs?: number;
	/** Override the index location (tests); defaults to `getStatsDbPath()`. */
	dbPath?: string;
}

const CACHE_TTL_MS = 60_000;
const MAX_MODEL_ROWS = 5;
const WINDOW_DAYS: Record<"1d" | "7d", number> = { "1d": 1, "7d": 7 };

interface LocalUsageCacheEntry {
	sampledAt: number;
	value: LocalUsageSummary | null;
}

/**
 * `globalThis`-backed cache so Next.js hot reloads (which re-evaluate modules
 * but keep the realm) reuse one cache instead of stacking new ones.
 */
function localUsageCache(): Map<string, LocalUsageCacheEntry> {
	const holder = globalThis as { __ompLocalUsageCache?: Map<string, LocalUsageCacheEntry> };
	holder.__ompLocalUsageCache ??= new Map();
	return holder.__ompLocalUsageCache;
}

/** Drop every memoized read (tests; also useful after an external reindex). */
export function clearLocalUsageCache(): void {
	localUsageCache().clear();
}

/**
 * Read measured usage for `provider` from the local omp-stats index.
 * Returns null when the index is unavailable (cold boot: there is no in-tier
 * sync yet — see `options.sync`) or when the provider has no rows in the
 * window. Never throws.
 */
export function readLocalUsage(
	provider: string,
	options: LocalUsageOptions = {},
): LocalUsageSummary | null {
	const window: "1d" | "7d" = options.window === "1d" ? "1d" : "7d";
	const now = options.now ?? Date.now();
	const cacheKey = `${provider}|${window}`;
	const cache = localUsageCache();
	const hit = cache.get(cacheKey);
	if (hit !== undefined && now - hit.sampledAt <= CACHE_TTL_MS) {
		return hit.value;
	}

	let value: LocalUsageSummary | null = null;
	try {
		value = readFromIndex(provider, window, now, options.dbPath);
	} catch {
		// SQLITE open/schema errors (missing file, missing table, changed
		// columns) mean "no measured data here" — never fabricate numbers.
		value = null;
	}
	cache.set(cacheKey, { sampledAt: now, value });
	return value;
}

function readFromIndex(
	provider: string,
	window: "1d" | "7d",
	now: number,
	dbPath?: string,
): LocalUsageSummary | null {
	const file = dbPath ?? getStatsDbPath();
	const startMs = now - WINDOW_DAYS[window] * 86_400_000;
	const db = new Database(file, { readonly: true });
	try {
		// One aggregate pass: today bucket (local day via `localtime`, matching
		// the omp-stats query style), window totals, and the newest timestamp.
		const agg = db
			.query(
				`select
					sum(case when date(timestamp / 1000, 'unixepoch', 'localtime') = date('now', 'localtime') then 1 else 0 end) as today_requests,
					sum(case when date(timestamp / 1000, 'unixepoch', 'localtime') = date('now', 'localtime') then input_tokens else 0 end) as today_input,
					sum(case when date(timestamp / 1000, 'unixepoch', 'localtime') = date('now', 'localtime') then output_tokens else 0 end) as today_output,
					sum(case when date(timestamp / 1000, 'unixepoch', 'localtime') = date('now', 'localtime') then cache_read_tokens else 0 end) as today_cache_read,
					sum(case when date(timestamp / 1000, 'unixepoch', 'localtime') = date('now', 'localtime') then cache_write_tokens else 0 end) as today_cache_write,
					sum(case when date(timestamp / 1000, 'unixepoch', 'localtime') = date('now', 'localtime') then total_tokens else 0 end) as today_total,
					count(*) as requests,
					coalesce(sum(input_tokens), 0) as input_tokens,
					coalesce(sum(output_tokens), 0) as output_tokens,
					coalesce(sum(cache_read_tokens), 0) as cache_read_tokens,
					coalesce(sum(cache_write_tokens), 0) as cache_write_tokens,
					coalesce(sum(total_tokens), 0) as total_tokens,
					max(timestamp) as last_at
				from messages
				where provider = ? and timestamp >= ?`,
			)
			.get(provider, startMs) as Record<string, number | null> | undefined;
		if (agg === undefined) return null;
		const total: LocalUsageWindow = {
			requests: Number(agg.requests ?? 0),
			inputTokens: Number(agg.input_tokens ?? 0),
			outputTokens: Number(agg.output_tokens ?? 0),
			cacheReadTokens: Number(agg.cache_read_tokens ?? 0),
			cacheWriteTokens: Number(agg.cache_write_tokens ?? 0),
			totalTokens: Number(agg.total_tokens ?? 0),
		};
		if (total.requests === 0) return null;
		const today: LocalUsageWindow = {
			requests: Number(agg.today_requests ?? 0),
			inputTokens: Number(agg.today_input ?? 0),
			outputTokens: Number(agg.today_output ?? 0),
			cacheReadTokens: Number(agg.today_cache_read ?? 0),
			cacheWriteTokens: Number(agg.today_cache_write ?? 0),
			totalTokens: Number(agg.today_total ?? 0),
		};

		// Second (only if needed) query: per-model rows for the tooltip.
		const modelRows = db
			.query(
				`select
					model,
					count(*) as requests,
					coalesce(sum(input_tokens), 0) as input_tokens,
					coalesce(sum(output_tokens), 0) as output_tokens,
					coalesce(sum(cache_read_tokens), 0) as cache_read_tokens,
					coalesce(sum(cache_write_tokens), 0) as cache_write_tokens,
					coalesce(sum(total_tokens), 0) as total_tokens,
					max(timestamp) as last_at
				from messages
				where provider = ? and timestamp >= ?
				group by model
				order by total_tokens desc, model asc
				limit ?`,
			)
			.all(provider, startMs, MAX_MODEL_ROWS) as Record<string, number | string>[];
		const models: LocalUsageModelRow[] = modelRows.map((row) => ({
			provider,
			model: String(row.model ?? ""),
			requests: Number(row.requests ?? 0),
			inputTokens: Number(row.input_tokens ?? 0),
			outputTokens: Number(row.output_tokens ?? 0),
			cacheReadTokens: Number(row.cache_read_tokens ?? 0),
			cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
			totalTokens: Number(row.total_tokens ?? 0),
			lastAt: Number(row.last_at ?? 0),
		}));

		return {
			window,
			today,
			total,
			models,
			lastAt: agg.last_at === null || agg.last_at === undefined ? null : Number(agg.last_at),
			sampledAt: now,
		};
	} finally {
		db.close();
	}
}