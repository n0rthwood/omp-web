// Lab timing report: where the time of a Smart TODO run went.
//
//   bun plugins/smart-todo/lab/timing.ts --trace <trace dir | .jsonl> --session <export dir | session.json> [--out report.md] [--all-sessions]
//
// Reads the judge trace (`fileTracer` in ../src/judge.ts, both the
// `<dir>/<sessionId>.jsonl` layout and the per-call
// `<dir>/<sessionId>/<judgement>/<question>.json` layout) and a session export
// written by `drive.ts export`. Prints numbers and tool names only, never
// message text. No network, no SDK runtime, nothing written unless `--out`.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Epoch milliseconds from a number or an ISO string. */
function epoch(value: unknown): number | undefined {
	const direct = num(value);
	if (direct !== undefined) return direct;
	if (typeof value !== "string") return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Nearest-rank percentile (p in 0..100) of an unsorted list; undefined when empty. */
export function percentile(values: readonly number[], p: number): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sorted.length);
	return sorted[Math.max(1, rank) - 1];
}

export interface Stats {
	n: number;
	total: number;
	mean: number | undefined;
	p50: number | undefined;
	p95: number | undefined;
	max: number | undefined;
}

export function stats(values: readonly number[]): Stats {
	const total = values.reduce((sum, value) => sum + value, 0);
	return {
		n: values.length,
		total,
		mean: values.length ? total / values.length : undefined,
		p50: percentile(values, 50),
		p95: percentile(values, 95),
		max: values.length ? Math.max(...values) : undefined,
	};
}

// ---------------------------------------------------------------------------
// Judge trace
// ---------------------------------------------------------------------------

export interface GroupRow extends Stats {
	key: string;
	errors: number;
}

export interface TraceSummary {
	calls: number;
	errors: number;
	modelMs: number;
	inputTokens: number;
	outputTokens: number;
	attempts: number;
	byKind: GroupRow[];
	byModel: GroupRow[];
	byTier: GroupRow[];
	blocking: { ms: number; calls: number; estimated: boolean };
	queue: Stats | undefined;
	lag: Stats | undefined;
	applied: number;
	judgements:
		| {
				source: "applied" | "calls";
				n: number;
				wall: Stats;
				callsPer: Stats;
				parallel: Stats | undefined;
				parallelTrue: number | undefined;
		  }
		| undefined;
	skipped: number;
}

/** Kinds the main agent waits on when a trace carries no `blocking` field. */
const FALLBACK_BLOCKING_KINDS = new Set(["ledger", "stop"]);

function groupRows(calls: Rec[], keyOf: (call: Rec) => string | undefined): GroupRow[] {
	const groups = new Map<string, { ms: number[]; errors: number }>();
	for (const call of calls) {
		const key = keyOf(call);
		if (key === undefined) continue;
		const group = groups.get(key) ?? { ms: [], errors: 0 };
		group.ms.push(num(call.ms) ?? 0);
		if (call.error) group.errors += 1;
		groups.set(key, group);
	}
	return [...groups.entries()]
		.map(([key, group]) => ({ key, errors: group.errors, ...stats(group.ms) }))
		.sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
}

