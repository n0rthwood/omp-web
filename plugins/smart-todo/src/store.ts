// Smart TODO v2 durable store (#210): complete, append-only, per session.
//
// Layer 1 (this module) is the human-visible truth: every node, verdict,
// decision, report raw text and owner message, never trimmed. Layer 2 is the
// bounded model projection (`buildProjection` in render.ts) generated from
// state; trimming there never touches this store.
//
// Layout: <agentDir>/smart-todo/<sessionId>/
//   events.jsonl   — append-only event log (one JSON object per line)
//   snapshot.json  — materialized state + history totals, rebuilt from events
//   checkpoint.json — watermark (last applied event seq) + cached snapshot,
//                     so reads do not recompute the whole log each time
//
// The journal's `smart-todo-state` snapshots remain the live source for the
// extension itself; the store is a best-effort mirror written on every save
// and backfilled from journal history on rebuild (`migrateJournalSnapshots`).
// Store writes never throw into the caller: a broken disk must not break a
// session. Instead the session enters an explicit degraded mode
// (`isStoreDegraded` / `storeStatus`) that callers can use to forbid
// irreversible automatic actions. Pure helpers (`collectHistory`,
// `collectReports`, `filterStoreEvents`, `migrateJournalSnapshots` planning)
// are exported for tests.
//
// Report protocol (design §8.1 / A.6): raw text is persisted BEFORE any
// summary is generated (`appendReportRaw` then `appendReportSummary`).
// A preview upgrade is a `report_upgrade` event that increments `version`;
// a stale (lower-or-equal version) full can never overwrite a newer report.
// Reports arriving after a node closed/archived are still recorded: the
// store has no node lifecycle. Unavailable full text is marked explicitly
// (`unavailable`), never faked with clipped content.

import {
	appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync,
	type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fstatSync } from "node:fs";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import type { SmartTodoState, SmartTodoVerdict } from "./state";

export type StoreEventType =
	| "state" | "verdict" | "decision" | "answer" | "owner_message" | "progress" | "dispatch" | "language" | "start" | "promote"
	| "report_raw" | "report_summary" | "report_upgrade" | "input" | "control" | "onboarding" | "completion"
	| "judgement" | "checkpoint" | "wake_intent" | "wake_receipt";

export interface StoreAppendOptions {
	branchId?: string;
	goalId?: string;
	eventId?: string;
	idempotencyKey?: string;
	/** Override the event timestamp (ms); defaults to Date.now(). */
	at?: number;
}

export interface StoreEvent {
	seq: number;
	type: StoreEventType;
	at: number;
	sessionId: string;
	/** Branch identity (§3.1 / A.6); stored when the caller supplies it. */
	branchId?: string;
	/** Goal identity; a new goal never reuses local ids of the old one. */
	goalId?: string;
	/** Unique id of the external input event this record belongs to. */
	eventId?: string;
	/** Dedupe key for at-least-once wake/commit retries. */
	idempotencyKey?: string;
	data: unknown;
}

export interface StoreReportRecord {
	reportId: string;
	nodeId: string;
	dispatchId?: string;
	attemptId?: string;
	sourceAgentId?: string;
	branchId?: string;
	goalId?: string;
	/** Original report text, persisted untruncated. Absent when unavailable. */
	rawText?: string;
	/** Acceptance summary (five-section); kept separate from rawText. */
	summary?: unknown;
	fullAvailable: boolean;
	previewOnly: boolean;
	/** Why full text cannot be recovered; never a substitute for rawText. */
	unavailable?: string;
	/** Monotonic version; upgrades increment, stale versions are ignored. */
	version: number;
	createdAt: string;
	/** Seq of the event that produced this version. */
	seq: number;
}

/** Input for report appends. Structural: `summary` is opaque here. */
export interface StoreReportInput {
	reportId: string;
	nodeId: string;
	dispatchId?: string;
	attemptId?: string;
	sourceAgentId?: string;
	branchId?: string;
	goalId?: string;
	rawText?: string;
	summary?: unknown;
	fullAvailable?: boolean;
	previewOnly?: boolean;
	unavailable?: string;
	version?: number;
	createdAt?: string;
}

export interface StoreSnapshot {
	sessionId: string;
	/** Newest materialized state, when a state event was seen. */
	state?: SmartTodoState;
	/** All distinct verdicts seen, newest first (never trimmed). */
	verdicts: SmartTodoVerdict[];
	/** All reports, merged by reportId with version guards (never trimmed). */
	reports: StoreReportRecord[];
	/** Judgement records (type `judgement`), oldest → newest. */
	judgements: unknown[];
	/** Totals over every event ever appended. */
	totals: { events: number; verdicts: number; nodes: number; archived: number; decisions: number; requirements: number };
	updatedAt: number;
}

export interface StoreCheckpoint {
	version: 3;
	sessionId: string;
	/** Watermark: seq of the last event folded into `snapshot`. */
	seq: number;
	watermark: number;
	updatedAt: number;
	snapshot: StoreSnapshot;
	/** Union of node ids seen across state events (archived children count). */
	nodeIds: string[];
}

export interface StoreIdentityFilter {
	sessionId?: string;
	branchId?: string;
	goalId?: string;
}

export interface StoreStatus {
	sessionId: string;
	dir: string;
	degraded: boolean;
	degradedSince?: number;
	lastError?: string;
	watermark: number;
}

