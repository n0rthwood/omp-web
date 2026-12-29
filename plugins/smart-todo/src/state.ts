// Smart TODO tree state: pure reducer + validator + recap renderer.
//
// Frozen contract (#205): no I/O, no SDK imports. `mutate` / `applyReview`
// never mutate their input — they work on a deep clone and throw on any
// invalid operation or batch, so a rejected batch leaves `prev` untouched.

export type SmartTodoStatus = "pending" | "in_progress" | "blocked" | "completed" | "dropped";
export type SmartTodoKind = "goal" | "subgoal" | "task";
export type SmartTodoOrigin = "user" | "agent" | "reviewer";
export type SmartTodoPriority = "now" | "next" | "later";
export type SmartTodoProgress = "on_track" | "stalled" | "off_track" | "done";

export interface SmartTodoNode {
	id: string; // plugin-allocated: t0 root, children t1, t1.2, t1.2.1
	parentId: string | null;
	title: string; // <= 100 chars (native root objective may be longer), stored raw
	kind: SmartTodoKind;
	status: SmartTodoStatus;
	priority?: SmartTodoPriority;
	origin: SmartTodoOrigin;
	rationale?: string; // required for subgoals, <= 160 chars
	evidence?: string; // <= 160 chars
	createdSeq: number;
	updatedSeq: number;
	completedSeq?: number;
}

export interface SmartTodoProposal {
	id: string;
	op: "done" | "drop" | "start" | "focus";
	nodeId: string;
	evidence?: string;
	seq: number;
}

export interface SmartTodoState {
	version: 1;
	goal: {
		source: "native" | "plugin";
		nativeGoalId?: string;
		text: string;
		requestExcerpt?: string;
	};
	goalHistory: { text: string; seq: number; origin: "user" | "agent" }[];
	nodes: SmartTodoNode[];
	focus: string | null;
	proposals: SmartTodoProposal[];
	/** High-water mark: a late confirm must never apply to a different proposal. */
	lastProposalId?: number;
	rollingSummary: string;
	seq: number;
	lastReviewSeq: number;
	revision: number;
	pendingContext: boolean;
	spend: { reviews: number; inputTokens: number; outputTokens: number };
	flag?: { kind: "drift" | "blocker"; note: string };
	disabled?: boolean;
	lastProgress?: SmartTodoProgress;
}

export interface Limits {
	maxNodes: number;
	maxDepth: number;
}

export const MAX_STATE_BYTES = 12288; // 12 KiB hard cap on serialized state
export const MAX_STATE_WORKING_BYTES = 11264; // 12 KiB minus 1 KiB room for spend/summary
export const MAX_RECAP_BYTES = 1536; // 1.5 KiB model-facing recap
export const MAX_TITLE_CHARS = 100;
export const MAX_NOTE_CHARS = 160;
export const MAX_EXCERPT_CHARS = 1000;

const STATUSES: readonly string[] = ["pending", "in_progress", "blocked", "completed", "dropped"];
const KINDS: readonly string[] = ["goal", "subgoal", "task"];
const PRIORITIES: readonly string[] = ["now", "next", "later"];
const ORIGINS: readonly string[] = ["user", "agent", "reviewer"];
const PROGRESS: readonly string[] = ["on_track", "stalled", "off_track", "done"];
const PROPOSAL_OPS: readonly string[] = ["done", "drop", "start", "focus"];

const encoder = new TextEncoder();

function byteLen(s: string): number {
	return encoder.encode(s).length;
}
function charLen(s: string): number {
	return [...s].length;
}
function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isNonEmptyString(v: unknown): v is string {
	return typeof v === "string" && v.trim().length > 0;
}
function clone<T>(v: T): T {
	return structuredClone(v);
}
function stateBytes(s: SmartTodoState): number {
	return byteLen(JSON.stringify(s));
}
// Baseline serialization length of the reserved fields at zero/empty. The
// 1 KiB between the working and absolute caps is headroom for growth of
// these review-booked fields, not for tree content.
const RESERVED_SPEND_BYTES = byteLen(JSON.stringify({ reviews: 0, inputTokens: 0, outputTokens: 0 }));

function reservedOverhead(s: SmartTodoState): number {
	return byteLen(JSON.stringify(s.rollingSummary)) - 2
		+ byteLen(JSON.stringify(s.spend)) - RESERVED_SPEND_BYTES
		+ byteLen(String(s.lastReviewSeq)) - 1;
}

function measureState(s: SmartTodoState): { total: number; working: number } {
	const total = stateBytes(s);
	return { total, working: total - reservedOverhead(s) };
}