/** Aggregates trace records: judge calls plus `event: "applied"` records. */
export function summarizeTrace(records: readonly unknown[]): TraceSummary {
	const calls: Rec[] = [];
	const applied: Rec[] = [];
	let skipped = 0;
	for (const record of records) {
		if (!isRec(record)) skipped += 1;
		else if (record.event === "applied") applied.push(record);
		else if (record.event !== undefined && record.event !== null) skipped += 1;
		else if (str(record.kind) === undefined || num(record.ms) === undefined) skipped += 1;
		else calls.push(record);
	}

	let inputTokens = 0;
	let outputTokens = 0;
	let attempts = 0;
	for (const call of calls) {
		const spend = isRec(call.spend) ? call.spend : {};
		inputTokens += num(spend.inputTokens) ?? 0;
		outputTokens += num(spend.outputTokens) ?? 0;
		attempts += Array.isArray(call.attempts) ? call.attempts.length : 0;
	}

	const explicit = calls.some((call) => typeof call.blocking === "boolean");
	const blockingCalls = calls.filter((call) =>
		explicit ? call.blocking === true : FALLBACK_BLOCKING_KINDS.has(String(call.kind)),
	);

	const queued = calls.map((call) => num(call.queuedMs)).filter((value) => value !== undefined);
	const lags = applied.map((record) => num(record.lagMs)).filter((value) => value !== undefined);

	return {
		calls: calls.length,
		errors: calls.filter((call) => Boolean(call.error)).length,
		modelMs: calls.reduce((sum, call) => sum + (num(call.ms) ?? 0), 0),
		inputTokens,
		outputTokens,
		attempts,
		byKind: groupRows(calls, (call) => str(call.kind)),
		byModel: groupRows(calls, (call) => str(call.model) ?? "(unresolved)"),
		byTier: groupRows(calls, (call) => str(call.tier)),
		blocking: {
			ms: blockingCalls.reduce((sum, call) => sum + (num(call.ms) ?? 0), 0),
			calls: blockingCalls.length,
			estimated: !explicit,
		},
		queue: queued.length ? stats(queued) : undefined,
		lag: lags.length ? stats(lags) : undefined,
		applied: applied.length,
		judgements: summarizeJudgements(calls, applied),
		skipped,
	};
}

function summarizeJudgements(calls: Rec[], applied: Rec[]): TraceSummary["judgements"] {
	const whole = applied.filter((record) => num(record.wallMs) !== undefined);
	if (whole.length > 0) {
		const callsPer = whole.map((record) => num(record.calls)).filter((value) => value !== undefined);
		const parallel = whole.map((record) => num(record.parallel)).filter((value) => value !== undefined);
		const flags = whole.filter((record) => typeof record.parallel === "boolean");
		return {
			source: "applied",
			n: whole.length,
			wall: stats(whole.map((record) => num(record.wallMs) ?? 0)),
			callsPer: stats(callsPer),
			parallel: parallel.length ? stats(parallel) : undefined,
			parallelTrue: flags.length ? flags.filter((record) => record.parallel === true).length : undefined,
		};
	}
	// No applied record: rebuild each judgement from the calls that share its id.
	const groups = new Map<string, Rec[]>();
	for (const call of calls) {
		const id = str(call.judgement);
		if (id === undefined) continue;
		groups.set(id, [...(groups.get(id) ?? []), call]);
	}
	if (groups.size === 0) return undefined;
	const wall: number[] = [];
	const callsPer: number[] = [];
	const parallel: number[] = [];
	for (const group of groups.values()) {
		callsPer.push(group.length);
		const spans = group
			.map((call) => ({ start: epoch(call.ts), ms: num(call.ms) ?? 0, queued: num(call.queuedMs) ?? 0 }))
			.filter((span): span is { start: number; ms: number; queued: number } => span.start !== undefined);
		if (spans.length === 0) continue;
		const first = Math.min(...spans.map((span) => span.start - span.queued));
		const last = Math.max(...spans.map((span) => span.start + span.ms));
		const span = last - first;
		wall.push(span);
		if (span > 0) parallel.push(spans.reduce((sum, item) => sum + item.ms, 0) / span);
	}
	return {
		source: "calls",
		n: groups.size,
		wall: stats(wall),
		callsPer: stats(callsPer),
		parallel: parallel.length ? stats(parallel) : undefined,
		parallelTrue: undefined,
	};
}

/** Same sanitizing as `fileTracer`, so a session id finds its trace file. */
function traceName(sessionId: string): string {
	return sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "session";
}

function parseJsonl(text: string): unknown[] {
	const out: unknown[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			out.push(null); // counted as skipped by summarizeTrace
		}
	}
	return out;
}

function callKey(record: unknown): string | undefined {
	if (!isRec(record) || record.event !== undefined) return undefined;
	return JSON.stringify([record.ts, record.kind, record.model, record.ms, record.judgement ?? null, record.question ?? null]);
}

function walkJson(dir: string, depth: number, visit: (file: string, parent: string | undefined) => void): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) walkJson(path, depth + 1, visit);
		else if (entry.isFile() && entry.name.endsWith(".json")) visit(path, depth > 0 ? basename(dir) : undefined);
	}
}

export interface LoadedTrace {
	records: unknown[];
	files: number;
	/** Session id the directory was narrowed to, when one of its entries matched. */
	session: string | undefined;
	duplicates: number;
}