function sanitizeId(sessionId: string): string {
	return String(sessionId ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "session";
}

export function smartTodoStoreBase(): string {
	const override = process.env.SMART_TODO_STORE_DIR?.trim();
	if (override) return override;
	try {
		return join(getAgentDir(), "smart-todo");
	} catch {
		return join(homedir(), ".omp", "agent", "smart-todo");
	}
}

export function smartTodoDir(sessionId: string, base?: string): string {
	return join(base ?? smartTodoStoreBase(), sanitizeId(sessionId));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function identityFromData(data: unknown): Partial<Pick<StoreEvent, "branchId" | "goalId" | "eventId" | "idempotencyKey">> {
	if (!isRecord(data)) return {};
	const out: Partial<Pick<StoreEvent, "branchId" | "goalId" | "eventId" | "idempotencyKey">> = {};
	const branchId = asString(data.branchId);
	const goalId = asString(data.goalId);
	const eventId = asString(data.eventId);
	const idempotencyKey = asString(data.idempotencyKey);
	if (branchId) out.branchId = branchId;
	if (goalId) out.goalId = goalId;
	if (eventId) out.eventId = eventId;
	if (idempotencyKey) out.idempotencyKey = idempotencyKey;
	return out;
}

/** Canonical identity key: sessionId + branchId + goalId + eventId. */
export function storeIdentityKey(identity: { sessionId: string; branchId?: string; goalId?: string; eventId?: string }): string {
	return [identity.sessionId, identity.branchId ?? "", identity.goalId ?? "", identity.eventId ?? ""].join("/");
}

/** Scope a local id (node/verdict/decision) under a goal so a goal change
 *  can never reuse or collide with the previous goal's local ids. */
export function scopedId(goalId: string, localId: string): string {
	return `${goalId}:${localId}`;
}

export function identityFromEvent(event: StoreEvent): { sessionId: string; branchId?: string; goalId?: string; eventId?: string } {
	return {
		sessionId: event.sessionId,
		...(event.branchId ? { branchId: event.branchId } : {}),
		...(event.goalId ? { goalId: event.goalId } : {}),
		...(event.eventId ? { eventId: event.eventId } : {}),
	};
}

// ---------------------------------------------------------------------------
// Degraded mode: disk failures set an explicit flag, warn once, never throw.
// ---------------------------------------------------------------------------

const degradedByDir = new Map<string, { since: number; lastError: string }>();
const warnedDirs = new Set<string>();

function markDegraded(dir: string, error: unknown): void {
	if (!degradedByDir.has(dir)) degradedByDir.set(dir, { since: Date.now(), lastError: error instanceof Error ? error.message : String(error) });
	else degradedByDir.set(dir, { ...degradedByDir.get(dir)!, lastError: error instanceof Error ? error.message : String(error) });
	if (!warnedDirs.has(dir)) {
		warnedDirs.add(dir);
		console.warn(`[smart-todo store] degraded: disk write failed for ${dir}; automatic irreversible actions must be forbidden until writes recover`);
	}
}

function clearDegraded(dir: string): void {
	if (degradedByDir.delete(dir)) warnedDirs.delete(dir);
}

/** True when the last write attempt for this session failed (disk error). */
export function isStoreDegraded(sessionId: string, base?: string): boolean {
	return degradedByDir.has(smartTodoDir(sessionId, base));
}

/** Status callers use to forbid irreversible automatic actions while degraded. */
export function storeStatus(sessionId: string, base?: string): StoreStatus {
	const dir = smartTodoDir(sessionId, base);
	const degraded = degradedByDir.get(dir);
	let watermark = 0;
	try {
		watermark = readCheckpoint(sessionId, base)?.seq ?? 0;
	} catch {
		watermark = 0;
	}
	return {
		sessionId: sanitizeId(sessionId),
		dir,
		degraded: Boolean(degraded),
		...(degraded ? { degradedSince: degraded.since, lastError: degraded.lastError } : {}),
		watermark,
	};
}

// ---------------------------------------------------------------------------
// Event log reading (cached, and a bounded streaming variant).
// ---------------------------------------------------------------------------

interface CacheEntry {
	ino: number;
	size: number;
	mtimeMs: number;
	events: StoreEvent[];
	snapshot?: StoreSnapshot;
	nodeIds?: Set<string>;
}

const eventCache = new Map<string, CacheEntry>();

function parseEventLine(line: string): StoreEvent | undefined {
	if (!line.trim()) return undefined;
	try {
		const parsed = JSON.parse(line) as unknown;
		if (isRecord(parsed) && typeof parsed.seq === "number" && typeof parsed.type === "string") return parsed as unknown as StoreEvent;
	} catch {
		// A torn last line from a crash is skipped, never fatal.
	}
	return undefined;
}

function readEvents(dir: string): StoreEvent[] {
	const file = join(dir, "events.jsonl");
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(file);
	} catch {
		eventCache.delete(dir);
		return [];
	}
	const cached = eventCache.get(dir);
	if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.events;
	const events: StoreEvent[] = [];
	try {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			const event = parseEventLine(line);
			if (event) events.push(event);
		}
	} catch {
		eventCache.delete(dir);
		return events;
	}
	eventCache.set(dir, { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, events });
	return events;
}

/** Bounded/streaming read of the event log: chunked scan, stops at `limit`
 *  events or `maxBytes` read. No whole-file JSON parse, no quadratic copy. */
export function readStoreEvents(
	sessionId: string,
	options: { fromSeq?: number; limit?: number; maxBytes?: number } = {},
	base?: string,
): { events: StoreEvent[]; nextSeq: number; truncated: boolean; bytesRead: number } {
	const file = join(smartTodoDir(sessionId, base), "events.jsonl");
	const fromSeq = options.fromSeq ?? 1;
	const events: StoreEvent[] = [];
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
	} catch {
		return { events, nextSeq: fromSeq, truncated: false, bytesRead: 0 };
	}
	const CHUNK = 64 * 1024;
	const buffer = Buffer.allocUnsafe(CHUNK);
	// Streaming decoder: a multibyte character split across a chunk boundary
	// must be reassembled, never decoded independently per chunk (which
	// would turn the split bytes into U+FFFD replacement characters).
	const decoder = new TextDecoder("utf-8");
	let leftover = "";
	let bytesRead = 0;
	let truncated = false;
	try {
		for (;;) {
			if (options.limit !== undefined && events.length >= options.limit) { truncated = true; break; }
			if (options.maxBytes !== undefined && bytesRead >= options.maxBytes) { truncated = true; break; }
			const want = options.maxBytes === undefined ? CHUNK : Math.min(CHUNK, options.maxBytes - bytesRead);
			if (want <= 0) { truncated = true; break; }
			const read = readSync(fd, buffer, 0, want, null);
			if (read === 0) break;
			bytesRead += read;
			leftover += decoder.decode(buffer.subarray(0, read), { stream: true });
			let newline = leftover.indexOf("\n");
			while (newline !== -1) {
				const event = parseEventLine(leftover.slice(0, newline));
				leftover = leftover.slice(newline + 1);
				if (event && event.seq >= fromSeq) events.push(event);
				if (options.limit !== undefined && events.length >= options.limit) { truncated = true; break; }
				newline = leftover.indexOf("\n");
			}
			if (truncated) break;
		}
		if (!truncated) leftover += decoder.decode();
		if (!truncated && leftover.trim()) {
			const event = parseEventLine(leftover);
			if (event && event.seq >= fromSeq) events.push(event);
		}
	} catch {
		// Partial results are returned; a torn tail is not fatal.
	} finally {
		closeSync(fd);
	}
	return { events, nextSeq: events.at(-1)?.seq ? events.at(-1)!.seq + 1 : fromSeq, truncated, bytesRead };
}

