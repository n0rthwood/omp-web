// Smart TODO v2 durable store (#210): complete, append-only, per session.
//
// Layer 1 (this module) is the human-visible truth: every node, verdict,
// decision and progress event, never trimmed. Layer 2 is the bounded model
// projection (`buildProjection` in render.ts) generated from state; trimming
// there never touches this store.
//
// Layout: <agentDir>/smart-todo/<sessionId>/
//   events.jsonl  — append-only event log (one JSON object per line)
//   snapshot.json — materialized state + history totals, rebuilt from events
//
// The journal's `smart-todo-state` snapshots remain the live source for the
// extension itself; the store is a best-effort mirror written on every save
// and backfilled from journal history on rebuild (`migrateJournalSnapshots`).
// Store writes never throw into the caller: a broken disk must not break a
// session. Pure helpers (`collectHistory`, `migrateJournalSnapshots` planning)
// are exported for tests.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import type { SmartTodoState, SmartTodoVerdict } from "./state";

export type StoreEventType =
	| "state" | "verdict" | "decision" | "answer" | "owner_message" | "progress" | "dispatch" | "language" | "start" | "promote";

export interface StoreEvent {
	seq: number;
	type: StoreEventType;
	at: number;
	sessionId: string;
	data: unknown;
}

export interface StoreSnapshot {
	sessionId: string;
	/** Newest materialized state, when a state event was seen. */
	state?: SmartTodoState;
	/** All distinct verdicts seen, newest first (never trimmed). */
	verdicts: SmartTodoVerdict[];
	/** Totals over every event ever appended. */
	totals: { events: number; verdicts: number; nodes: number; archived: number; decisions: number; requirements: number };
	updatedAt: number;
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

function readEvents(dir: string): StoreEvent[] {
	const file = join(dir, "events.jsonl");
	if (!existsSync(file)) return [];
	const out: StoreEvent[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isRecord(parsed) && typeof parsed.seq === "number" && typeof parsed.type === "string") out.push(parsed as unknown as StoreEvent);
		} catch {
			// A torn last line from a crash is skipped, never fatal.
		}
	}
	return out;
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
	const archived = state?.nodes.reduce((sum, n) => sum + (n.archived?.completed ?? 0) + (n.archived?.dropped ?? 0), 0) ?? 0;
	return {
		sessionId,
		...(state ? { state } : {}),
		verdicts: [...byId.values()].sort((a, b) => b.seq - a.seq),
		totals: {
			events: events.length,
			verdicts: Math.max(verdicts, byId.size),
			nodes: nodeIds.size || (state?.nodes.length ?? 0),
			archived,
			decisions,
			requirements,
		},
		updatedAt: events.at(-1)?.at ?? 0,
	};
}

function writeSnapshot(dir: string, snapshot: StoreSnapshot): void {
	const tmp = join(dir, ".snapshot.tmp");
	writeFileSync(tmp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
	renameSync(tmp, join(dir, "snapshot.json"));
}

/** Append one event and refresh the materialized snapshot. Never throws. */
export function appendStoreEvent(sessionId: string, type: StoreEventType, data: unknown, base?: string): StoreEvent | undefined {
	try {
		const dir = smartTodoDir(sessionId, base);
		mkdirSync(dir, { recursive: true });
		const events = readEvents(dir);
		const event: StoreEvent = { seq: events.length + 1, type, at: Date.now(), sessionId: sanitizeId(sessionId), data };
		appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o600 });
		writeSnapshot(dir, materialize([...events, event], event.sessionId));
		return event;
	} catch {
		return undefined;
	}
}

/** Read the store for a session (events + snapshot), or undefined when none. */
export function readStore(sessionId: string, base?: string): { events: StoreEvent[]; snapshot: StoreSnapshot } | undefined {
	try {
		const dir = smartTodoDir(sessionId, base);
		if (!existsSync(join(dir, "events.jsonl")) && !existsSync(join(dir, "snapshot.json"))) return undefined;
		const events = readEvents(dir);
		let snapshot: StoreSnapshot | undefined;
		if (existsSync(join(dir, "snapshot.json"))) {
			try {
				const parsed = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as StoreSnapshot;
				if (parsed && Array.isArray(parsed.verdicts)) snapshot = parsed;
			} catch {
				// Rebuild from events below.
			}
		}
		return { events, snapshot: snapshot ?? materialize(events, sanitizeId(sessionId)) };
	} catch {
		return undefined;
	}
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