/**
 * Loads a trace from a `.jsonl` file or a trace directory (both layouts). With
 * `sessionId`, a directory holding that session's file or folder is narrowed to
 * it; a directory without a match is read whole.
 */
export function loadTrace(path: string, sessionId?: string): LoadedTrace {
	if (!statSync(path).isDirectory()) {
		const text = readFileSync(path, "utf8");
		const records = path.endsWith(".json") ? [JSON.parse(text) as unknown] : parseJsonl(text);
		return { records, files: 1, session: undefined, duplicates: 0 };
	}
	const entries = readdirSync(path, { withFileTypes: true });
	const wanted = sessionId ? traceName(sessionId) : undefined;
	const matches =
		wanted !== undefined &&
		entries.some((entry) => entry.name === `${wanted}.jsonl` || (entry.isDirectory() && entry.name === wanted));
	const keep = (name: string): boolean => !matches || name === wanted;

	const records: unknown[] = [];
	const seen = new Set<string>();
	let files = 0;
	let duplicates = 0;
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl") || !keep(entry.name.slice(0, -".jsonl".length))) continue;
		files += 1;
		for (const record of parseJsonl(readFileSync(join(path, entry.name), "utf8"))) {
			const key = callKey(record);
			if (key !== undefined) seen.add(key);
			records.push(record);
		}
	}
	const perCall = (file: string, judgement: string | undefined): void => {
		files += 1;
		let record: unknown = null;
		try {
			record = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			// left null: counted as skipped
		}
		if (isRec(record) && record.event === undefined) {
			// The path carries the ids when the record itself does not.
			if (record.judgement === undefined && judgement !== undefined) record.judgement = judgement;
			if (record.question === undefined) record.question = basename(file, ".json");
			const key = callKey(record);
			// A call written in both layouts is counted once.
			if (key !== undefined && seen.has(key)) {
				duplicates += 1;
				return;
			}
		}
		records.push(record);
	};
	for (const entry of entries) {
		if (entry.isDirectory() && keep(entry.name)) walkJson(join(path, entry.name), 0, perCall);
	}
	return { records, files, session: matches ? wanted : undefined, duplicates };
}

// ---------------------------------------------------------------------------
// Session export
// ---------------------------------------------------------------------------

export interface ToolRow {
	name: string;
	calls: number;
	timed: number;
	totalMs: number;
	maxMs: number;
}

export interface SessionSplit {
	messages: number;
	untimedMessages: number;
	startMs: number | undefined;
	endMs: number | undefined;
	totalMs: number;
	assistantSteps: number;
	/** Assistant steps whose end had to be taken from `timestamp` alone. */
	assistantEndsEstimated: number;
	assistantMs: number;
	/** Part of `assistantMs` before the model request started (hooks, queue). */
	preRequestMs: number | undefined;
	waitMs: number;
	waitCalls: number;
	/** Assistant steps calling only `wait`; their time is in `otherAssistantMs`. */
	waitSteps: number;
	waitStepMs: number;
	smartTodoStepMs: number;
	smartTodoSteps: number;
	smartTodoCalls: number;
	/** Steps mixing `smart_todo` with other tools; their time is in `otherAssistantMs`. */
	mixedSmartTodoSteps: number;
	smartTodoToolMs: number;
	otherAssistantMs: number;
	otherToolMs: number;
	gapMs: number;
	otherMs: number;
	unmatchedCalls: number;
	tools: ToolRow[];
	/** `totalActiveMs` as the export states it, when present. */
	reportedActiveMs: number | undefined;
}

type Interval = [number, number];

function unionMs(intervals: Interval[]): number {
	const sorted = intervals.filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0]);
	let total = 0;
	let cursor = -Infinity;
	for (const [start, end] of sorted) {
		if (end <= cursor) continue;
		total += end - Math.max(start, cursor);
		cursor = end;
	}
	return total;
}

function sessionMessages(session: unknown): unknown[] {
	if (Array.isArray(session)) return session;
	if (!isRec(session)) return [];
	if (isRec(session.context) && Array.isArray(session.context.messages)) return session.context.messages;
	return Array.isArray(session.messages) ? session.messages : [];
}

