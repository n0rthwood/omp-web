// Checkpoint replay for sanitized session fixtures (Smart TODO phase 1).
//
// `lab/replay.ts` only builds judge materials from a flat fixture: it never
// restores a task map, claims, decisions or verdicts, so it cannot answer
// "what did the state look like at 17:38, using only events up to then?".
// This module folds a fixture's ordered events into a real `SmartTodoState`
// plus the full (untrimmed) verdict history, decision set, requirement
// claims and version watermarks.
//
// Contract: pure (no I/O, no SDK imports). `replayUpTo` applies exactly the
// prefix of events up to the checkpoint's `upToEvent` — nothing later is
// read into the result, so a checkpoint can never be explained by future
// information. Pinned `stateSeq` values (from the design doc) must be
// strictly increasing; unpinned state-bearing events advance the sequence
// by one. Non-state events (owner/agent messages, deliveries, tool batches)
// never move the state sequence.

import { isRecord } from "./drive";
import { isState, type SmartTodoFinding, type SmartTodoOwnerDecision, type SmartTodoRequirement, type SmartTodoState, type SmartTodoVerdict } from "../src/state";
import { emptyVersions, intentKeyFor } from "../src/protocol";

export interface ReplayRequirementSpec {
	id: string;
	text: string;
	quote: string;
	origin: "owner" | "judge" | "agent";
	ownerCheck?: boolean;
}

export interface ReplayEvent {
	id: string;
	/** ISO-8601 UTC. Optional on verdicts whose wall time the evidence pack does not pin. */
	at?: string;
	/** Pinned state sequence (design doc §1.2). Must be strictly increasing. */
	stateSeq?: number;
	kind:
		| "init" | "ledger" | "verdict" | "nodes" | "nodes_closed" | "node_status"
		| "decision_created" | "decision_answered" | "requirement_status"
		| "owner_message" | "agent_message" | "delivery" | "progress" | "tool_batch";
	[k: string]: unknown;
}

export interface ReplayCheckpointSpec {
	id: string;
	label: string;
	at?: string;
	upToEvent: string;
}

export interface ReplayFixture {
	id: string;
	sessionId: string;
	source: string;
	goal: string;
	requirements: ReplayRequirementSpec[];
	events: ReplayEvent[];
	checkpoints: ReplayCheckpointSpec[];
	finalTotals?: Record<string, unknown>;
}

export interface ReplayDelivery {
	eventId: string;
	at?: string;
	label: string;
	evidence: string;
	usable: "unknown" | boolean;
	http200DoesNotImplyUsable?: boolean;
}

export interface ReplayToolBatch {
	eventId: string;
	window?: string;
	at?: string;
	counts: Record<string, number>;
}

export interface ReplayOwnerInput {
	eventId: string;
	at?: string;
	text: string;
	flags: Record<string, unknown>;
}

export interface ReplayControl {
	pausedByOwner: boolean;
	scopeAmbiguous: boolean;
	/** True only if an event explicitly claims a system continue. Never inferred. */
	systemContinueClaimed: boolean;
	lastOwnerInputKind: "continue" | "pause" | "scope-ambiguous" | "question" | "authorization" | "other" | null;
}

export interface ReplayWatermarks {
	stateSeq: number;
	revision: number;
	lastEventId: string;
	lastEventAt?: string;
	verdictSeq: number;
	verdictCount: number;
	decisionCount: number;
	ledgerRequirementIds: string[];
	openDecisionIds: string[];
	closedNodeCount: number;
	openNodeCount: number;
}

export interface ReplayCheckpoint {
	id: string;
	label: string;
	at?: string;
	upToEvent: string;
	/** Event ids actually folded, in order: always a prefix of `fixture.events`. */
	appliedEventIds: string[];
	state: SmartTodoState;
	/** Full verdict history; `state.verdicts` is only the newest 12 (live ring). */
	verdicts: SmartTodoVerdict[];
	decisions: SmartTodoOwnerDecision[];
	/** Requirement claims: `met` ones carry evidence; the rest are unverified. */
	claims: { met: { id: string; evidence?: string }[]; unverified: string[] };
	watermarks: ReplayWatermarks;
	control: ReplayControl;
	deliveries: ReplayDelivery[];
	toolBatches: ReplayToolBatch[];
	ownerInputs: ReplayOwnerInput[];
}