// ---------------------------------------------------------------------------
// Reports: raw / summary / upgrade, version-guarded.
// ---------------------------------------------------------------------------

type ReportFields = Omit<Partial<StoreReportRecord>, "reportId" | "nodeId"> & { reportId: string; nodeId: string };

function reportFieldsFrom(data: unknown, event: StoreEvent): ReportFields | undefined {
	if (!isRecord(data)) return undefined;
	const reportId = asString(data.reportId);
	const nodeId = asString(data.nodeId);
	if (!reportId || !nodeId) return undefined;
	const rawText = typeof data.rawText === "string" ? data.rawText : undefined;
	const hasRaw = rawText !== undefined && rawText.length > 0;
	const out: ReportFields = {
		reportId,
		nodeId,
		...(asString(data.dispatchId) ? { dispatchId: asString(data.dispatchId) } : {}),
		...(asString(data.attemptId) ? { attemptId: asString(data.attemptId) } : {}),
		...(asString(data.sourceAgentId) ? { sourceAgentId: asString(data.sourceAgentId) } : {}),
		...(event.branchId ? { branchId: event.branchId } : asString(data.branchId) ? { branchId: asString(data.branchId) } : {}),
		...(event.goalId ? { goalId: event.goalId } : asString(data.goalId) ? { goalId: asString(data.goalId) } : {}),
		version: typeof data.version === "number" && Number.isFinite(data.version) ? data.version : 1,
		createdAt: asString(data.createdAt) ?? new Date(event.at).toISOString(),
		seq: event.seq,
	};
	if (rawText !== undefined) out.rawText = rawText;
	if ("summary" in data) out.summary = data.summary;
	if (typeof data.fullAvailable === "boolean") out.fullAvailable = data.fullAvailable;
	if (typeof data.previewOnly === "boolean") out.previewOnly = data.previewOnly;
	if (typeof data.unavailable === "string" && data.unavailable.length > 0) out.unavailable = data.unavailable;
	// Derive availability when the writer did not state it explicitly.
	if (out.fullAvailable === undefined) out.fullAvailable = hasRaw && out.previewOnly !== true;
	if (out.previewOnly === undefined) out.previewOnly = !out.fullAvailable;
	if (hasRaw && out.fullAvailable) delete out.unavailable;
	return out;
}

function applyReportEvent(map: Map<string, StoreReportRecord>, event: StoreEvent): void {
	const incoming = reportFieldsFrom(event.data, event);
	if (!incoming || !incoming.reportId || !incoming.nodeId) return;
	const existing = map.get(incoming.reportId);
	if (event.type === "report_raw") {
		// Initial capture: a duplicate or older raw must not clobber a newer one.
		if (existing && (incoming.version ?? 1) <= existing.version) return;
		const merged: StoreReportRecord = {
			reportId: incoming.reportId,
			nodeId: incoming.nodeId,
			...(incoming.dispatchId ?? existing?.dispatchId ? { dispatchId: incoming.dispatchId ?? existing?.dispatchId } : {}),
			...(incoming.attemptId ?? existing?.attemptId ? { attemptId: incoming.attemptId ?? existing?.attemptId } : {}),
			...(incoming.sourceAgentId ?? existing?.sourceAgentId ? { sourceAgentId: incoming.sourceAgentId ?? existing?.sourceAgentId } : {}),
			...(incoming.branchId ?? existing?.branchId ? { branchId: incoming.branchId ?? existing?.branchId } : {}),
			...(incoming.goalId ?? existing?.goalId ? { goalId: incoming.goalId ?? existing?.goalId } : {}),
			...(incoming.rawText ?? existing?.rawText ? { rawText: incoming.rawText ?? existing?.rawText } : {}),
			...(incoming.summary ?? existing?.summary ? { summary: incoming.summary ?? existing?.summary } : {}),
			fullAvailable: incoming.fullAvailable ?? existing?.fullAvailable ?? false,
			previewOnly: incoming.previewOnly ?? existing?.previewOnly ?? true,
			...(incoming.unavailable ?? (incoming.rawText === undefined ? existing?.unavailable : undefined) ? { unavailable: incoming.unavailable ?? existing?.unavailable } : {}),
			version: incoming.version ?? 1,
			createdAt: existing?.createdAt ?? incoming.createdAt!,
			seq: incoming.seq ?? event.seq,
		};
		map.set(incoming.reportId, merged);
		return;
	}
	if (event.type === "report_summary") {
		// Summaries never replace raw text; a summary for an older version is stale.
		if (existing && (incoming.version ?? 1) < existing.version) return;
		map.set(incoming.reportId, {
			...(existing ?? { fullAvailable: false, previewOnly: true, version: 1, createdAt: incoming.createdAt!, seq: event.seq }),
			...incoming,
			rawText: existing?.rawText ?? incoming.rawText,
			fullAvailable: existing?.fullAvailable ?? incoming.fullAvailable ?? false,
			previewOnly: existing?.previewOnly ?? incoming.previewOnly ?? true,
			createdAt: existing?.createdAt ?? incoming.createdAt!,
		});
		return;
	}
	// report_upgrade: only a strictly newer version may replace.
	if (existing && (incoming.version ?? 1) <= existing.version) return;
	const hasNewText = incoming.rawText !== undefined && incoming.rawText.length > 0;
	const upgraded: StoreReportRecord = {
		reportId: incoming.reportId,
		nodeId: incoming.nodeId,
		...(incoming.dispatchId ?? existing?.dispatchId ? { dispatchId: incoming.dispatchId ?? existing?.dispatchId } : {}),
		...(incoming.attemptId ?? existing?.attemptId ? { attemptId: incoming.attemptId ?? existing?.attemptId } : {}),
		...(incoming.sourceAgentId ?? existing?.sourceAgentId ? { sourceAgentId: incoming.sourceAgentId ?? existing?.sourceAgentId } : {}),
		...(incoming.branchId ?? existing?.branchId ? { branchId: incoming.branchId ?? existing?.branchId } : {}),
		...(incoming.goalId ?? existing?.goalId ? { goalId: incoming.goalId ?? existing?.goalId } : {}),
		...(incoming.rawText ?? existing?.rawText ? { rawText: incoming.rawText ?? existing?.rawText } : {}),
		...(incoming.summary ?? existing?.summary ? { summary: incoming.summary ?? existing?.summary } : {}),
		fullAvailable: hasNewText ? true : (incoming.fullAvailable ?? existing?.fullAvailable ?? false),
		previewOnly: hasNewText ? false : (incoming.previewOnly ?? existing?.previewOnly ?? true),
		...(hasNewText ? {} : incoming.unavailable ? { unavailable: incoming.unavailable } : existing?.unavailable ? { unavailable: existing.unavailable } : {}),
		version: incoming.version ?? 1,
		createdAt: existing?.createdAt ?? incoming.createdAt!,
		seq: incoming.seq ?? event.seq,
	};
	map.set(incoming.reportId, upgraded);
}