function fail(message: string): never {
	throw new Error(`smart_todo: ${message}`);
}
function checkLimits(limits: Limits): void {
	if (!isPlainObject(limits) || !Number.isInteger(limits.maxNodes) || limits.maxNodes < 1 || !Number.isInteger(limits.maxDepth) || limits.maxDepth < 0) {
		fail("invalid limits (maxNodes and maxDepth must be non-negative integers, maxNodes >= 1)");
	}
}
function isTerminal(status: SmartTodoStatus): boolean {
	return status === "completed" || status === "dropped";
}
function isOpen(status: SmartTodoStatus): boolean {
	return !isTerminal(status);
}
function depthOf(id: string): number {
	return id === "t0" ? 0 : id.split(".").length;
}
function findNode(state: SmartTodoState, id: string): SmartTodoNode | undefined {
	return state.nodes.find((n) => n.id === id);
}
function childrenOf(state: SmartTodoState, parentId: string): SmartTodoNode[] {
	return state.nodes.filter((n) => n.parentId === parentId);
}
function descendantsOf(state: SmartTodoState, id: string): SmartTodoNode[] {
	const out: SmartTodoNode[] = [];
	const walk = (pid: string) => {
		for (const child of childrenOf(state, pid)) {
			out.push(child);
			walk(child.id);
		}
	};
	walk(id);
	return out;
}
function nextChildId(state: SmartTodoState, parentId: string): string {
	// Closed nodes stay in the snapshot. Their ids can never be recycled.
	const prefix = parentId === "t0" ? "t" : `${parentId}.`;
	let max = 0;
	for (const child of state.nodes) {
		if (child.parentId === parentId) max = Math.max(max, Number(child.id.slice(prefix.length)));
	}
	return `${prefix}${max + 1}`;
}
function nextProposalId(state: SmartTodoState): string {
	state.lastProposalId = (state.lastProposalId ?? 0) + 1;
	return `p${state.lastProposalId}`;
}
function checkString(value: unknown, label: string, maxChars: number, required: true): string;
function checkString(value: unknown, label: string, maxChars: number, required: false): string | undefined;
function checkString(value: unknown, label: string, maxChars: number, required: boolean): string | undefined {
	if (value === undefined) {
		if (required) fail(`${label} is required`);
		return undefined;
	}
	if (!isNonEmptyString(value)) fail(`${label} must be a non-empty string`);
	if (charLen(value) > maxChars) fail(`${label} exceeds ${maxChars} chars`);
	return value;
}
function checkPriority(value: unknown): SmartTodoPriority | undefined {
	if (value === undefined) return undefined;
	if (!PRIORITIES.includes(value as string)) fail("priority must be one of now, next, later");
	return value as SmartTodoPriority;
}
function checkKind(value: unknown, allowGoal: boolean): SmartTodoKind {
	if (value === undefined) return "task";
	if (!KINDS.includes(value as string) || (!allowGoal && value === "goal")) {
		fail("kind must be subgoal or task");
	}
	return value as SmartTodoKind;
}
function rejectUnknown(params: Record<string, unknown>, allowed: readonly string[]): void {
	for (const key of Object.keys(params)) {
		if (!allowed.includes(key)) fail(`unknown field: ${key}`);
	}
}
function emptyState(): SmartTodoState {
	return {
		version: 1,
		goal: { source: "plugin", text: "" },
		goalHistory: [],
		nodes: [],
		focus: null,
		proposals: [],
		rollingSummary: "",
		seq: 0,
		lastReviewSeq: 0,
		revision: 0,
		pendingContext: false,
		spend: { reviews: 0, inputTokens: 0, outputTokens: 0 },
	};
}
function makeRoot(text: string, origin: SmartTodoOrigin, seq: number, status: SmartTodoStatus): SmartTodoNode {
	const root: SmartTodoNode = {
		id: "t0",
		parentId: null,
		title: text,
		kind: "goal",
		status,
		origin,
		createdSeq: seq,
		updatedSeq: seq,
	};
	return root;
}
/** Light redaction for excerpts stored in state; callers should already sanitize. */
function redactExcerpt(text: string): string {
	return text
		.replace(/(api[_-]?key|token|password|secret|passwd)\s*[:=]\s*\S+/gi, "$1=[redacted]")
		.replace(/\bBearer\s+\S+/g, "Bearer [redacted]")
		.replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,})\b/g, "[redacted]")
		.slice(0, MAX_EXCERPT_CHARS);
}
/** Enforce the working ceiling on tree content (excluding reserved-field
 *  growth) and always the absolute serialized cap, in one measurement. */
function ensureFits(state: SmartTodoState): void {
	const { total, working } = measureState(state);
	if (working > MAX_STATE_WORKING_BYTES) fail(`state would exceed ${MAX_STATE_WORKING_BYTES} bytes`);
	if (total > MAX_STATE_BYTES) fail(`state would exceed ${MAX_STATE_BYTES} bytes`);
}
/** Bump seq/revision, mark pending, enforce the working byte budget. */
function commit(next: SmartTodoState): SmartTodoState {
	if (next.proposals.length) {
		next.proposals = next.proposals.filter(p => {
			const target = findNode(next, p.nodeId);
			if (!target || isTerminal(target.status)) return false;
			if (p.op === "focus") return next.focus !== p.nodeId;
			return p.op !== "start" || target.status !== "in_progress";
		});
	}
	next.seq += 1;
	next.revision += 1;
	next.pendingContext = true;
	ensureFits(next);
	return next;
}
/** Deep-equality on the change-bearing slices, ignoring counters/pendingContext. */
function sameContent(a: SmartTodoState, b: SmartTodoState): boolean {
	const pick = (s: SmartTodoState) => JSON.stringify({
		goal: s.goal, goalHistory: s.goalHistory, nodes: s.nodes, focus: s.focus,
		proposals: s.proposals, flag: s.flag ?? null, lastProgress: s.lastProgress ?? null,
		disabled: s.disabled ?? false,
	});
	return pick(a) === pick(b);
}
function applyMeta(node: SmartTodoNode, params: Record<string, unknown>, seq: number): void {
	// Priority updates are first-class: every status op may also re-prioritize.
	if (params.evidence !== undefined) node.evidence = checkString(params.evidence, "evidence", MAX_NOTE_CHARS, true);
	if (params.rationale !== undefined) node.rationale = checkString(params.rationale, "rationale", MAX_NOTE_CHARS, true);
	if (params.priority !== undefined) node.priority = checkPriority(params.priority);
	node.updatedSeq = seq;
}
/** Apply a priority-only change to a node (used when no status change applies). */
function applyPriorityOnly(node: SmartTodoNode, params: Record<string, unknown>, seq: number): boolean {
	const priority = checkPriority(params.priority);
	if (priority !== undefined && priority !== node.priority) {
		node.priority = priority;
		node.updatedSeq = seq;
		return true;
	}
	return false;
}

interface BatchItem {
	title: string;
	ref?: string;
	parentId?: string;
	kind: SmartTodoKind;
	rationale?: string;
	priority?: SmartTodoPriority;
}

/** Validate one batch item (init `items` entry or reviewer `apply` entry). */
function parseBatchItem(raw: unknown, context: string): BatchItem {
	if (!isPlainObject(raw)) fail(`${context} item must be an object`);
	rejectUnknown(raw, ["op", "title", "ref", "parentId", "kind", "rationale", "priority"]);
	if (raw.op !== undefined && raw.op !== "add") fail(`${context} item op must be add`);
	const title = checkString(raw.title, `${context} title`, MAX_TITLE_CHARS, true);
	let ref: string | undefined;
	if (raw.ref !== undefined) {
		if (!isNonEmptyString(raw.ref)) fail(`${context} ref must be a non-empty string`);
		ref = raw.ref;
	}
	let parentId: string | undefined;
	if (raw.parentId !== undefined) {
		if (!isNonEmptyString(raw.parentId)) fail(`${context} parentId must be a non-empty string`);
		parentId = raw.parentId;
	}
	const kind = checkKind(raw.kind, false);
	let rationale: string | undefined;
	if (raw.rationale !== undefined) rationale = checkString(raw.rationale, `${context} rationale`, MAX_NOTE_CHARS, true);
	if (kind === "subgoal" && rationale === undefined) fail(`${context} rationale is required for subgoal`);
	return { title, ref, parentId, kind, rationale, priority: checkPriority(raw.priority) };
}