const EVENT_KINDS: Record<string, true> = {
	init: true, ledger: true, verdict: true, nodes: true, nodes_closed: true, node_status: true,
	decision_created: true, decision_answered: true, requirement_status: true,
	owner_message: true, agent_message: true, delivery: true, progress: true, tool_batch: true,
};

/** State-bearing events advance the state sequence; the rest are records only. */
const STATE_BEARING: Record<string, true> = {
	init: true, ledger: true, verdict: true, nodes: true, nodes_closed: true, node_status: true,
	decision_created: true, decision_answered: true, requirement_status: true,
};

function fail(message: string): never {
	throw new Error(`replay-state: ${message}`);
}

function requireString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) fail(`${label} must be a non-empty string`);
	return value as string;
}

function requireArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) fail(`${label} must be an array`);
	return value as unknown[];
}

/** Validate a parsed fixture document. Returns it as a `ReplayFixture`. */
export function loadReplayFixture(raw: unknown): ReplayFixture {
	if (!isRecord(raw)) fail("fixture must be an object");
	const fixture = raw as unknown as ReplayFixture;
	requireString(fixture.id, "fixture.id");
	requireString(fixture.goal, "fixture.goal");
	const requirements = requireArray(fixture.requirements, "fixture.requirements");
	const seenReq = new Set<string>();
	for (const entry of requirements) {
		if (!isRecord(entry)) fail("fixture.requirements entries must be objects");
		const id = requireString(entry.id, "requirement.id");
		if (!/^R[1-9]\d*$/.test(id) || seenReq.has(id)) fail(`duplicate or malformed requirement id ${id}`);
		seenReq.add(id);
		requireString(entry.text, `requirement ${id}.text`);
		requireString(entry.quote, `requirement ${id}.quote`);
	}
	const events = requireArray(fixture.events, "fixture.events");
	if (events.length === 0) fail("fixture.events must not be empty");
	const seenEvent = new Set<string>();
	let lastAt: string | undefined;
	let lastStateSeq = 0;
	for (const entry of events) {
		if (!isRecord(entry)) fail("fixture.events entries must be objects");
		const id = requireString(entry.id, "event.id");
		if (seenEvent.has(id)) fail(`duplicate event id ${id}`);
		seenEvent.add(id);
		if (!EVENT_KINDS[String(entry.kind)]) fail(`event ${id} has unknown kind ${String(entry.kind)}`);
		if (typeof entry.at === "string") {
			if (lastAt !== undefined && entry.at < lastAt) fail(`event ${id} goes backwards in time (${entry.at} < ${lastAt})`);
			lastAt = entry.at;
		}
		if (typeof entry.stateSeq === "number") {
			if (!Number.isSafeInteger(entry.stateSeq) || entry.stateSeq <= lastStateSeq) {
				fail(`event ${id} stateSeq ${entry.stateSeq} is not strictly increasing`);
			}
			lastStateSeq = entry.stateSeq;
		}
		if (entry.kind === "decision_answered" && entry.actor !== "owner") {
			fail(`event ${id} answers a decision without actor "owner"`);
		}
	}
	const checkpoints = requireArray(fixture.checkpoints, "fixture.checkpoints");
	const seenCheckpoint = new Set<string>();
	let lastCheckpointIndex = -1;
	for (const entry of checkpoints) {
		if (!isRecord(entry)) fail("fixture.checkpoints entries must be objects");
		const id = requireString(entry.id, "checkpoint.id");
		if (seenCheckpoint.has(id)) fail(`duplicate checkpoint id ${id}`);
		seenCheckpoint.add(id);
		const index = events.findIndex((e) => isRecord(e) && e.id === entry.upToEvent);
		if (index < 0) fail(`checkpoint ${id} upToEvent ${String(entry.upToEvent)} is not an event`);
		if (index <= lastCheckpointIndex) fail(`checkpoint ${id} is not after the previous checkpoint`);
		lastCheckpointIndex = index;
	}
	return fixture;
}