/** Merge all report events into records by reportId, oldest → newest. */
export function collectReports(events: readonly StoreEvent[]): StoreReportRecord[] {
	const map = new Map<string, StoreReportRecord>();
	for (const event of events) {
		if (event.type === "report_raw" || event.type === "report_summary" || event.type === "report_upgrade") applyReportEvent(map, event);
	}
	return [...map.values()];
}

function reportData(input: StoreReportInput): Record<string, unknown> {
	return {
		reportId: input.reportId,
		nodeId: input.nodeId,
		...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
		...(input.attemptId ? { attemptId: input.attemptId } : {}),
		...(input.sourceAgentId ? { sourceAgentId: input.sourceAgentId } : {}),
		...(input.branchId ? { branchId: input.branchId } : {}),
		...(input.goalId ? { goalId: input.goalId } : {}),
		...(input.rawText !== undefined ? { rawText: input.rawText } : {}),
		...("summary" in input && input.summary !== undefined ? { summary: input.summary } : {}),
		...(input.fullAvailable !== undefined ? { fullAvailable: input.fullAvailable } : {}),
		...(input.previewOnly !== undefined ? { previewOnly: input.previewOnly } : {}),
		...(input.unavailable ? { unavailable: input.unavailable } : {}),
		...(input.version !== undefined ? { version: input.version } : {}),
		...(input.createdAt ? { createdAt: input.createdAt } : {}),
	};
}

/** Persist raw report text BEFORE any summary generation. Never truncates.
 *  A stale version (existing version >= incoming) is rejected, no append. */
export function appendReportRaw(sessionId: string, input: StoreReportInput, options: StoreAppendOptions & { base?: string } = {}): StoreEvent | undefined {
	const { base, ...opts } = options;
	const existing = readReport(sessionId, input.reportId, base);
	const version = input.version ?? 1;
	if (existing && version <= existing.version) return undefined;
	return appendStoreEvent(sessionId, "report_raw", reportData({ ...input, version }), base, { ...identityFromData(reportData(input)), ...opts });
}

/** Record an acceptance summary for a report. Never replaces raw text. */
export function appendReportSummary(sessionId: string, input: StoreReportInput, options: StoreAppendOptions & { base?: string } = {}): StoreEvent | undefined {
	const { base, ...opts } = options;
	return appendStoreEvent(sessionId, "report_summary", reportData(input), base, { ...identityFromData(reportData(input)), ...opts });
}

/** Upgrade a preview to full text: increments version. An older-or-equal
 *  full can never overwrite a newer report (rejected, no append). */
export function appendReportUpgrade(sessionId: string, input: StoreReportInput, options: StoreAppendOptions & { base?: string } = {}): StoreEvent | undefined {
	const { base, ...opts } = options;
	const hasText = typeof input.rawText === "string" && input.rawText.length > 0;
	const hasUnavailable = typeof input.unavailable === "string" && input.unavailable.length > 0;
	if (!hasText && !hasUnavailable) return undefined;
	const existing = readReport(sessionId, input.reportId, base);
	if (!existing && !hasText && !hasUnavailable) return undefined;
	const version = input.version ?? (existing ? existing.version + 1 : 1);
	if (existing && version <= existing.version) return undefined;
	return appendStoreEvent(sessionId, "report_upgrade", reportData({ ...input, version }), base, { ...identityFromData(reportData(input)), ...opts });
}

/** Explicitly mark full text as unrecoverable. Never fakes a full report. */
export function appendReportUnavailable(sessionId: string, input: StoreReportInput, options: StoreAppendOptions & { base?: string } = {}): StoreEvent | undefined {
	if (!input.unavailable) return undefined;
	const { base, ...opts } = options;
	const existing = readReport(sessionId, input.reportId, base);
	const version = input.version ?? (existing ? existing.version + 1 : 1);
	if (existing && version <= existing.version) return undefined;
	const type = existing ? "report_upgrade" : "report_raw";
	return appendStoreEvent(sessionId, type, reportData({ ...input, version, fullAvailable: false, previewOnly: true }), base, { ...identityFromData(reportData(input)), ...opts });
}

/** Scope check for report records: identity is enforced where the record
 *  carries it; legacy records with no branch/goal stay readable. */
function reportInScope(record: StoreReportRecord, scope?: { branchId?: string; goalId?: string }): boolean {
	if (!scope) return true;
	if (scope.branchId && record.branchId !== undefined && record.branchId !== scope.branchId) return false;
	if (scope.goalId && record.goalId !== undefined && record.goalId !== scope.goalId) return false;
	return true;
}

/** Read one report by id; rawText is present when full text was persisted.
 *  With `scope`, only records whose carried branchId/goalId match pass. */
