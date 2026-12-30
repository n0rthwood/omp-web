// Judge response-time accounting (#209). Bounded: per question type and per
// model one fixed log-scale histogram, so percentiles survive in the journal
// without keeping samples. Pure; no SDK imports.

/** Upper bounds (ms) of the histogram buckets; the last bucket is open-ended. */
export const TIMING_BOUNDS_MS: readonly number[] = [250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000];
const BUCKETS = TIMING_BOUNDS_MS.length + 1;
export const MAX_TIMING_KEYS = 12;
const OTHER = "(other)";

export interface TimingBucket {
	n: number;
	totalMs: number;
	maxMs: number;
	/** Counts per bucket of `TIMING_BOUNDS_MS` (+ one open-ended). */
	hist: number[];
}

export interface JudgeTiming {
	/** Sum of every judge call's duration. */
	modelMs: number;
	/** Wall-clock the main agent was actually held up: awaited ledger calls and synchronous stop checks. */
	blockingMs: number;
	/** How often the main agent was held up. */
	blockingN: number;
	/** Per question type: ledger, triage, acceptance, stop, requirement, audit, owner_need. */
	byType: Record<string, TimingBucket>;
	/** Per `provider/id`. */
	byModel: Record<string, TimingBucket>;
	/** Async verdicts: child report captured → verdict applied. */
	lag: TimingBucket;
	/** Decomposed judgements: wall-clock of the whole judgement. */
	judgement: TimingBucket;
	/** Most calls in flight at once inside one judgement. */
	maxParallel: number;
}

export interface CallTiming {
	type: string;
	model?: string;
	ms: number;
}

function bucket(): TimingBucket {
	return { n: 0, totalMs: 0, maxMs: 0, hist: Array.from({ length: BUCKETS }, () => 0) };
}

export function emptyTiming(): JudgeTiming {
	return { modelMs: 0, blockingMs: 0, blockingN: 0, byType: {}, byModel: {}, lag: bucket(), judgement: bucket(), maxParallel: 0 };
}

const ms = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(Math.round(value), 86_400_000) : 0);

function add(into: TimingBucket, value: number): TimingBucket {
	const hist = into.hist.slice();
	let slot = TIMING_BOUNDS_MS.findIndex((bound) => value <= bound);
	if (slot < 0) slot = BUCKETS - 1;
	hist[slot] += 1;
	return { n: into.n + 1, totalMs: into.totalMs + value, maxMs: Math.max(into.maxMs, value), hist };
}

function addKeyed(record: Record<string, TimingBucket>, key: string, value: number): Record<string, TimingBucket> {
	const name = key.slice(0, 80) || OTHER;
	// Bounded: once the table is full, an unknown key is counted under "(other)".
	const slot = record[name] !== undefined || Object.keys(record).length < MAX_TIMING_KEYS - 1 ? name : OTHER;
	return { ...record, [slot]: add(record[slot] ?? bucket(), value) };
}

/** Book judge calls. `blockingMs`: how long the main agent waited for them (wall-clock, not the sum). */
export function addCalls(timing: JudgeTiming | undefined, calls: readonly CallTiming[], blockingMs = 0): JudgeTiming {
	let next = timing ?? emptyTiming();
	for (const call of calls) {
		const value = ms(call.ms);
		next = { ...next, modelMs: next.modelMs + value, byType: addKeyed(next.byType, call.type, value), byModel: call.model ? addKeyed(next.byModel, call.model, value) : next.byModel };
	}
	const held = ms(blockingMs);
	return held > 0 ? { ...next, blockingMs: next.blockingMs + held, blockingN: next.blockingN + 1 } : next;
}

export function addLag(timing: JudgeTiming | undefined, lagMs: number): JudgeTiming {
	const next = timing ?? emptyTiming();
	return { ...next, lag: add(next.lag, ms(lagMs)) };
}

export function addJudgement(timing: JudgeTiming | undefined, wallMs: number, parallel: number): JudgeTiming {
	const next = timing ?? emptyTiming();
	return { ...next, judgement: add(next.judgement, ms(wallMs)), maxParallel: Math.max(next.maxParallel, Number.isFinite(parallel) ? Math.floor(parallel) : 0) };
}