export function checkpointById(fixture: ReplayFixture, checkpointId: string): ReplayCheckpointSpec {
	const spec = fixture.checkpoints.find((c) => c.id === checkpointId);
	if (!spec) fail(`unknown checkpoint ${checkpointId}`);
	return spec;
}

function emptyState(goal: string, seq: number): SmartTodoState {
	return {
		// v3 shape: replayed checkpoints must pass isStateV3, not only the
		// v2 fallback, so consumers reading control/completion/obligations
		// never see undefined.
		version: 3,
		versions: emptyVersions(),
		verifications: [],
		authorizations: [],
		control: { mode: "active", setBy: "system", inputId: "", seq, reason: "initialized", allowedActions: [], forbiddenActions: [] },
		onboarding: null,
		completion: { summaryState: "none", completionVersion: 0, attempts: 0, acknowledged: false, summaryFailed: false },
		cycle: null,
		obligations: [],
		inputs: [],
		reports: [],
		// Mainline text is capped at 400 chars in live state; the goal itself is kept whole.
		mainline: { text: goal.slice(0, 400), seq },
		btw: [],
		audit: [],
		goal: { source: "plugin", text: goal },
		goalHistory: [{ text: goal, seq, origin: "user" }],
		nodes: [{ id: "t0", parentId: null, title: goal, kind: "goal", status: "in_progress", origin: "user", createdSeq: seq, updatedSeq: seq }],
		focus: null,
		requirements: [],
		verdicts: [],
		decisions: [],
		seq,
		revision: seq,
		pendingContext: false,
		language: "zh",
		spend: { calls: 0, inputTokens: 0, outputTokens: 0 },
	};
}

interface Fold {
	state: SmartTodoState;
	verdicts: SmartTodoVerdict[];
	deliveries: ReplayDelivery[];
	toolBatches: ReplayToolBatch[];
	ownerInputs: ReplayOwnerInput[];
	control: ReplayControl;
}

function findNode(state: SmartTodoState, id: string): SmartTodoState["nodes"][number] {
	const node = state.nodes.find((n) => n.id === id);
	if (!node) fail(`unknown node ${id}`);
	return node;
}

function makeNode(raw: Record<string, unknown>, seq: number): SmartTodoState["nodes"][number] {
	const node: SmartTodoState["nodes"][number] = {
		id: requireString(raw.id, "node.id"),
		parentId: requireString(raw.parentId, "node.parentId"),
		title: requireString(raw.title, "node.title"),
		kind: (raw.kind === "subgoal" ? "subgoal" : "task") as "subgoal" | "task",
		status: "pending",
		origin: "agent",
		createdSeq: seq,
		updatedSeq: seq,
	};
	if (typeof raw.purpose === "string" && raw.purpose) node.purpose = raw.purpose;
	if (Array.isArray(raw.serves)) node.serves = raw.serves.filter((s): s is string => typeof s === "string");
	return node;
}

function makeDecision(raw: Record<string, unknown>, seq: number): SmartTodoOwnerDecision {
	const nodeId = typeof raw.nodeId === "string" && raw.nodeId ? raw.nodeId : undefined;
	const requirementId = typeof raw.requirementId === "string" && raw.requirementId ? raw.requirementId : undefined;
	const decision: SmartTodoOwnerDecision = {
		id: requireString(raw.id, "decision.id"),
		intentKey: intentKeyFor({ kind: "decision", ...(nodeId ? { nodeId } : {}), ...(requirementId ? { requirementId } : {}) }),
		question: requireString(raw.question, "decision.question"),
		why: requireString(raw.why, "decision.why"),
		options: Array.isArray(raw.options) ? raw.options.filter((o): o is string => typeof o === "string") : [],
		whoMustAct: "owner",
		resolutionType: "explicit_authorization",
		status: "waiting_owner",
		thread: [],
		seq,
		...(nodeId ? { nodeId } : {}),
		...(requirementId ? { requirementId } : {}),
	};
	return decision;
}