export function readReport(sessionId: string, reportId: string, base?: string, scope?: { branchId?: string; goalId?: string }): StoreReportRecord | undefined {
	const dir = smartTodoDir(sessionId, base);
	if (!existsSync(join(dir, "events.jsonl"))) return undefined;
	return collectReports(readEvents(dir)).find((r) => r.reportId === reportId && reportInScope(r, scope));
}

/** All reports for a node, ordered by dispatchId then attemptId (arrival
 *  order as tie-break), so late old dispatches never sort ahead of new ones.
 *  With `scope`, only records whose carried branchId/goalId match pass. */
export function readReportByNode(sessionId: string, nodeId: string, base?: string, scope?: { branchId?: string; goalId?: string }): StoreReportRecord[] {
	const dir = smartTodoDir(sessionId, base);
	if (!existsSync(join(dir, "events.jsonl"))) return [];
	return collectReports(readEvents(dir))
		.filter((r) => r.nodeId === nodeId && reportInScope(r, scope))
		.sort((a, b) => (a.dispatchId ?? "").localeCompare(b.dispatchId ?? "") || (a.attemptId ?? "").localeCompare(b.attemptId ?? "") || a.seq - b.seq);
}

// ---------------------------------------------------------------------------
// Materialization + incremental snapshot maintenance.
// ---------------------------------------------------------------------------

function collectNodeIds(events: readonly StoreEvent[]): Set<string> {
	const ids = new Set<string>();
	for (const event of events) {
		if (event.type === "state" && isRecord(event.data) && Array.isArray(event.data.nodes)) {
			for (const node of event.data.nodes) if (isRecord(node) && typeof node.id === "string") ids.add(node.id);
		}
	}
	return ids;
}

function snapshotFromState(state: SmartTodoState | undefined, byId: Map<string, SmartTodoVerdict>, nodeIds: Set<string>, verdictCount: number, decisions: number, requirements: number, events: readonly StoreEvent[]): StoreSnapshot {
	const archived = state?.nodes.reduce((sum, n) => sum + (n.archived?.completed ?? 0) + (n.archived?.dropped ?? 0), 0) ?? 0;
	return {
		sessionId: events[0]?.sessionId ?? "",
		...(state ? { state } : {}),
		verdicts: [...byId.values()].sort((a, b) => b.seq - a.seq),
		reports: collectReports(events),
		judgements: events.filter((e) => e.type === "judgement").map((e) => e.data),
		totals: {
			events: events.length,
			verdicts: Math.max(verdictCount, byId.size),
			nodes: nodeIds.size || (state?.nodes.length ?? 0),
			archived,
			decisions,
			requirements,
		},
		updatedAt: events.at(-1)?.at ?? 0,
	};
}

/** Materialize a snapshot from the event log. Verdicts dedupe by id
 *  (newest wins); archived totals come from the newest state event. */
export function materialize(events: readonly StoreEvent[], sessionId: string): StoreSnapshot {
	let state: SmartTodoState | undefined;
	const byId = new Map<string, SmartTodoVerdict>();
	const nodeIds = new Set<string>();
	let verdicts = 0;
	let decisions = 0;
	let requirements = 0;
	for (const event of events) {
		if (event.type === "state" && isRecord(event.data)) {
			state = event.data as unknown as SmartTodoState;
			for (const node of Array.isArray(state.nodes) ? state.nodes : []) {
				if (isRecord(node) && typeof node.id === "string") nodeIds.add(node.id);
			}
			for (const verdict of Array.isArray(state.verdicts) ? state.verdicts : []) {
				if (isRecord(verdict) && typeof verdict.id === "string") byId.set(verdict.id, verdict as SmartTodoVerdict);
			}
			decisions = Math.max(decisions, Array.isArray(state.decisions) ? state.decisions.length : 0);
			requirements = Math.max(requirements, Array.isArray(state.requirements) ? state.requirements.length : 0);
		} else if (event.type === "verdict" && isRecord(event.data) && typeof event.data.id === "string") {
			byId.set(event.data.id, event.data as unknown as SmartTodoVerdict);
		}
		if (event.type === "verdict") verdicts += 1;
	}
	const snapshot = snapshotFromState(state, byId, nodeIds, verdicts, decisions, requirements, events);
	snapshot.sessionId = sessionId;
	return snapshot;
}

/** Fold one event into a previous snapshot without re-reading the log. */
function applyEventToSnapshot(prev: StoreSnapshot, nodeIds: Set<string>, event: StoreEvent): { snapshot: StoreSnapshot; nodeIds: Set<string> } {
	const next: StoreSnapshot = {
		...prev,
		verdicts: prev.verdicts.slice(),
		reports: prev.reports ? prev.reports.slice() : [],
		judgements: prev.judgements ? prev.judgements.slice() : [],
		totals: { ...prev.totals },
		updatedAt: event.at,
	};
	next.totals.events = Math.max(next.totals.events, event.seq);
	const ids = new Set(nodeIds);
	if (event.type === "state" && isRecord(event.data)) {
		next.state = event.data as unknown as SmartTodoState;
		for (const node of Array.isArray(next.state.nodes) ? next.state.nodes : []) {
			if (isRecord(node) && typeof node.id === "string") ids.add(node.id);
		}
		const byId = new Map(next.verdicts.map((v) => [v.id, v]));
		for (const verdict of Array.isArray(next.state.verdicts) ? next.state.verdicts : []) {
			if (isRecord(verdict) && typeof verdict.id === "string") byId.set(verdict.id, verdict as SmartTodoVerdict);
		}
		next.verdicts = [...byId.values()].sort((a, b) => b.seq - a.seq);
		next.totals.verdicts = Math.max(next.totals.verdicts, byId.size);
		next.totals.decisions = Math.max(next.totals.decisions, Array.isArray(next.state.decisions) ? next.state.decisions.length : 0);
		next.totals.requirements = Math.max(next.totals.requirements, Array.isArray(next.state.requirements) ? next.state.requirements.length : 0);
		next.totals.archived = next.state.nodes.reduce((sum, n) => sum + (n.archived?.completed ?? 0) + (n.archived?.dropped ?? 0), 0);
		next.totals.nodes = ids.size || next.state.nodes.length;
	} else if (event.type === "verdict" && isRecord(event.data) && typeof event.data.id === "string") {
		const byId = new Map(next.verdicts.map((v) => [v.id, v]));
		byId.set(event.data.id, event.data as unknown as SmartTodoVerdict);
		next.verdicts = [...byId.values()].sort((a, b) => b.seq - a.seq);
		next.totals.verdicts = Math.max(next.totals.verdicts + 1, byId.size);
	} else if (event.type === "report_raw" || event.type === "report_summary" || event.type === "report_upgrade") {
		const map = new Map(next.reports.map((r) => [r.reportId, r]));
		applyReportEvent(map, event);
		next.reports = [...map.values()];
	} else if (event.type === "judgement") {
		next.judgements.push(event.data);
	}
	return { snapshot: next, nodeIds: ids };
}