function toolCallsOf(message: Rec): { id: string | undefined; name: string }[] {
	if (!Array.isArray(message.content)) return [];
	const out: { id: string | undefined; name: string }[] = [];
	for (const block of message.content) {
		if (!isRec(block) || (block.type !== "toolCall" && block.type !== "tool_use")) continue;
		out.push({ id: str(block.id) ?? str(block.toolCallId), name: str(block.name) ?? str(block.toolName) ?? "(unnamed)" });
	}
	return out;
}

/**
 * Splits the main agent's wall-clock from a session export (`session.json`, or
 * its `context.messages`, or a bare message array).
 *
 * - assistant step: previous message end -> that assistant message's end
 *   (`completedAt`, else `timestamp + duration`, else `timestamp`);
 * - tool call: the calling assistant message's end -> its result's `timestamp`.
 */
export function splitSession(session: unknown): SessionSplit {
	const messages = sessionMessages(session);
	const tools = new Map<string, ToolRow>();
	const row = (name: string): ToolRow => {
		const existing = tools.get(name);
		if (existing) return existing;
		const created = { name, calls: 0, timed: 0, totalMs: 0, maxMs: 0 };
		tools.set(name, created);
		return created;
	};
	const pending = new Map<string, { name: string; start: number }>();
	const waitSpans: Interval[] = [];
	const plainSpans: Interval[] = [];
	const smartSpans: Interval[] = [];

	let startMs: number | undefined;
	let cursor: number | undefined;
	let untimedMessages = 0;
	let assistantSteps = 0;
	let assistantEndsEstimated = 0;
	let assistantMs = 0;
	let preRequestMs: number | undefined;
	let smartTodoStepMs = 0;
	let smartTodoSteps = 0;
	let mixedSmartTodoSteps = 0;
	let waitSteps = 0;
	let waitStepMs = 0;
	let timedResults = 0;

	for (const message of messages) {
		if (!isRec(message)) continue;
		const stamp = epoch(message.timestamp);
		if (stamp === undefined) {
			untimedMessages += 1;
			continue;
		}
		if (startMs === undefined) startMs = stamp;
		let end = stamp;
		if (message.role === "assistant") {
			const completed = epoch(message.completedAt);
			const duration = num(message.duration);
			if (completed !== undefined) end = completed;
			else if (duration !== undefined) end = stamp + duration;
			else assistantEndsEstimated += 1;
			const stepStart = cursor ?? stamp;
			const stepMs = Math.max(0, end - stepStart);
			assistantSteps += 1;
			assistantMs += stepMs;
			if (end > stamp) preRequestMs = (preRequestMs ?? 0) + Math.max(0, Math.min(stamp, end) - stepStart);
			const calls = toolCallsOf(message);
			const smart = calls.filter((call) => call.name === "smart_todo").length;
			if (smart > 0 && smart === calls.length) {
				smartTodoSteps += 1;
				smartTodoStepMs += stepMs;
			} else if (smart > 0) mixedSmartTodoSteps += 1;
			else if (calls.length > 0 && calls.every((call) => call.name === "wait")) {
				waitSteps += 1;
				waitStepMs += stepMs;
			}
			for (const call of calls) {
				row(call.name).calls += 1;
				if (call.id !== undefined) pending.set(call.id, { name: call.name, start: end });
			}
		} else if (message.role === "toolResult" || message.role === "tool") {
			const id = str(message.toolCallId) ?? str(message.tool_call_id);
			const call = id !== undefined ? pending.get(id) : undefined;
			if (call && id !== undefined) {
				pending.delete(id);
				timedResults += 1;
				const ms = Math.max(0, stamp - call.start);
				const tool = row(call.name);
				tool.timed += 1;
				tool.totalMs += ms;
				tool.maxMs = Math.max(tool.maxMs, ms);
				const span: Interval = [call.start, stamp];
				if (call.name === "wait") waitSpans.push(span);
				else if (call.name === "smart_todo") smartSpans.push(span);
				else plainSpans.push(span);
			}
		}
		cursor = cursor === undefined ? end : Math.max(cursor, end);
	}

	// Parallel tool calls overlap, so each class takes only what a higher one left:
	// wait first, then other tools, then smart_todo's own execution.
	const waitMs = unionMs(waitSpans);
	const waitOrPlain = unionMs([...waitSpans, ...plainSpans]);
	const allTools = unionMs([...waitSpans, ...plainSpans, ...smartSpans]);
	const totalMs = startMs !== undefined && cursor !== undefined ? cursor - startMs : 0;
	const totalCalls = [...tools.values()].reduce((sum, tool) => sum + tool.calls, 0);
	const reported = isRec(session) ? num(session.totalActiveMs) : undefined;

	return {
		messages: messages.length,
		untimedMessages,
		startMs,
		endMs: cursor,
		totalMs,
		assistantSteps,
		assistantEndsEstimated,
		assistantMs,
		preRequestMs,
		waitMs,
		waitCalls: tools.get("wait")?.calls ?? 0,
		waitSteps,
		waitStepMs,
		smartTodoStepMs,
		smartTodoSteps,
		smartTodoCalls: tools.get("smart_todo")?.calls ?? 0,
		mixedSmartTodoSteps,
		smartTodoToolMs: allTools - waitOrPlain,
		otherAssistantMs: assistantMs - smartTodoStepMs,
		otherToolMs: waitOrPlain - waitMs,
		gapMs: totalMs - assistantMs - allTools,
		otherMs: totalMs - waitMs - smartTodoStepMs,
		unmatchedCalls: totalCalls - timedResults,
		tools: [...tools.values()].sort((a, b) => b.totalMs - a.totalMs || a.name.localeCompare(b.name)),
		reportedActiveMs: reported,
	};
}