function applyVerdict(fold: Fold, raw: Record<string, unknown>, seq: number): void {
	const verdict: SmartTodoVerdict = {
		id: requireString(raw.id, "verdict.id"),
		kind: (["ledger", "triage", "acceptance", "stop", "plan"].includes(String(raw.kind)) ? raw.kind : "stop") as SmartTodoVerdict["kind"],
		conclusion: requireString(raw.conclusion, "verdict.conclusion"),
		reasoning: typeof raw.reasoning === "string" ? raw.reasoning : "",
		quotes: [],
		seq,
	};
	if (Array.isArray(raw.findings)) {
		verdict.findings = raw.findings.filter(isRecord).map((f): SmartTodoFinding => ({
			question: requireString(f.question, "finding.question"),
			subject: requireString(f.subject, "finding.subject"),
			finding: requireString(f.finding, "finding.finding"),
			reasoning: typeof f.reasoning === "string" ? f.reasoning : "",
			...(typeof f.type === "string" && (["scope", "requirement", "audit", "owner_need"] as const).includes(f.type as "scope" | "requirement" | "audit" | "owner_need")
				? { type: f.type as SmartTodoFinding["type"] }
				: {}),
		}));
	}
	fold.verdicts.push(verdict);
	// Live state keeps only the newest MAX_VERDICTs ring; history stays here.
	fold.state.verdicts = fold.verdicts.slice(-12);
}

function applyEvent(fold: Fold, fixture: ReplayFixture, event: ReplayEvent): void {
	const state = fold.state;
	let seq = state.seq;
	if (typeof event.stateSeq === "number") {
		if (event.stateSeq <= seq && event.kind !== "init") fail(`event ${event.id} stateSeq ${event.stateSeq} does not advance ${seq}`);
		seq = event.stateSeq;
		} else if (STATE_BEARING[event.kind] && event.kind !== "init") {
		seq += 1;
	}
	state.seq = seq;
	state.revision = seq;

	switch (event.kind) {
		case "init":
			// State was bootstrapped by the caller with this event's seq.
			break;
		case "ledger": {
			state.requirements = fixtureRequirements(fixture, event, seq);
			applyVerdict(fold, event.verdict as Record<string, unknown>, seq);
			break;
		}
		case "verdict": {
			applyVerdict(fold, event.verdict as Record<string, unknown>, seq);
			const effects = isRecord(event.effects) ? event.effects : {};
			for (const raw of requireArray(effects.createNodes ?? [], `${event.id}.effects.createNodes`)) {
				state.nodes.push(makeNode(raw as Record<string, unknown>, seq));
			}
			for (const raw of requireArray(effects.createDecisions ?? [], `${event.id}.effects.createDecisions`)) {
				state.decisions.push(makeDecision(raw as Record<string, unknown>, seq));
			}
			break;
		}
		case "nodes":
			for (const raw of requireArray(event.nodes, `${event.id}.nodes`)) {
				state.nodes.push(makeNode(raw as Record<string, unknown>, seq));
			}
			break;
		case "nodes_closed":
			for (const id of requireArray(event.completed, `${event.id}.completed`)) {
				const node = findNode(state, String(id));
				node.status = "completed";
				node.completedSeq = seq;
				node.updatedSeq = seq;
			}
			for (const id of requireArray(event.dropped ?? [], `${event.id}.dropped`)) {
				const node = findNode(state, String(id));
				node.status = "dropped";
				node.completedSeq = seq;
				node.updatedSeq = seq;
			}
			break;
		case "node_status": {
			const node = findNode(state, requireString(event.nodeId, `${event.id}.nodeId`));
			node.status = event.status === "completed" ? "completed" : "dropped";
			node.completedSeq = seq;
			node.updatedSeq = seq;
			break;
		}
		case "decision_created":
			state.decisions.push(makeDecision(event.decision as Record<string, unknown>, seq));
			break;
		case "decision_answered": {
			const decision = state.decisions.find((d) => d.id === event.decisionId);
			if (!decision) fail(`event ${event.id} answers unknown decision ${String(event.decisionId)}`);
			const answer = requireString(event.answer, `${event.id}.answer`);
			decision.status = "resolved";
			decision.answer = answer;
			decision.thread = [{ seq, role: "owner", text: answer, createdAt: event.at ?? "" }];
			decision.resolution = { by: "owner", text: answer, reasoning: answer, seq };
			break;
		}
		case "requirement_status": {
			const requirement = state.requirements.find((r) => r.id === event.requirementId);
			if (!requirement) fail(`event ${event.id} touches unknown requirement ${String(event.requirementId)}`);
			requirement.status = event.status === "met" ? "met" : "open";
			if (typeof event.evidence === "string" && event.evidence) requirement.evidence = event.evidence;
			break;
		}
		case "owner_message": {
			const flags = isRecord(event.flags) ? event.flags : {};
			fold.ownerInputs.push({ eventId: event.id, ...(event.at ? { at: event.at } : {}), text: requireString(event.text, `${event.id}.text`), flags });
			if (flags.control === "pause") {
				fold.control.pausedByOwner = true;
				fold.control.lastOwnerInputKind = "pause";
			} else if (flags.scope === "ambiguous") {
				fold.control.scopeAmbiguous = true;
				fold.control.lastOwnerInputKind = "scope-ambiguous";
			} else if (flags.isSystemContinue === true) {
				fold.control.systemContinueClaimed = true;
				fold.control.lastOwnerInputKind = "continue";
			} else if (event.text === "继续") {
				fold.control.lastOwnerInputKind = "continue";
			} else if ("allow" in flags) {
				fold.control.lastOwnerInputKind = "authorization";
			} else {
				fold.control.lastOwnerInputKind = "other";
			}
			break;
		}
		case "delivery":
			fold.deliveries.push({
				eventId: event.id,
				...(event.at ? { at: event.at } : {}),
				label: requireString(event.label, `${event.id}.label`),
				evidence: requireString(event.evidence, `${event.id}.evidence`),
				usable: event.usable === true ? true : "unknown",
				...(event.http200DoesNotImplyUsable === true ? { http200DoesNotImplyUsable: true } : {}),
			});
			break;
		case "tool_batch":
			fold.toolBatches.push({
				eventId: event.id,
				...(typeof event.window === "string" ? { window: event.window } : {}),
				...(event.at ? { at: event.at } : {}),
				counts: (isRecord(event.counts) ? event.counts : {}) as Record<string, number>,
			});
			break;
		case "progress":
		case "agent_message":
			// Recorded in the event log only; no state field in v2 carries them.
			break;
	}
}