function writeJsonAtomic(dir: string, name: string, value: unknown): void {
	const tmp = join(dir, `.${name}.tmp`);
	writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
	renameSync(tmp, join(dir, name));
}

function writeSnapshot(dir: string, snapshot: StoreSnapshot): void {
	writeJsonAtomic(dir, "snapshot.json", snapshot);
}

function checkpointFrom(dir: string, events: readonly StoreEvent[], snapshot: StoreSnapshot, nodeIds: Set<string>): StoreCheckpoint {
	const last = events.at(-1);
	return {
		version: 3,
		sessionId: snapshot.sessionId,
		seq: last?.seq ?? 0,
		watermark: last?.seq ?? 0,
		updatedAt: last?.at ?? 0,
		snapshot,
		nodeIds: [...nodeIds],
	};
}

function writeCheckpointFile(dir: string, checkpoint: StoreCheckpoint): void {
	writeJsonAtomic(dir, "checkpoint.json", checkpoint);
}

/** Rebuild checkpoint.json (+ snapshot.json) from the full event log.
 *  Returns the checkpoint, or undefined when the disk write failed. */
export function writeCheckpoint(sessionId: string, base?: string): StoreCheckpoint | undefined {
	try {
		const dir = smartTodoDir(sessionId, base);
		mkdirSync(dir, { recursive: true });
		const events = readEvents(dir);
		const snapshot = materialize(events, sanitizeId(sessionId));
		const checkpoint = checkpointFrom(dir, events, snapshot, collectNodeIds(events));
		writeCheckpointFile(dir, checkpoint);
		writeSnapshot(dir, snapshot);
		clearDegraded(dir);
		const cached = eventCache.get(dir);
		if (cached) { cached.snapshot = snapshot; cached.nodeIds = collectNodeIds(events); }
		return checkpoint;
	} catch (error) {
		markDegraded(smartTodoDir(sessionId, base), error);
		return undefined;
	}
}

/** Read the persisted checkpoint, or undefined when absent/corrupt. */
export function readCheckpoint(sessionId: string, base?: string): StoreCheckpoint | undefined {
	try {
		const file = join(smartTodoDir(sessionId, base), "checkpoint.json");
		if (!existsSync(file)) return undefined;
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoreCheckpoint>;
		if (parsed && parsed.version === 3 && typeof parsed.seq === "number" && parsed.snapshot && Array.isArray(parsed.snapshot.verdicts)) {
			return parsed as StoreCheckpoint;
		}
	} catch {
		// Corrupt checkpoint: caller rebuilds from events.
	}
	return undefined;
}

/** Watermark: seq of the last event folded into a checkpoint (0 when none). */
export function storeWatermark(sessionId: string, base?: string): number {
	return readCheckpoint(sessionId, base)?.seq ?? 0;
}

// ---------------------------------------------------------------------------
// Appends.
// ---------------------------------------------------------------------------

/** If the log does not end with a newline, a crash left a torn (or
 *  unterminated) trailing line. Isolate it with a newline BEFORE appending,
 *  so the next event starts on its own line and is not glued to — and lost
 *  with — the malformed tail on reread. */
function repairTornTail(dir: string): void {
	const file = join(dir, "events.jsonl");
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const { size } = fstatSync(fd);
		if (size === 0) return;
		const last = Buffer.allocUnsafe(1);
		readSync(fd, last, 0, 1, size - 1);
		if (last[0] !== 0x0a) appendFileSync(file, "\n", { mode: 0o600 });
	} catch {
		// No log yet, or unreadable: the append below surfaces any real error.
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function appendInternal(sessionId: string, type: StoreEventType, data: unknown, base: string | undefined, options: StoreAppendOptions): StoreEvent | undefined {
	const dir = smartTodoDir(sessionId, base);
	const sid = sanitizeId(sessionId);
	const prior = eventCache.get(dir);
	const priorStat: Stats | undefined = (() => { try { return statSync(join(dir, "events.jsonl")); } catch { return undefined; } })();
	// Only reuse the cached snapshot when the log on disk is exactly the one
	// we cached; otherwise fall back to a full (correct) materialize.
	const cacheFresh = Boolean(prior && priorStat && prior.ino === priorStat.ino && prior.size === priorStat.size && prior.mtimeMs === priorStat.mtimeMs && prior.snapshot && prior.nodeIds);
	const events = readEvents(dir);
	const fromData = identityFromData(data);
	const event: StoreEvent = {
		// Seq follows the last committed seq, not the count of parseable
		// lines: a torn/skipped line must not cause a seq collision.
		seq: (events.at(-1)?.seq ?? events.length) + 1,
		type,
		at: options.at ?? Date.now(),
		sessionId: sid,
		...(options.branchId ?? fromData.branchId ? { branchId: options.branchId ?? fromData.branchId } : {}),
		...(options.goalId ?? fromData.goalId ? { goalId: options.goalId ?? fromData.goalId } : {}),
		...(options.eventId ?? fromData.eventId ? { eventId: options.eventId ?? fromData.eventId } : {}),
		...(options.idempotencyKey ?? fromData.idempotencyKey ? { idempotencyKey: options.idempotencyKey ?? fromData.idempotencyKey } : {}),
		data,
	};
	try {
		mkdirSync(dir, { recursive: true });
		repairTornTail(dir);
		appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o600 });
		let snapshot: StoreSnapshot;
		let nodeIds: Set<string>;
		if (cacheFresh && prior!.snapshot && prior!.nodeIds) {
			const applied = applyEventToSnapshot(prior!.snapshot, prior!.nodeIds, event);
			snapshot = applied.snapshot;
			nodeIds = applied.nodeIds;
		} else {
			const all = [...events, event];
			snapshot = materialize(all, sid);
			nodeIds = collectNodeIds(all);
		}
		writeSnapshot(dir, snapshot);
		writeCheckpointFile(dir, checkpointFrom(dir, [...events, event], snapshot, nodeIds));
		try {
			const stat = statSync(join(dir, "events.jsonl"));
			eventCache.set(dir, { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, events: [...events, event], snapshot, nodeIds });
		} catch {
			eventCache.delete(dir);
		}
		clearDegraded(dir);
		return event;
	} catch (error) {
		markDegraded(dir, error);
		return undefined;
	}
}