/** Reads `session.json` from an export directory or a file path. */
export function loadSession(path: string): unknown {
	const file = statSync(path).isDirectory() ? join(path, "session.json") : path;
	return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/** Milliseconds as seconds with one decimal; "n/a" when undefined. */
export function secs(ms: number | undefined): string {
	return ms === undefined ? "n/a" : `${(ms / 1000).toFixed(1)}s`;
}

function span(ms: number, totalMs: number): string {
	const share = totalMs > 0 ? ` | ${((ms / totalMs) * 100).toFixed(1)}%` : " | n/a";
	return `${secs(ms)} | ${(ms / 60000).toFixed(1)} min${share}`;
}

function groupTable(title: string, rows: GroupRow[]): string[] {
	const lines = [`| ${title} | n | mean | p50 | p95 | max | total | errors |`, "|---|---:|---:|---:|---:|---:|---:|---:|"];
	for (const item of rows) {
		lines.push(
			`| ${item.key} | ${item.n} | ${secs(item.mean)} | ${secs(item.p50)} | ${secs(item.p95)} | ${secs(item.max)} | ${secs(item.total)} | ${item.errors} |`,
		);
	}
	return lines;
}

export interface ReportInput {
	trace?: TraceSummary;
	session?: SessionSplit;
	/** Free-form provenance lines (paths, counts); the caller keeps them free of message text. */
	notes?: string[];
}

/** The closing line: `judge N calls · model time Xs · blocked main Ys · async lag p95 Zs`. */
export function closingLine(trace: TraceSummary | undefined): string {
	if (!trace) return "judge n/a calls · model time n/a · blocked main n/a · async lag p95 n/a";
	return `judge ${trace.calls} calls · model time ${secs(trace.modelMs)} · blocked main ${secs(trace.blocking.ms)} · async lag p95 ${secs(trace.lag?.p95)}`;
}

export function renderReport(input: ReportInput): string {
	const { trace, session } = input;
	const out: string[] = ["# Smart TODO timing report", ""];
	for (const note of input.notes ?? []) out.push(`- ${note}`);
	if (input.notes?.length) out.push("");

	out.push("## 1. Judge calls", "");
	if (!trace) out.push("No trace given.", "");
	else {
		out.push(
			`${trace.calls} calls, ${trace.attempts} attempts, ${trace.errors} errors, model time ${secs(trace.modelMs)}, tokens in ${trace.inputTokens} / out ${trace.outputTokens}.` +
				(trace.skipped ? ` ${trace.skipped} records were not judge calls and were skipped.` : ""),
			"Duration is each record's `ms` (start of `callJudge` to its return, retries included). Percentiles are nearest-rank.",
			"",
			...groupTable("kind", trace.byKind),
			"",
			...groupTable("model", trace.byModel),
			"",
		);
		if (trace.byTier.length) out.push(...groupTable("tier", trace.byTier), "");

		out.push("## 2. Blocking, queue and async lag", "", "| measure | value |", "|---|---|");
		out.push(
			trace.blocking.estimated
				? `| blocked main (ESTIMATE) | ${secs(trace.blocking.ms)} over ${trace.blocking.calls} calls |`
				: `| blocked main | ${secs(trace.blocking.ms)} over ${trace.blocking.calls} calls |`,
		);
		out.push(
			trace.queue
				? `| queue wait | mean ${secs(trace.queue.mean)}, max ${secs(trace.queue.max)} (${trace.queue.n} calls with \`queuedMs\`) |`
				: "| queue wait | n/a (no `queuedMs` in the trace) |",
		);
		out.push(
			trace.lag
				? `| async lag | mean ${secs(trace.lag.mean)}, p95 ${secs(trace.lag.p95)}, max ${secs(trace.lag.max)} (${trace.lag.n} applied records) |`
				: '| async lag | n/a (no `event: "applied"` record with `lagMs`) |',
		);
		const judged = trace.judgements;
		if (judged) {
			const parallel = judged.parallel
				? `mean ${judged.parallel.mean?.toFixed(1)}, max ${judged.parallel.max?.toFixed(1)}`
				: judged.parallelTrue !== undefined
					? `${judged.parallelTrue} of ${judged.n} parallel`
					: "n/a";
			out.push(
				`| decomposed judgements | ${judged.n}; wall-clock p50 ${secs(judged.wall.p50)}, p95 ${secs(judged.wall.p95)}; calls per judgement mean ${judged.callsPer.mean?.toFixed(1) ?? "n/a"}, max ${judged.callsPer.max ?? "n/a"}; parallelism ${parallel} |`,
			);
		} else out.push("| decomposed judgements | n/a (no `wallMs` and no `judgement` id in the trace) |");
		out.push("");
		out.push(
			trace.blocking.estimated
				? "Blocked main is an estimate: no record carries `blocking`, so every `ledger` and `stop` call is counted as one the main agent waited on (sum of their `ms`)."
				: "Blocked main is the sum of `ms` of the calls marked `blocking: true`; their queue wait is not added.",
		);
		if (judged?.source === "calls")
			out.push(
				"Decomposed judgements are rebuilt from calls sharing a `judgement` id (first start minus its queue wait to last end; parallelism = summed `ms` / wall-clock), because no applied record carries `wallMs`.",
			);
		out.push("");
	}

	out.push("## 3. Main agent wall-clock", "");
	if (!session) out.push("No session export given.", "");
	else {
		const total = session.totalMs;
		out.push(
			"| part | seconds | minutes | share |",
			"|---|---:|---:|---:|",
			`| total session | ${span(total, total)} |`,
			`| inside \`wait\` (${session.waitCalls} calls) | ${span(session.waitMs, total)} |`,
			`| assistant steps calling only \`smart_todo\` (${session.smartTodoSteps} steps, ${session.smartTodoCalls} \`smart_todo\` calls in all) | ${span(session.smartTodoStepMs, total)} |`,
			`| other | ${span(session.otherMs, total)} |`,
			`| - other assistant steps (${session.assistantSteps - session.smartTodoSteps}) | ${span(session.otherAssistantMs, total)} |`,
			`| - other tool calls | ${span(session.otherToolMs, total)} |`,
			`| - \`smart_todo\` tool execution | ${span(session.smartTodoToolMs, total)} |`,
			`| - between messages, unattributed | ${span(session.gapMs, total)} |`,
			"",
			"| tool | calls | timed | total | mean | max |",
			"|---|---:|---:|---:|---:|---:|",
		);
		for (const tool of session.tools) {
			out.push(
				`| ${tool.name} | ${tool.calls} | ${tool.timed} | ${secs(tool.totalMs)} | ${secs(tool.timed ? tool.totalMs / tool.timed : undefined)} | ${secs(tool.timed ? tool.maxMs : undefined)} |`,
			);
		}
		out.push(
			"",
			"How each number was derived:",
			`- Total: first message \`timestamp\` to the latest message end, over ${session.messages} messages of the exported active branch.`,
			"- Tool call: end of the assistant message that issued it to the `timestamp` of its result. Calls issued together overlap, so the split counts each moment once (`wait` first, then other tools, then `smart_todo`); the per-tool table does not, and can exceed the split.",
			"- Assistant step: end of the previous message to the end of the assistant message (`completedAt`, else `timestamp + duration`). It holds the model request and whatever ran before it (hooks, a blocking judge call, queueing)" +
				(session.preRequestMs !== undefined ? `; ${secs(session.preRequestMs)} of all steps passed before the request started.` : "."),
			`- A step counts as \`smart_todo\` bookkeeping only when every tool call in it is \`smart_todo\`; ${session.mixedSmartTodoSteps} steps mixing it with other tools are under "other assistant steps".`,
			`- "Inside \`wait\`" is the tool's own run time. The ${session.waitSteps} assistant steps that only issue \`wait\` took another ${secs(session.waitStepMs)} of main-model time, counted under "other assistant steps".`,
			'- "Between messages, unattributed" is the remainder: time after a result or a step with no message accounting for it (idle before an injected or owner message).',
			"",
			"What the export could not tell:",
			"- How a step divides between model generation, thinking and a blocking judge call; whether the time before a request was a hook or a queue.",
			"- What ran inside a `wait` (children are separate sessions); time on abandoned branches or history elided by a compaction, which the export leaves out.",
		);
		if (session.assistantEndsEstimated)
			out.push(
				`- ${session.assistantEndsEstimated} assistant messages carry neither \`completedAt\` nor \`duration\`: their \`timestamp\` is taken as the end, so their tool calls may be overstated.`,
			);
		if (session.unmatchedCalls) out.push(`- ${session.unmatchedCalls} tool calls have no timed result and add no duration.`);
		if (session.untimedMessages) out.push(`- ${session.untimedMessages} messages have no timestamp and were ignored.`);
		if (session.reportedActiveMs !== undefined)
			out.push(`- The export's own \`totalActiveMs\` is ${secs(session.reportedActiveMs)}; it is not used above.`);
		out.push("");
	}

	out.push(closingLine(trace), "");
	return out.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): { trace?: string; session?: string; out?: string; all: boolean } {
	const args: { trace?: string; session?: string; out?: string; all: boolean } = { all: false };
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--all-sessions") args.all = true;
		else if (flag === "--trace" || flag === "--session" || flag === "--out") {
			const value = argv[i + 1];
			if (value === undefined) throw new Error(`${flag} needs a value`);
			args[flag.slice(2) as "trace" | "session" | "out"] = value;
			i += 1;
		} else throw new Error(`unknown argument: ${flag}`);
	}
	return args;
}