// Ledger requirements come from the fixture master list, applied only when
// the ledger event is reached, so an earlier checkpoint cannot leak them.
function fixtureRequirements(fixture: ReplayFixture, event: ReplayEvent, seq: number): SmartTodoRequirement[] {
	// "all" applies the master list; the R12-unknown marker applies the
	// same list but records that only R1–R11 wording is preserved
	// (fixture fact vs unknown, SHOULD-FIX 26).
	if (event.requirements !== "all" && event.requirements !== "R1-R11 wording preserved; R12 unknown") fail(`ledger event ${event.id} must use requirements: "all"`);
	return fixture.requirements.map((r) => ({
		id: r.id,
		text: r.text,
		quote: r.quote,
		source: { kind: "goal" as const, seq },
		origin: r.origin,
		status: "open" as const,
		...(r.ownerCheck ? { ownerCheck: true } : {}),
	}));
}

/**
 * Restore the state at a checkpoint (by checkpoint id or bare event id).
 * Applies exactly `fixture.events[0..upToEvent]`; events after the cutoff
 * are never folded, so future information cannot leak into the result.
 */
export function replayUpTo(fixture: ReplayFixture, checkpointIdOrEventId: string): ReplayCheckpoint {
	const spec = fixture.checkpoints.find((c) => c.id === checkpointIdOrEventId);
	const upToEvent = spec?.upToEvent ?? checkpointIdOrEventId;
	const index = fixture.events.findIndex((e) => e.id === upToEvent);
	if (index < 0) fail(`unknown checkpoint or event ${checkpointIdOrEventId}`);
	if (spec?.at !== undefined) {
		for (const event of fixture.events.slice(0, index + 1)) {
			if (event.at !== undefined && event.at > spec.at) {
				fail(`checkpoint ${spec.id} at ${spec.at} includes later event ${event.id} at ${event.at}`);
			}
		}
	}
	const first = fixture.events[0];
	if (!first || first.kind !== "init") fail("fixture must start with an init event");
	const fold: Fold = {
		state: emptyState(fixture.goal, typeof first.stateSeq === "number" ? first.stateSeq : 1),
		verdicts: [],
		deliveries: [],
		toolBatches: [],
		ownerInputs: [],
		control: { pausedByOwner: false, scopeAmbiguous: false, systemContinueClaimed: false, lastOwnerInputKind: null },
	};
	const appliedEventIds: string[] = [];
	for (const event of fixture.events.slice(0, index + 1)) {
		applyEvent(fold, fixture, event);
		appliedEventIds.push(event.id);
	}
	if (!isState(fold.state)) fail(`replay at ${upToEvent} produced an invalid SmartTodoState`);
	const state = fold.state;
	const met = state.requirements.filter((r) => r.status === "met");
	return {
		id: spec?.id ?? `at-${upToEvent}`,
		label: spec?.label ?? `state at event ${upToEvent}`,
		...(spec?.at ? { at: spec.at } : {}),
		upToEvent,
		appliedEventIds,
		state,
		verdicts: fold.verdicts,
		decisions: state.decisions,
		claims: {
			met: met.map((r) => ({ id: r.id, ...(r.evidence ? { evidence: r.evidence } : {}) })),
			unverified: state.requirements.filter((r) => r.status !== "met").map((r) => r.id),
		},
		watermarks: {
			stateSeq: state.seq,
			revision: state.revision,
			lastEventId: upToEvent,
			...(fixture.events[index].at ? { lastEventAt: fixture.events[index].at } : {}),
			verdictSeq: fold.verdicts.at(-1)?.seq ?? 0,
			verdictCount: fold.verdicts.length,
			decisionCount: state.decisions.length,
			ledgerRequirementIds: state.requirements.map((r) => r.id),
			openDecisionIds: state.decisions.filter((d) => d.status === "waiting_owner" || d.status === "waiting_agent").map((d) => d.id),
			closedNodeCount: state.nodes.filter((n) => n.status === "completed" || n.status === "dropped").length,
			openNodeCount: state.nodes.filter((n) => n.status !== "completed" && n.status !== "dropped").length,
		},
		control: fold.control,
		deliveries: fold.deliveries,
		toolBatches: fold.toolBatches,
		ownerInputs: fold.ownerInputs,
	};
}