/** `next` is a private draft. A bad reference discards the whole draft. */
function appendBatch(next: SmartTodoState, items: readonly BatchItem[], origin: SmartTodoOrigin, limits: Limits, seq: number) {
	if (next.nodes.length + items.length > limits.maxNodes) fail(`batch would exceed maxNodes ${limits.maxNodes}`);
	const refs = new Map<string, string>();
	for (const item of items) {
		if (item.ref) {
			if (refs.has(item.ref)) fail(`duplicate ref: ${item.ref}`);
			if (/^t\d+(?:\.\d+)*$/.test(item.ref)) fail("ref collides with reserved task ids");
		}
		const requested = item.parentId ?? "t0";
		const parentId = refs.get(requested) ?? requested;
		const parent = findNode(next, parentId);
		if (!parent) fail(`unknown parentId (must be an existing node or an earlier ref): ${requested}`);
		if (depthOf(parentId) >= limits.maxDepth) fail(`adding under ${parentId} would exceed maxDepth ${limits.maxDepth}`);
		if (isTerminal(parent.status)) fail(`reopen ${parentId} before adding children`);
		const id = nextChildId(next, parentId);
		if (item.ref) refs.set(item.ref, id);
		next.nodes.push({
			id, parentId, title: item.title, kind: item.kind, status: "pending",
			origin, createdSeq: seq, updatedSeq: seq,
			...(item.rationale && { rationale: item.rationale }),
			...(item.priority && { priority: item.priority }),
		});
	}
	return refs;
}

// ---------------------------------------------------------------------------
// isState
// ---------------------------------------------------------------------------