/** Append one event and refresh the materialized snapshot. Never throws. */
export function appendStoreEvent(sessionId: string, type: StoreEventType, data: unknown, base?: string, options: StoreAppendOptions = {}): StoreEvent | undefined {
	try {
		return appendInternal(sessionId, type, data, base, options);
	} catch (error) {
		markDegraded(smartTodoDir(sessionId, base), error);
		return undefined;
	}
}

/** Idempotent append: if an event with this idempotency key already exists,
 *  return it without appending (crash-after-send retry dedupe). */
export function appendStoreEventOnce(
	sessionId: string,
	idempotencyKey: string,
	type: StoreEventType,
	data: unknown,
	base?: string,
	options: Omit<StoreAppendOptions, "idempotencyKey"> = {},
): StoreEvent | undefined {
	try {
		const dir = smartTodoDir(sessionId, base);
		if (existsSync(join(dir, "events.jsonl"))) {
			const existing = readEvents(dir).find((e) => e.idempotencyKey === idempotencyKey);
			if (existing) return existing;
		}
		return appendInternal(sessionId, type, data, base, { ...options, idempotencyKey });
	} catch (error) {
		markDegraded(smartTodoDir(sessionId, base), error);
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// Commit order: input → raw report → reducer state → reconcile → wake
// intent → host accept → wake receipt. Reconcile itself is not an event;
// it happens between the state append and the wake intent.
// ---------------------------------------------------------------------------

export const COMMIT_PHASES = ["input", "report_raw", "state", "reconcile", "wake_intent", "host_accept", "wake_receipt"] as const;
export type CommitPhase = (typeof COMMIT_PHASES)[number];

export interface CommitStep {
	phase: CommitPhase | string;
	type: StoreEventType;
	data: unknown;
	idempotencyKey?: string;
	branchId?: string;
	goalId?: string;
	eventId?: string;
}

/** Append commit steps in canonical order. Out-of-order phases are a
 *  programmer error and throw TypeError (disk failures never throw). */
export function appendCommitSequence(sessionId: string, steps: readonly CommitStep[], base?: string): (StoreEvent | undefined)[] {
	let lastIndex = -1;
	for (const step of steps) {
		const index = (COMMIT_PHASES as readonly string[]).indexOf(step.phase);
		if (index === -1 || index < lastIndex) throw new TypeError(`commit step phase "${step.phase}" is out of canonical order`);
		lastIndex = index;
	}
	return steps.map((step) => step.idempotencyKey
		? appendStoreEventOnce(sessionId, step.idempotencyKey, step.type, step.data, base, { branchId: step.branchId, goalId: step.goalId, eventId: step.eventId })
		: appendStoreEvent(sessionId, step.type, step.data, base, { branchId: step.branchId, goalId: step.goalId, eventId: step.eventId }));
}

export function appendInputEvent(sessionId: string, data: unknown, base?: string, options: StoreAppendOptions = {}): StoreEvent | undefined {
	return appendStoreEvent(sessionId, "input", data, base, options);
}

export function appendControlEvent(sessionId: string, data: unknown, base?: string, options: StoreAppendOptions = {}): StoreEvent | undefined {
	return appendStoreEvent(sessionId, "control", data, base, options);
}

export function appendOnboardingEvent(sessionId: string, data: unknown, base?: string, options: StoreAppendOptions = {}): StoreEvent | undefined {
	return appendStoreEvent(sessionId, "onboarding", data, base, options);
}

export function appendCompletionEvent(sessionId: string, data: unknown, base?: string, options: StoreAppendOptions = {}): StoreEvent | undefined {
	return appendStoreEvent(sessionId, "completion", data, base, options);
}

export function appendJudgementEvent(sessionId: string, data: unknown, base?: string, options: StoreAppendOptions = {}): StoreEvent | undefined {
	return appendStoreEvent(sessionId, "judgement", data, base, options);
}

/** Record a wake intent before sending; idempotent per attemptId so a
 *  crash after send but before receipt retries at-least-once with dedupe. */
export function appendWakeIntent(sessionId: string, attemptId: string, data: unknown, base?: string, options: StoreAppendOptions = {}): StoreEvent | undefined {
	return appendStoreEventOnce(sessionId, options.idempotencyKey ?? `wake-intent:${attemptId}`, "wake_intent", { attemptId, ...(isRecord(data) ? data : { payload: data }) }, base, options);
}

/** Record the host's wake receipt after acceptance. Idempotent per attempt. */
export function recordWakeReceipt(sessionId: string, attemptId: string, data: unknown, base?: string, options: StoreAppendOptions = {}): StoreEvent | undefined {
	return appendStoreEventOnce(sessionId, options.idempotencyKey ?? `wake-receipt:${attemptId}`, "wake_receipt", { attemptId, ...(isRecord(data) ? data : { payload: data }) }, base, options);
}

// ---------------------------------------------------------------------------
// Reads + branch/goal boundaries.
// ---------------------------------------------------------------------------

/** Pure filter: identity is enforced where an event carries it — an event
 *  with a branchId/goalId passes only on an exact match for that field.
 *  Legacy events with no identity at all stay readable (they predate
 *  branch/goal scoping); unscoped reads still return everything. */
export function filterStoreEvents(events: readonly StoreEvent[], filter: StoreIdentityFilter): StoreEvent[] {
	return events.filter((event) => {
		if (filter.sessionId && event.sessionId !== filter.sessionId) return false;
		if (filter.branchId && event.branchId !== undefined && event.branchId !== filter.branchId) return false;
		if (filter.goalId && event.goalId !== undefined && event.goalId !== filter.goalId) return false;
		return true;
	});
}

/** Read only the history belonging to one branch/goal. */
export function readStoreForBranch(sessionId: string, filter: { branchId?: string; goalId?: string }, base?: string): { events: StoreEvent[]; snapshot: StoreSnapshot } | undefined {
	const stored = readStore(sessionId, base);
	if (!stored) return undefined;
	const events = filterStoreEvents(stored.events, { sessionId: sanitizeId(sessionId), ...filter });
	return { events, snapshot: materialize(events, sanitizeId(sessionId)) };
}

function maxEventSeq(events: readonly StoreEvent[]): number {
	let max = 0;
	for (const event of events) if (typeof event.seq === "number" && event.seq > max) max = event.seq;
	return max;
}

/** Read the store for a session (events + snapshot), or undefined when none.
 *  The event log is authoritative. A checkpoint whose seq is behind the
 *  log's last seq (crash between event append and snapshot/checkpoint
 *  replacement) is REPLAYED forward over the checkpoint tail; a checkpoint
 *  ahead of the log is stale-future and rejected. `snapshot.json` alone is
 *  never trusted: restoring it would resurrect superseded state and drop
 *  committed events. */
export function readStore(sessionId: string, base?: string): { events: StoreEvent[]; snapshot: StoreSnapshot; degraded: boolean } | undefined {
	try {
		const dir = smartTodoDir(sessionId, base);
		if (!existsSync(join(dir, "events.jsonl")) && !existsSync(join(dir, "snapshot.json")) && !existsSync(join(dir, "checkpoint.json"))) return undefined;
		const events = readEvents(dir);
		const degraded = degradedByDir.has(dir);
		const lastSeq = maxEventSeq(events);
		const checkpoint = readCheckpoint(sessionId, base);
		if (checkpoint && checkpoint.snapshot && Number.isFinite(checkpoint.seq) && checkpoint.seq <= lastSeq) {
			if (checkpoint.seq === lastSeq) {
				return { events, snapshot: normalizeSnapshot(checkpoint.snapshot, events), degraded };
			}
			try {
				let snapshot = normalizeSnapshot(checkpoint.snapshot, events);
				let nodeIds = new Set(checkpoint.nodeIds ?? []);
				for (const event of events) {
					if (event.seq > checkpoint.seq) {
						const applied = applyEventToSnapshot(snapshot, nodeIds, event);
						snapshot = applied.snapshot;
						nodeIds = applied.nodeIds;
					}
				}
				return { events, snapshot, degraded };
			} catch {
				// Replay failure: fall through to a full materialize.
			}
		}
		return { events, snapshot: materialize(events, sanitizeId(sessionId)), degraded };
	} catch {
		return undefined;
	}
}

function normalizeSnapshot(snapshot: StoreSnapshot, events: readonly StoreEvent[]): StoreSnapshot {
	if (Array.isArray(snapshot.reports) && Array.isArray(snapshot.judgements)) return snapshot;
	return {
		...snapshot,
		reports: Array.isArray(snapshot.reports) ? snapshot.reports : collectReports(events),
		judgements: Array.isArray(snapshot.judgements) ? snapshot.judgements : events.filter((e) => e.type === "judgement").map((e) => e.data),
	};
}

/**
 * Complete history from journal snapshots, oldest → newest: the union of all
 * nodes by id (newest version wins) and all verdicts by id (newest wins).
 * This is what makes the durable store complete even though each journal
 * snapshot individually trims verdicts and archives closed leaves.
 */
export function collectHistory(states: readonly SmartTodoState[]): {
	nodes: SmartTodoState["nodes"];
	verdicts: SmartTodoVerdict[];
	archived: { completed: number; dropped: number };
	totals: { nodes: number; verdicts: number; decisions: number; requirements: number };
} {
	const nodesById = new Map<string, SmartTodoState["nodes"][number]>();
	const verdictsById = new Map<string, SmartTodoVerdict>();
	let archived = { completed: 0, dropped: 0 };
	let decisions = 0;
	let requirements = 0;
	for (const state of states) {
		for (const node of state.nodes ?? []) nodesById.set(node.id, node);
		for (const verdict of state.verdicts ?? []) verdictsById.set(verdict.id, verdict);
		if (state.nodes?.length) archived = state.nodes.reduce(
			(sum, n) => ({ completed: sum.completed + (n.archived?.completed ?? 0), dropped: sum.dropped + (n.archived?.dropped ?? 0) }),
			{ completed: 0, dropped: 0 },
		);
		decisions = state.decisions?.length ?? decisions;
		requirements = state.requirements?.length ?? requirements;
	}
	return {
		nodes: [...nodesById.values()],
		verdicts: [...verdictsById.values()].sort((a, b) => b.seq - a.seq),
		archived,
		totals: { nodes: nodesById.size, verdicts: verdictsById.size, decisions, requirements },
	};
}

/**
 * Backfill the store from journal `smart-todo-state` snapshots (oldest →
 * newest). Appends a state event only when the newest stored state is older
 * than the newest journal state, and verdict events for verdict ids the
 * store has not seen. Non-destructive: existing events are never rewritten
 * or deleted. Returns the number of events appended.
 */
export function migrateJournalSnapshots(sessionId: string, states: readonly SmartTodoState[], base?: string): number {
	try {
		const history = collectHistory(states);
		const existing = readStore(sessionId, base);
		const seen = new Set(existing?.snapshot.verdicts.map((v) => v.id) ?? []);
		let appended = 0;
		for (const verdict of history.verdicts) {
			if (seen.has(verdict.id)) continue;
			if (appendStoreEvent(sessionId, "verdict", verdict, base)) appended += 1;
			seen.add(verdict.id);
		}
		const newest = states.at(-1);
		const storedRevision = existing?.snapshot.state?.revision ?? -1;
		if (newest && newest.revision > storedRevision) {
			if (appendStoreEvent(sessionId, "state", newest, base)) appended += 1;
		}
		return appended;
	} catch {
		return 0;
	}
}