/**
 * The p-th percentile (0..1) of a bucket, in ms: the upper bound of the
 * histogram slot it falls into, never above the recorded maximum. Undefined
 * for an empty bucket.
 */
export function percentile(from: TimingBucket, p: number): number | undefined {
	if (!from || from.n <= 0) return undefined;
	const rank = Math.max(1, Math.ceil(from.n * p));
	let seen = 0;
	for (let i = 0; i < from.hist.length; i++) {
		seen += from.hist[i];
		if (seen >= rank) return Math.min(from.maxMs, TIMING_BOUNDS_MS[i] ?? from.maxMs);
	}
	return from.maxMs;
}

export interface TimingRow {
	key: string;
	n: number;
	meanMs: number;
	p50Ms: number;
	p95Ms: number;
	maxMs: number;
	totalMs: number;
}

export function timingRows(record: Record<string, TimingBucket>): TimingRow[] {
	return Object.entries(record).map(([key, b]) => ({
		key, n: b.n, meanMs: b.n ? Math.round(b.totalMs / b.n) : 0, p50Ms: percentile(b, 0.5) ?? 0, p95Ms: percentile(b, 0.95) ?? 0, maxMs: b.maxMs, totalMs: b.totalMs,
	}));
}

const seconds = (value: number): string => {
	const s = value / 1000;
	return `${s >= 10 || s === 0 ? Math.round(s) : s.toFixed(1)}s`;
};

/** "judge 42 calls · blocked main 31s total · async lag p95 12s". */
export function timingLine(calls: number, timing: JudgeTiming | undefined): string {
	const parts = [`judge ${calls} call${calls === 1 ? "" : "s"}`];
	if (!timing) return parts[0];
	parts.push(`model ${seconds(timing.modelMs)}`, `blocked main ${seconds(timing.blockingMs)} total`);
	const lag = percentile(timing.lag, 0.95);
	if (lag !== undefined) parts.push(`async lag p95 ${seconds(lag)}`);
	return parts.join(" · ");
}

/** Per type and per model, for `/smart-todo show`. */
export function timingReport(calls: number, timing: JudgeTiming | undefined): string[] {
	const lines = [timingLine(calls, timing)];
	if (!timing) return lines;
	const row = (r: TimingRow) => `  ${r.key}: n ${r.n} · p50 ${seconds(r.p50Ms)} · p95 ${seconds(r.p95Ms)} · max ${seconds(r.maxMs)} · total ${seconds(r.totalMs)}`;
	const types = timingRows(timing.byType);
	if (types.length) lines.push("by question type:", ...types.map(row));
	const models = timingRows(timing.byModel);
	if (models.length) lines.push("by model:", ...models.map(row));
	if (timing.lag.n) lines.push(`async lag (report captured → verdict applied): n ${timing.lag.n} · mean ${seconds(timing.lag.totalMs / timing.lag.n)} · max ${seconds(timing.lag.maxMs)}`);
	if (timing.judgement.n) lines.push(`decomposed judgements: n ${timing.judgement.n} · wall-clock p50 ${seconds(percentile(timing.judgement, 0.5) ?? 0)} · p95 ${seconds(percentile(timing.judgement, 0.95) ?? 0)} · max ${seconds(timing.judgement.maxMs)} · up to ${timing.maxParallel} calls in parallel`);
	return lines;
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isBucket(value: unknown): value is TimingBucket {
	if (typeof value !== "object" || value === null) return false;
	const b = value as Record<string, unknown>;
	return isCount(b.n) && isCount(b.totalMs) && isCount(b.maxMs) && Array.isArray(b.hist) && b.hist.length === BUCKETS && b.hist.every(isCount);
}

function isKeyed(value: unknown): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const entries = Object.entries(value);
	return entries.length <= MAX_TIMING_KEYS && entries.every(([key, b]) => key.length <= 80 && isBucket(b));
}

export function isTiming(value: unknown): value is JudgeTiming {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const t = value as Record<string, unknown>;
	return isCount(t.modelMs) && isCount(t.blockingMs) && isCount(t.blockingN) && isKeyed(t.byType) && isKeyed(t.byModel) && isBucket(t.lag) && isBucket(t.judgement) && isCount(t.maxParallel);
}