function counter(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isState(data: unknown): data is SmartTodoState {
	if (!isPlainObject(data)) return false;
	if (data.version !== 1) return false;
	if (!isPlainObject(data.goal)) return false;
	const goal = data.goal;
	if (goal.source !== "native" && goal.source !== "plugin") return false;
	if (typeof goal.text !== "string" || goal.text.length === 0) return false;
	if (goal.source === "native" ? !isNonEmptyString(goal.nativeGoalId) : goal.nativeGoalId !== undefined) return false;
	if (goal.requestExcerpt !== undefined && typeof goal.requestExcerpt !== "string") return false;
	if (!Array.isArray(data.goalHistory)) return false;
	for (const entry of data.goalHistory) {
		if (!isPlainObject(entry) || typeof entry.text !== "string" || !counter(entry.seq) || (entry.origin !== "user" && entry.origin !== "agent")) return false;
	}
	if (!Array.isArray(data.nodes) || data.nodes.length > 64 || data.nodes[0]?.id !== "t0") return false;
	const ids = new Set<string>();
	const byId = new Map<string, Record<string, unknown>>();
	for (const raw of data.nodes) {
		if (!isPlainObject(raw)) return false;
		if (!isNonEmptyString(raw.id) || ids.has(raw.id)) return false;
		ids.add(raw.id);
		byId.set(raw.id, raw);
		if (raw.parentId !== null && typeof raw.parentId !== "string") return false;
		if (typeof raw.title !== "string" || raw.title.length === 0) return false;
		if (raw.id !== "t0" && charLen(raw.title) > MAX_TITLE_CHARS) return false;
		if (!KINDS.includes(raw.kind as string) || !STATUSES.includes(raw.status as string) || !ORIGINS.includes(raw.origin as string)) return false;
		if (raw.priority !== undefined && !PRIORITIES.includes(raw.priority as string)) return false;
		if (raw.rationale !== undefined && (typeof raw.rationale !== "string" || charLen(raw.rationale) > MAX_NOTE_CHARS)) return false;
		if (raw.evidence !== undefined && (typeof raw.evidence !== "string" || charLen(raw.evidence) > MAX_NOTE_CHARS)) return false;
		if (!counter(raw.createdSeq) || !counter(raw.updatedSeq)) return false;
		if (raw.completedSeq !== undefined && !counter(raw.completedSeq)) return false;
		if (raw.kind === "subgoal" && (typeof raw.rationale !== "string" || raw.rationale.length === 0)) return false;
	}
	const root = byId.get("t0");
	if (!root || root.parentId !== null || root.kind !== "goal" || root.title !== goal.text) return false;
	for (const raw of data.nodes) {
		if (raw.id === "t0") continue;
		const parent = byId.get(raw.parentId as string);
		if (!parent) return false;
		// Hierarchical ids: top-level nodes are t1, t2, … under t0; deeper
		// nodes append one numeric segment to the parent id (t1.2 under t1).
		if (raw.kind === "goal" || !/^t[1-9]\d?(?:\.[1-9]\d?){0,7}$/.test(raw.id)) return false;
		const segments = raw.id.split(".");
		const expectedParent = segments.length === 1 ? "t0" : segments.slice(0, -1).join(".");
		if (raw.parentId !== expectedParent) return false;
	}
	if (data.focus !== null && (typeof data.focus !== "string" || !ids.has(data.focus))) return false;
	if (!Array.isArray(data.proposals)) return false;
	if (data.lastProposalId !== undefined && !counter(data.lastProposalId)) return false;
	const proposalIds = new Set<string>();
	for (const p of data.proposals) {
		if (!isPlainObject(p) || typeof p.id !== "string" || !/^p[1-9]\d*$/.test(p.id) ||
			!PROPOSAL_OPS.includes(p.op as string) || typeof p.nodeId !== "string" ||
			p.nodeId === "t0" || !ids.has(p.nodeId) || !counter(p.seq)) return false;
		if (p.evidence !== undefined && (typeof p.evidence !== "string" || charLen(p.evidence) > MAX_NOTE_CHARS)) return false;
		if (proposalIds.has(p.id) || Number(p.id.slice(1)) > (data.lastProposalId ?? 0)) return false;
		proposalIds.add(p.id);
	}
	if (typeof data.rollingSummary !== "string") return false;
	if (!counter(data.seq) || !counter(data.lastReviewSeq) || !counter(data.revision)) return false;
	if (typeof data.pendingContext !== "boolean") return false;
	if (!isPlainObject(data.spend) || !counter(data.spend.reviews) || !counter(data.spend.inputTokens) || !counter(data.spend.outputTokens)) return false;
	if (data.flag !== undefined) {
		if (!isPlainObject(data.flag) || (data.flag.kind !== "drift" && data.flag.kind !== "blocker") || typeof data.flag.note !== "string" || data.flag.note.length === 0 || charLen(data.flag.note) > MAX_NOTE_CHARS) return false;
	}
	if (data.disabled !== undefined && typeof data.disabled !== "boolean") return false;
	if (data.lastProgress !== undefined && !PROGRESS.includes(data.lastProgress as string)) return false;
	try {
		if (stateBytes(data as unknown as SmartTodoState) > MAX_STATE_BYTES) return false;
	} catch {
		return false;
	}
	return true;
}

// ---------------------------------------------------------------------------
// syncGoal
// ---------------------------------------------------------------------------

function rootStatusForGoal(status: string): SmartTodoStatus {
	switch (status) {
		case "active":
		case "budget-limited": return "in_progress";
		case "paused": return "pending";
		case "complete": return "completed";
		case "dropped": return "dropped";
		default: return fail(`unknown native goal status: ${status}`);
	}
}

export function syncGoal(
	prev: SmartTodoState | undefined,
	goal: { id: string; objective: string; status: string } | null,
): SmartTodoState | undefined {
	if (goal === null) {
		if (!prev || prev.goal.source !== "native" || isTerminal(prev.nodes[0].status)) return prev;
		// A journal can end with mode=none even if the host exited before the
		// extension's final goal_updated snapshot landed.
		const next = clone(prev);
		next.nodes[0].status = "dropped";
		next.nodes[0].updatedSeq = next.seq + 1;
		return commit(next);
	}
	if (!isPlainObject(goal) || !isNonEmptyString(goal.id) || !isNonEmptyString(goal.objective) || !isNonEmptyString(goal.status)) {
		fail("goal must have non-empty id, objective and status");
	}
	const targetStatus = rootStatusForGoal(goal.status);
	// The authoritative objective lives in native Goal. Reserve space for
	// children and keep the same bounded projection across repeated events.
	const objective = truncateToBytes(goal.objective, 1024);
	// A different native goal id (or a plugin root being replaced by a native
	// goal) must not inherit stale branches: start from a fresh root only.
	if (prev === undefined || prev.goal.source !== "native" || prev.goal.nativeGoalId !== goal.id) {
		const state = emptyState();
		const seq = prev ? prev.seq + 1 : 1;
		state.seq = seq;
		state.revision = prev ? prev.revision + 1 : 1;
		state.goal = { source: "native", nativeGoalId: goal.id, text: objective };
		state.goalHistory = [...(prev?.goalHistory.slice(-2) ?? []), { text: objective, seq, origin: "user" as const }];
		if (prev) {
			state.spend = prev.spend;
			state.lastProposalId = prev.lastProposalId;
		}
		state.nodes = [makeRoot(objective, "user", seq, targetStatus)];
		state.pendingContext = true;
		let measure = measureState(state);
		while (state.goalHistory.length > 1 && measure.working > MAX_STATE_WORKING_BYTES) {
			state.goalHistory.shift();
			measure = measureState(state);
		}
		if (measure.working > MAX_STATE_WORKING_BYTES) fail(`state would exceed ${MAX_STATE_WORKING_BYTES} bytes`);
		if (measure.total > MAX_STATE_BYTES) fail(`state would exceed ${MAX_STATE_BYTES} bytes`);
		return state;
	}
	const root = findNode(prev, "t0");
	if (!root) fail("previous state has no root node");
	const changed =
		prev.goal.text !== objective ||
		root.title !== objective ||
		root.status !== targetStatus ||
		root.kind !== "goal";
	if (!changed) return prev;
	const next = clone(prev);
	const seq = next.seq + 1;
	next.goal = { ...next.goal, text: objective };
	if (prev.goal.text !== objective) {
		next.goalHistory = [...next.goalHistory.slice(-2), { text: objective, seq, origin: "user" }];
	}
	const nextRoot = next.nodes[0];
	nextRoot.title = objective;
	nextRoot.status = targetStatus;
	nextRoot.updatedSeq = seq;
	if (targetStatus === "completed") nextRoot.completedSeq = seq;
	else delete nextRoot.completedSeq;
	return commit(next);
}

// ---------------------------------------------------------------------------
// mutate
// ---------------------------------------------------------------------------

export function mutate(
	prev: SmartTodoState | undefined,
	params: unknown,
	limits: Limits,
	origin: "agent" | "user",
	requestExcerpt?: string,
): SmartTodoState {
	checkLimits(limits);
	if (origin !== "agent" && origin !== "user") fail("origin must be agent or user");
	if (!isPlainObject(params) || !isNonEmptyString(params.op)) fail("params.op must be a non-empty string");
	const op = params.op;
	if (op !== "view" && prev === undefined && op !== "init") fail(`cannot ${op} before init`);
	if (prev === undefined && op === "view") fail("no Smart TODO state to view");

	switch (op) {
		case "view": {
			rejectUnknown(params, ["op"]);
			return prev as SmartTodoState;
		}
		case "init": {
			return mutateInit(prev, params, limits, origin, requestExcerpt);
		}
		case "add": {
			rejectUnknown(params, ["op", "title", "ref", "parentId", "kind", "rationale", "priority"]);
			const item = parseBatchItem(params, "add");
			const next = clone(prev as SmartTodoState);
			appendBatch(next, [item], origin, limits, next.seq + 1);
			return commit(next);
		}
		case "done":
		case "drop":
		case "block":
		case "start":
		case "reopen":
		case "focus":
		case "note": {
			return mutateNodeOp(prev as SmartTodoState, params, op);
		}
		case "confirm": {
			rejectUnknown(params, ["op", "id", "accept"]);
			const proposalId = checkString(params.id, "id", 200, true);
			if (typeof params.accept !== "boolean") fail("accept must be a boolean");
			return mutateConfirm(prev as SmartTodoState, proposalId, params.accept);
		}
		default:
			return fail(`unknown op: ${op}`);
	}
}

function mutateInit(
	prev: SmartTodoState | undefined,
	params: Record<string, unknown>,
	limits: Limits,
	origin: "agent" | "user",
	requestExcerpt?: string,
): SmartTodoState {
	rejectUnknown(params, ["op", "goal", "items"]);
	// requestExcerpt is a trusted function argument only — never a tool param.
	const goalText = params.goal !== undefined ? checkString(params.goal, "goal", MAX_STATE_BYTES, true) : undefined;
	if (requestExcerpt !== undefined && typeof requestExcerpt !== "string") fail("requestExcerpt must be a string");
	const excerpt = requestExcerpt;
	const cleanExcerpt = excerpt && excerpt.trim().length > 0 ? redactExcerpt(excerpt.trim()) : undefined;

	let items: BatchItem[] = [];
	if (params.items !== undefined) {
		if (!Array.isArray(params.items)) fail("items must be an array");
		items = params.items.map((raw) => parseBatchItem(raw, "init"));
	}

	if (prev === undefined) {
		if (goalText === undefined) fail("init requires a goal when no state exists");
		const state = emptyState();
		const seq = 1;
		state.seq = seq;
		state.revision = 1;
		state.goal = { source: "plugin", text: goalText, ...(cleanExcerpt ? { requestExcerpt: cleanExcerpt } : {}) };
		state.goalHistory = [{ text: goalText, seq, origin }];
		state.nodes = [makeRoot(goalText, origin, seq, "in_progress")];
		if (items.length > 0) appendBatch(state, items, origin, limits, seq);
		state.pendingContext = true;
		ensureFits(state);
		return state;
	}

	const root = findNode(prev, "t0");
	if (!root) fail("previous state has no root node");
	// A terminated native goal may be replaced by a fresh plugin map.
	if (goalText !== undefined && prev.goal.source === "native" && isTerminal(root.status)) {
		const state = emptyState();
		const seq = prev.seq + 1;
		state.seq = seq;
		state.revision = prev.revision + 1;
		state.goal = { source: "plugin", text: goalText, ...(cleanExcerpt ? { requestExcerpt: cleanExcerpt } : {}) };
		state.goalHistory = [...prev.goalHistory, { text: goalText, seq, origin }].slice(-20);
		state.spend = prev.spend;
		state.lastProposalId = prev.lastProposalId;
		state.nodes = [makeRoot(goalText, origin, seq, "in_progress")];
		if (items.length > 0) appendBatch(state, items, origin, limits, seq);
		state.pendingContext = true;
		ensureFits(state);
		return state;
	}
	if (goalText !== undefined && prev.goal.source === "native" && goalText !== prev.goal.text) {
		fail("cannot overwrite a native goal with init; change it with the native goal control");
	}
	if (goalText === undefined && items.length === 0 && cleanExcerpt === undefined) return prev;
	const next = clone(prev);
	const seq = next.seq + 1;
	if (goalText !== undefined && goalText !== prev.goal.text) {
		next.goal = { ...next.goal, text: goalText };
		next.goalHistory = [...next.goalHistory, { text: goalText, seq, origin }].slice(-20);
		const nextRoot = findNode(next, "t0") as SmartTodoNode;
		nextRoot.title = goalText;
		nextRoot.updatedSeq = seq;
	}
	if (cleanExcerpt !== undefined && cleanExcerpt !== prev.goal.requestExcerpt) {
		next.goal = { ...next.goal, requestExcerpt: cleanExcerpt };
	}
	if (items.length > 0) appendBatch(next, items, origin, limits, seq);
	if (sameContent(prev, next)) return prev;
	return commit(next);
}

function requireNode(state: SmartTodoState, id: unknown): SmartTodoNode {
	const nodeId = checkString(id, "id", 200, true);
	const node = findNode(state, nodeId);
	if (!node) fail(`unknown node id: ${nodeId}`);
	return node;
}

function autoCloseParents(next: SmartTodoState, startParentId: string | null, seq: number): void {
	// Closing the last open child closes a non-root parent.
	let parentId = startParentId;
	while (parentId !== null && parentId !== "t0") {
		const parent = findNode(next, parentId);
		if (!parent || !isOpen(parent.status)) break;
		const siblings = childrenOf(next, parentId);
		if (siblings.length === 0 || !siblings.every((c) => isTerminal(c.status))) break;
		parent.status = "completed";
		parent.completedSeq = seq;
		parent.updatedSeq = seq;
		if (next.focus === parentId) next.focus = null;
		parentId = parent.parentId;
	}
}

function mutateNodeOp(prev: SmartTodoState, params: Record<string, unknown>, op: string): SmartTodoState {
	rejectUnknown(params, op === "note" ? ["op", "id", "text", "priority"] : ["op", "id", "evidence", "rationale", "priority"]);
	const node = requireNode(prev, params.id);
	if (node.id === "t0" && op !== "note" && op !== "focus" && prev.goal.source === "native") {
		fail("the native root is read-only: use `goal` complete or the goal control");
	}
	if (node.id !== "t0" && isTerminal(prev.nodes[0].status)) fail("the goal is closed");
	const seq = prev.seq + 1;

	switch (op) {
		case "focus": {
			if (isTerminal(node.status)) fail(`cannot focus ${node.id}: node is ${node.status}`);
			if (prev.focus === node.id && params.priority === undefined) return prev;
			const next = clone(prev);
			next.focus = node.id;
			const nextNode = findNode(next, node.id) as SmartTodoNode;
			applyPriorityOnly(nextNode, params, seq);
			if (sameContent(prev, next)) return prev;
			return commit(next);
		}
		case "done": {
			if (node.status === "completed") {
				// Allow a priority-only update on an already-completed node.
				if (params.priority === undefined && params.evidence === undefined && params.rationale === undefined) return prev;
				const next = clone(prev);
				applyMeta(findNode(next, node.id) as SmartTodoNode, params, seq);
				return commit(next);
			}
			if (node.status === "dropped") fail(`cannot complete ${node.id}: node is dropped`);
			const openDescendants = descendantsOf(prev, node.id).filter((d) => isOpen(d.status));
			if (openDescendants.length > 0) {
				fail(`cannot complete ${node.id}: open descendants ${openDescendants.map((d) => d.id).join(", ")}`);
			}
			const next = clone(prev);
			const nextNode = findNode(next, node.id) as SmartTodoNode;
			applyMeta(nextNode, params, seq);
			nextNode.status = "completed";
			nextNode.completedSeq = seq;
			nextNode.updatedSeq = seq;
			if (next.focus === node.id) next.focus = null;
			autoCloseParents(next, node.parentId, seq);
			return commit(next);
		}
		case "drop": {
			if (node.status === "dropped") {
				if (params.priority === undefined && params.evidence === undefined) return prev;
				const next = clone(prev);
				applyMeta(findNode(next, node.id) as SmartTodoNode, params, seq);
				return commit(next);
			}
			if (node.status === "completed") fail(`cannot drop ${node.id}: node is completed`);
			const rationale = checkString(params.rationale, "rationale", MAX_NOTE_CHARS, true);
			const next = clone(prev);
			const dropTargets = [findNode(next, node.id) as SmartTodoNode, ...descendantsOf(next, node.id).filter((d) => isOpen(d.status))];
			for (const target of dropTargets) {
				target.status = "dropped";
				delete target.completedSeq;
				target.updatedSeq = seq;
				if (target.id === node.id) target.rationale = rationale;
				if (next.focus === target.id) next.focus = null;
			}
			if (params.evidence !== undefined) (findNode(next, node.id) as SmartTodoNode).evidence = checkString(params.evidence, "evidence", MAX_NOTE_CHARS, true);
			applyPriorityOnly(findNode(next, node.id) as SmartTodoNode, params, seq);
			autoCloseParents(next, node.parentId, seq);
			return commit(next);
		}
		case "block": {
			// `start` refuses the root, so a blocked root could never resume.
			if (node.id === "t0") fail("cannot block the root: it follows the native/plugin goal");
			if (isTerminal(node.status)) fail(`cannot block ${node.id}: node is ${node.status}`);
			if (node.status === "blocked" && params.evidence === undefined && params.rationale === undefined && params.priority === undefined) return prev;
			const next = clone(prev);
			const nextNode = findNode(next, node.id) as SmartTodoNode;
			applyMeta(nextNode, params, seq);
			nextNode.status = "blocked";
			nextNode.updatedSeq = seq;
			return commit(next);
		}
		case "start": {
			if (node.id === "t0") fail("cannot start the root: it follows the native/plugin goal");
			if (isTerminal(node.status)) fail(`cannot start ${node.id}: node is ${node.status}`);
			if (node.status === "in_progress" && params.evidence === undefined && params.rationale === undefined && params.priority === undefined) return prev;
			const next = clone(prev);
			const nextNode = findNode(next, node.id) as SmartTodoNode;
			applyMeta(nextNode, params, seq);
			nextNode.status = "in_progress";
			nextNode.updatedSeq = seq;
			return commit(next);
		}
		case "reopen": {
			if (!isTerminal(node.status)) return prev; // reopening an open node is a no-op
			const next = clone(prev);
			const reopened = [findNode(next, node.id) as SmartTodoNode];
			let parentId = node.parentId;
			while (parentId !== null && parentId !== "t0") {
				const parent = findNode(next, parentId);
				if (!parent) break;
				if (isTerminal(parent.status)) reopened.push(parent);
				parentId = parent.parentId;
			}
			for (const target of reopened) {
				target.status = target.parentId ? "pending" : "in_progress";
				delete target.completedSeq;
				target.updatedSeq = seq;
			}
			applyMeta(reopened[0], params, seq);
			return commit(next);
		}
		case "note": {
			const text = checkString(params.text, "text", MAX_NOTE_CHARS, true);
			if (node.evidence === text && params.priority === undefined) return prev;
			const next = clone(prev);
			const nextNode = findNode(next, node.id) as SmartTodoNode;
			nextNode.evidence = text;
			nextNode.updatedSeq = seq;
			applyPriorityOnly(nextNode, params, seq);
			return commit(next);
		}
		default:
			return fail(`unknown op: ${op}`);
	}
}

function mutateConfirm(prev: SmartTodoState, proposalId: string, accept: boolean): SmartTodoState {
	const proposal = prev.proposals.find((p) => p.id === proposalId);
	if (!proposal) fail(`unknown proposal id: ${proposalId}`);
	const draft = { ...prev, proposals: prev.proposals.filter(p => p.id !== proposalId) };
	if (!accept) return commit(draft);
	const args: Record<string, unknown> = { op: proposal.op, id: proposal.nodeId };
	if (proposal.evidence) args[proposal.op === "drop" ? "rationale" : "evidence"] = proposal.evidence;
	const next = mutateNodeOp(draft, args, proposal.op);
	return next === draft ? commit(draft) : next;
}

// ---------------------------------------------------------------------------
// applyReview
// ---------------------------------------------------------------------------

export function applyReview(prev: SmartTodoState, output: unknown, limits: Limits): SmartTodoState {
	if (prev === undefined) fail("cannot apply a review without state");
	checkLimits(limits);
	if (!isPlainObject(output)) fail("review output must be an object");
	rejectUnknown(output, ["progress", "focus", "apply", "propose", "flag"]);

	if (typeof output.progress !== "string" || !PROGRESS.includes(output.progress)) fail("invalid progress");
	if (output.focus !== null && !isNonEmptyString(output.focus)) fail("focus must be a node id or null");
	if (!Array.isArray(output.apply) || !Array.isArray(output.propose) || !isPlainObject(output.flag)) fail("incomplete review");
	if (typeof output.flag.note !== "string" || charLen(output.flag.note) > MAX_NOTE_CHARS) fail("invalid flag note");
	const next = clone(prev);
	const seq = next.seq + 1;
	let changed = false;
	const progress = output.progress as SmartTodoProgress;
	let refToId = new Map<string, string>();

	if (progress !== prev.lastProgress) {
		next.lastProgress = progress;
		changed = true;
	}

	{
		rejectUnknown(output.flag, ["kind", "note"]);
		const kind = output.flag.kind;
		if (kind === "none") {
			if (next.flag !== undefined) {
				delete next.flag;
				changed = true;
			}
		} else if (kind === "drift" || kind === "blocker") {
			const note = checkString(output.flag.note, "flag note", MAX_NOTE_CHARS, true);
			if (next.flag?.kind !== kind || next.flag?.note !== note) {
				next.flag = { kind, note };
				changed = true;
			}
		} else {
			fail("flag.kind must be none, drift or blocker");
		}
	}

	{
		if (output.apply.length > 10) fail("apply contains too many entries (max 10)");
		const additions = output.apply.filter((e) => isPlainObject(e) && e.op === "add").length;
		if (additions > 3) fail("at most 3 additions per review");
		if (output.apply.length > 0) {
			const adds: BatchItem[] = [];
			const notes: { id: string; text: string }[] = [];
			const noteTargets = new Set<string>();
			for (const entry of output.apply) {
				if (!isPlainObject(entry) || !isNonEmptyString(entry.op)) fail("apply entries need an op");
				if (entry.op === "add") {
					rejectUnknown(entry, ["op", "ref", "parentId", "title", "kind", "rationale", "priority"]);
					adds.push(parseBatchItem(entry, "apply add"));
				} else if (entry.op === "note") {
					rejectUnknown(entry, ["op", "id", "text"]);
					const id = checkString(entry.id, "note id", 200, true);
					const text = checkString(entry.text, "note text", MAX_NOTE_CHARS, true);
					if (noteTargets.has(id)) fail(`duplicate note for ${id}`);
					notes.push({ id, text });
					noteTargets.add(id);
				} else {
					fail(`reviewer apply may only add or note, not ${entry.op}`);
				}
			}
			if (adds.length > 0) refToId = appendBatch(next, adds, "reviewer", limits, seq);
			let notesChanged = false;
			for (const note of notes) {
				const targetId = refToId.get(note.id) ?? note.id;
				const target = findNode(next, targetId);
				if (!target) fail(`note references unknown node: ${note.id}`);
				// Never overwrite evidence a human/agent already recorded.
				if (target.evidence) continue;
				target.evidence = note.text;
				target.updatedSeq = seq;
				notesChanged = true;
			}
			if (adds.length > 0 || notesChanged) changed = true;
		}
	}

	if (output.focus !== null && !findNode(next, refToId.get(output.focus) ?? output.focus)) fail("unknown focus");
	{
		if (output.propose.length > 10) fail("propose contains too many entries (max 10)");
		const planned: { op: SmartTodoProposal["op"]; nodeId: string; evidence?: string }[] = [];
		const seen = new Set<string>(next.proposals.map((p) => `${p.op}:${p.nodeId}`));
		for (const entry of output.propose) {
			if (!isPlainObject(entry) || !isNonEmptyString(entry.op)) fail("propose entries need an op");
			if (!PROPOSAL_OPS.includes(entry.op)) fail(`reviewer may only propose done, drop, start or focus, not ${entry.op}`);
			rejectUnknown(entry, ["op", "id", "evidence"]);
			const rawId = checkString(entry.id, "proposal id", 200, true);
			if (entry.op === "drop" && !isNonEmptyString(entry.evidence)) fail("drop proposal requires evidence");
			if (rawId === "t0") fail("reviewer cannot change the root");
			const nodeId = refToId.get(rawId) ?? rawId;
			const target = findNode(next, nodeId);
			if (!target) fail(`proposal references unknown node: ${rawId}`);
			const op = entry.op as SmartTodoProposal["op"];
			// Stale proposals (already satisfied, or already filed) dedup away.
			const satisfied =
				(op === "done" && target.status === "completed") ||
				(op === "start" && target.status === "in_progress") ||
				(op === "focus" && next.focus === nodeId) ||
				(op === "drop" && target.status === "dropped");
			if (satisfied || seen.has(`${op}:${nodeId}`)) continue;
			if (isTerminal(target.status)) fail(`cannot propose ${op} on ${nodeId}: node is ${target.status}`);
			seen.add(`${op}:${nodeId}`);
			planned.push({
				op,
				nodeId,
				...(entry.evidence !== undefined ? { evidence: checkString(entry.evidence, "proposal evidence", MAX_NOTE_CHARS, true) } : {}),
			});
		}
		if (planned.length > 0) {
			for (const item of planned) {
				next.proposals.push({ id: nextProposalId(next), op: item.op, nodeId: item.nodeId, ...(item.evidence !== undefined ? { evidence: item.evidence } : {}), seq });
			}
			changed = true;
		}
	}

	if (!changed) return prev;
	return commit(next);
}

// ---------------------------------------------------------------------------
// recap
// ---------------------------------------------------------------------------

/** Escape user/reviewer text for model-facing rendering: Cc/Cf chars become
 *  spaces, markup-significant characters are entity-escaped, and quotes and
 *  backslashes are escaped so the value can be safely delimited. */
export function escapeData(value: string): string {
	return value
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.trim()
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"');
}
/** Render a model-visible value as delimited data: `"escaped"`. */
function quoted(value: string): string {
	return `"${escapeData(value)}"`;
}

const MARKERS: Record<SmartTodoStatus, string> = {
	pending: "○",
	in_progress: "▶",
	blocked: "⏸",
	completed: "✓",
	dropped: "✗",
};

function countSuffix(state: SmartTodoState, node: SmartTodoNode): string {
	const descendants = descendantsOf(state, node.id);
	if (descendants.length === 0) return "";
	const done = descendants.filter((d) => d.status === "completed" || d.status === "dropped").length;
	return ` ${done}/${descendants.length} done`;
}

function renderTreeLines(state: SmartTodoState, includeRationale: boolean): string[] {
	const focusPath = new Set<string>();
	if (state.focus) {
		let cursor: SmartTodoNode | undefined = findNode(state, state.focus);
		while (cursor) {
			focusPath.add(cursor.id);
			cursor = cursor.parentId ? findNode(state, cursor.parentId) : undefined;
		}
	}
	const lines: string[] = [];
	const walk = (node: SmartTodoNode, depth: number, expanded: boolean) => {
		let line = `${"  ".repeat(depth)}${MARKERS[node.status]} ${node.id} ${quoted(node.title)}${countSuffix(state, node)}`;
		if (includeRationale && expanded && node.kind === "subgoal" && node.rationale) {
			line += `  (subgoal: ${quoted(node.rationale)})`;
		}
		lines.push(line);
		const kids = childrenOf(state, node.id);
		if (kids.length === 0) return;
		const expandKids = expanded || depth === 0 && !state.focus;
		if (!expandKids) return; // collapsed branch: the count suffix carries the summary
		for (const kid of kids) walk(kid, depth + 1, !state.focus || focusPath.has(kid.id) ||
			state.focus === "t0" || kid.id.startsWith(`${state.focus}.`));
	};
	const root = findNode(state, "t0");
	if (root) walk(root, 0, true);
	return lines;
}

function nextActionable(state: SmartTodoState): SmartTodoNode[] {
	// The root is never a Next action; only real child nodes are actionable.
	const open = state.nodes.filter((n) => n.id !== "t0" && isOpen(n.status));
	const leaves = open.filter((n) => !childrenOf(state, n.id).some((c) => isOpen(c.status)));
	const rank: Record<string, number> = { now: 0, next: 1, later: 2 };
	const inFocus = (n: SmartTodoNode): number => {
		if (!state.focus || n.id === state.focus) return state.focus !== null && n.id === state.focus ? 1 : 0;
		let cursor: SmartTodoNode | undefined = n;
		while (cursor?.parentId) {
			if (cursor.parentId === state.focus) return 1;
			cursor = findNode(state, cursor.parentId);
		}
		return 0;
	};
	return [...leaves]
		.sort((a, b) => inFocus(b) - inFocus(a) || (rank[a.priority ?? "next"] - rank[b.priority ?? "next"]) || a.createdSeq - b.createdSeq)
		.slice(0, 3);
}

function diffLines(current: SmartTodoState, previous: SmartTodoState): string[] {
	const prevById = new Map(previous.nodes.map((n) => [n.id, n]));
	const added = current.nodes.filter((n) => !prevById.has(n.id));
	const completed = current.nodes.filter((n) => n.status === "completed" && prevById.get(n.id)?.status !== "completed");
	const dropped = current.nodes.filter((n) => n.status === "dropped" && prevById.get(n.id)?.status !== "dropped");
	const started = current.nodes.filter((n) => n.status === "in_progress" && prevById.get(n.id)?.status !== "in_progress");
	const prevProposalIds = new Set(previous.proposals.map((p) => p.id));
	const newProposals = current.proposals.filter((p) => !prevProposalIds.has(p.id));
	if (added.length === 0 && completed.length === 0 && dropped.length === 0 && started.length === 0 && newProposals.length === 0) return [];
	const parts: string[] = [];
	const fmt = (nodes: SmartTodoNode[]) => nodes.slice(0, 4).map((n) => `${n.id} ${quoted(n.title)}`).join(", ") + (nodes.length > 4 ? ` (+${nodes.length - 4} more)` : "");
	const fmtCompleted = (nodes: SmartTodoNode[]) =>
		nodes.slice(0, 4).map((n) => `${n.id} ${quoted(n.title)}${n.evidence ? ` (evidence: ${quoted(n.evidence)})` : ""}`).join(", ") +
		(nodes.length > 4 ? ` (+${nodes.length - 4} more)` : "");
	if (added.length > 0) parts.push(`added ${fmt(added)}`);
	if (completed.length > 0) parts.push(`completed ${fmtCompleted(completed)}`);
	if (dropped.length > 0) parts.push(`dropped ${fmt(dropped)}`);
	if (started.length > 0) parts.push(`started ${fmt(started)}`);
	if (newProposals.length > 0) parts.push(`proposed ${newProposals.map((p) => `${p.id} ${p.op} ${p.nodeId}`).join(", ")}`);
	return [`Changes: ${parts.join("; ")}`];
}

function truncateToBytes(text: string, maxBytes: number): string {
	if (byteLen(text) <= maxBytes) return text;
	const bytes = encoder.encode(text);
	let end = maxBytes;
	while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
	return new TextDecoder().decode(bytes.slice(0, end));
}

export function recap(state: SmartTodoState, previous?: SmartTodoState): string {
	const header = `[Smart TODO rev ${state.revision}]`;
	const lines: string[] = [header, `Goal: ${quoted(state.goal.text)}`];
	if (previous && previous !== state) lines.push(...diffLines(state, previous));
	if (state.lastProgress) lines.push(`Progress: ${state.lastProgress}`);
	if (state.flag) lines.push(`Flag (${state.flag.kind}, unverified reviewer note): ${quoted(state.flag.note)}`);

	let tree = renderTreeLines(state, true);
	if (byteLen([...lines, ...tree].join("\n")) > MAX_RECAP_BYTES) tree = renderTreeLines(state, false);
	lines.push(...tree);

	const focusNode = state.focus ? findNode(state, state.focus) : undefined;
	lines.push(focusNode ? `Focus: ${focusNode.id} ${quoted(focusNode.title)}` : "Focus: none");
	const next = nextActionable(state);
	lines.push(next.length > 0 ? `Next: ${next.map((n) => `${n.id} ${quoted(n.title)}`).join("; ")}` :
		state.nodes.length === 1 ? "Next: use init with items (omit goal) to map the requested outcomes." :
		"Next: all nodes closed — check evidence before completing the goal.");
	lines.push(
		state.proposals.length > 0
			? `Open proposals: ${state.proposals.slice(0, 3).map((p) => `${p.id} ${p.op} ${p.nodeId}${p.evidence ? ` (evidence: ${quoted(p.evidence)})` : ""}`).join("; ")}${state.proposals.length > 3 ? ` (+${state.proposals.length - 3} more)` : ""}`
			: "Open proposals: none",
	);
	const text = lines.join("\n");
	if (byteLen(text) <= MAX_RECAP_BYTES) return text;

	// Keep delimiters intact even for markup-heavy multilingual objectives.
	// Reserve space for the focus, evidence and proposals before adding rows.
	const brief = (value: string, bytes: number) =>
		`"${truncateToBytes(escapeData(value), bytes).replace(/\\+$/, "")}"`;
	const compact = [
		header, `Goal: ${brief(state.goal.text, 240)}`,
		focusNode ? `Focus: ${focusNode.id} ${brief(focusNode.title, 120)}` : "Focus: none",
		next.length ? `Next: ${next.map(n => `${n.id} ${brief(n.title, 64)}`).join("; ")}` : lines.at(-2)!,
		`Open proposals: ${state.proposals.slice(0, 3).map(p => `${p.id} ${p.op} ${p.nodeId}`).join("; ") || "none"}`,
	];
	if (state.flag) compact.push(`Flag (${state.flag.kind}, unverified reviewer note): ${brief(state.flag.note, 100)}`);
	const changed = previous && state.nodes.filter(n => n.updatedSeq > previous.seq);
	if (changed?.length) {
		const item = changed.find(n => n.evidence && n.status === "completed") ?? changed.at(-1)!;
		compact.push(`Changes: ${item.status} ${item.id} ${brief(item.title, 80)}${item.evidence ? ` (evidence: ${brief(item.evidence, 128)})` : ""}`);
	}
	let remaining = MAX_RECAP_BYTES - byteLen(compact.join("\n"));
	for (const row of tree.slice(1)) {
		const size = byteLen(row) + 1;
		if (size > remaining) continue;
		remaining -= size;
		compact.push(row);
	}
	return compact.join("\n");
}

// ---------------------------------------------------------------------------
// parameters (JSON Schema for the smart_todo tool)
// ---------------------------------------------------------------------------

export const parameters = {
	type: "object",
	properties: {
		op: { type: "string", enum: ["view", "init", "add", "start", "done", "block", "drop", "reopen", "focus", "note", "confirm"] },
		goal: { type: "string", minLength: 1 },
		items: {
			type: "array",
			items: {
				type: "object",
				properties: {
					title: { type: "string" },
					ref: { type: "string" },
					parentId: { type: "string" },
					kind: { type: "string", enum: ["subgoal", "task"] },
					rationale: { type: "string" },
					priority: { type: "string", enum: ["now", "next", "later"] },
				},
				required: ["title"],
				additionalProperties: false,
			},
		},
		title: { type: "string", minLength: 1 },
		ref: { type: "string", minLength: 1 },
		parentId: { type: "string", minLength: 1 },
		kind: { type: "string", enum: ["subgoal", "task"] },
		rationale: { type: "string", minLength: 1 },
		evidence: { type: "string", minLength: 1 },
		text: { type: "string", minLength: 1 },
		priority: { type: "string", enum: ["now", "next", "later"] },
		id: { type: "string", minLength: 1 },
		accept: { type: "boolean" },
	},
	required: ["op"],
	additionalProperties: false,
} as const;