const USAGE =
	"usage: bun plugins/smart-todo/lab/timing.ts --trace <trace dir | .jsonl> --session <export dir | session.json> [--out report.md] [--all-sessions]";

function main(): void {
	let args: ReturnType<typeof parseArgs>;
	try {
		args = parseArgs(process.argv.slice(2));
		if (!args.trace && !args.session) throw new Error("give --trace, --session or both");
		for (const path of [args.trace, args.session]) if (path && !existsSync(path)) throw new Error(`not found: ${path}`);
	} catch (error) {
		console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
		process.exit(2);
	}
	const notes: string[] = [];
	let sessionId: string | undefined;
	let session: SessionSplit | undefined;
	if (args.session) {
		const raw = loadSession(args.session);
		sessionId = isRec(raw) ? str(raw.sessionId) : undefined;
		session = splitSession(raw);
		notes.push(`session: ${args.session}${sessionId ? ` (id ${sessionId})` : ""}`);
	}
	let trace: TraceSummary | undefined;
	if (args.trace) {
		const loaded = loadTrace(args.trace, args.all ? undefined : sessionId);
		trace = summarizeTrace(loaded.records);
		const scope = loaded.session
			? `narrowed to session ${loaded.session}; --all-sessions reads every session in the directory`
			: "every record found";
		notes.push(
			`trace: ${args.trace} (${loaded.files} files, ${loaded.records.length} records, ${scope}` +
				(loaded.duplicates ? `, ${loaded.duplicates} calls present in both layouts counted once` : "") +
				")",
		);
	}
	const report = renderReport({ trace, session, notes });
	if (args.out) writeFileSync(args.out, report);
	console.log(report);
}

if (import.meta.main) main();