/** Replay by checkpoint id only (unlike `replayUpTo`, a bare event id is rejected). */
export function replayCheckpoint(fixture: ReplayFixture, checkpointId: string): ReplayCheckpoint {
	checkpointById(fixture, checkpointId);
	return replayUpTo(fixture, checkpointId);
}

/** Assert the checkpoint is an exact prefix replay: no gap, no future event. */
export function assertPrefixReplay(fixture: ReplayFixture, checkpointId: string): ReplayCheckpoint {
	const spec = checkpointById(fixture, checkpointId);
	const checkpoint = replayUpTo(fixture, checkpointId);
	const expected = fixture.events.slice(0, fixture.events.findIndex((e) => e.id === spec.upToEvent) + 1).map((e) => e.id);
	if (JSON.stringify(checkpoint.appliedEventIds) !== JSON.stringify(expected)) {
		fail(`checkpoint ${checkpointId} applied ${checkpoint.appliedEventIds} instead of prefix ${expected}`);
	}
	return checkpoint;
}

/** A requirement is verified only when it is `met` with evidence attached. */
export function isRequirementVerified(checkpoint: ReplayCheckpoint, requirementId: string): boolean {
	const requirement = checkpoint.state.requirements.find((r) => r.id === requirementId);
	return requirement?.status === "met" && typeof requirement.evidence === "string" && requirement.evidence.length > 0;
}

export function openDecisionIds(checkpoint: ReplayCheckpoint): string[] {
	return checkpoint.state.decisions.filter((d) => d.status === "waiting_owner" || d.status === "waiting_agent").map((d) => d.id);
}
