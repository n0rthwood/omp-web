// Smart TODO v2 input lifecycle / control module (design §7, A.4, A.5;
// priority §5.3). Pure: no I/O, no SDK imports, no Date.now / random.
// Every time or ordering input is a parameter (`seq`, `arrivedAt`, `now`).
//
// Model (A.5): an input is created `queued` with a stable eventId, then
// `applyInputEvent` marks it `applied` (host consumed it) and the control
// is re-derived. Control-affecting inputs impose a barrier as soon as they
// are queued, so a queued pause already blocks later normal inputs; the
// watermark only advances over `applied` events. `withdrawInputEvent`
// marks one event `withdrawn` and re-derives control from the remaining
// applied+queued sequence — never by restoring a snapshot, and never by
// touching budget/cycle counters, which are carried through verbatim.
// A QUEUED resume is the one exception to queue-time effect (BLOCKER 11):
// it lifts nothing until the host actually applies it, so withdrawing an
// unrelated queued input can never resume early.

import {
	classifyInputControl,
	type InputControlKind,
	type SmartTodoControl,
	type SmartTodoInputEvent,
} from "./protocol";

// ---------------------------------------------------------------------------
// Input events
// ---------------------------------------------------------------------------

export type InputEventSource = "sdk" | "steer" | "queue" | "ask" | "panel" | "slash" | "ui" | "owner";

export interface InputEvent extends SmartTodoInputEvent {
	source: InputEventSource;
}

export interface CreateInputEventArgs {
	eventId?: string;
	seq: number;
	text: string;
	messageId?: string;
	arrivedAt: string;
	source?: InputEventSource;
}

/** Deterministic id from ordering fields only (no clock, no randomness). */
function generatedEventId(seq: number, messageId: string | undefined, arrivedAt: string): string {
	const slug = (value: string) => value.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x";
	return `input-${seq}-${slug(messageId ?? "no-message")}-${slug(arrivedAt || "no-time")}`;
}

/**
 * Build a queued input event. When `eventId` is supplied and already
 * present in `existing`, the existing event is returned unchanged
 * (idempotent re-delivery: no new event, no append by callers that use
 * the return value as the dedupe signal). Without an id, a deterministic
 * id derived from seq/messageId/arrivedAt is used, with the same dedupe.
 */
export function createInputEvent(args: CreateInputEventArgs, existing?: readonly InputEvent[]): InputEvent {
	if (typeof args.seq !== "number" || !Number.isInteger(args.seq)) throw new TypeError("createInputEvent: seq must be an integer");
	if (typeof args.text !== "string") throw new TypeError("createInputEvent: text must be a string");
	const eventId = args.eventId ?? generatedEventId(args.seq, args.messageId, args.arrivedAt ?? "");
	if (existing) {
		const found = existing.find((event) => event.eventId === eventId);
		if (found) return found;
	}
	const event: InputEvent = {
		eventId,
		seq: args.seq,
		text: args.text,
		state: "queued",
		messageId: args.messageId,
		arrivedAt: args.arrivedAt ?? "",
		source: args.source ?? "owner",
	};
	return event;
}

// ---------------------------------------------------------------------------
// Ledger state
// ---------------------------------------------------------------------------

export interface InputLedgerState {
	events: InputEvent[];
	control: SmartTodoControl;
	/** Control before any input in `events`; replay starts here. */
	baseControl?: SmartTodoControl;
	/** Max seq over `applied` events only (queued never advances it). */
	inputWatermark: number;
	activeGoalId?: string;
	committedGoalId?: string;
	goalId?: string;
	/** Opaque persisted counters: carried through, never reset here. */
	budget?: Record<string, number>;
	cycle?: unknown;
	summaryFailed?: boolean;
	planMode?: boolean;
	enabled?: boolean;
}

export function defaultActiveControl(inputId = "", seq = 0, reason = "initial active control"): SmartTodoControl {
	return {
		mode: "active",
		setBy: "system",
		inputId,
		seq,
		reason,
		allowedActions: ["continue", "dispatch", "judge", "answer_owner"],
		forbiddenActions: [],
	};
}

export function createInputState(
	control: SmartTodoControl = defaultActiveControl(),
	extra: Omit<Partial<InputLedgerState>, "events" | "control" | "inputWatermark"> = {},
): InputLedgerState {
	return { events: [], control, baseControl: control, inputWatermark: 0, ...extra };
}

export interface IngestInputResult {
	state: InputLedgerState;
	event: InputEvent;
	added: boolean;
}

/** Append an input as queued; duplicate eventIds return the existing
 *  event and the unchanged state. */
export function ingestInputEvent(state: InputLedgerState, args: CreateInputEventArgs): IngestInputResult {
	const event = createInputEvent(args, state.events);
	if (state.events.some((existing) => existing.eventId === event.eventId)) {
		return { state, event, added: false };
	}
	return { state: { ...state, events: [...state.events, event] }, event, added: true };
}

export const addInputEvent = ingestInputEvent;

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export type InputClassificationKind =
	| "off" | "pause" | "resume" | "scope_uncertain" | "goal" | "normal" | "abort" | "none";

export interface ClassifyInputContext {
	mode?: SmartTodoControl["mode"] | string;
	controlMode?: SmartTodoControl["mode"] | string;
	currentMode?: SmartTodoControl["mode"] | string;
	control?: SmartTodoControl;
	summaryFailed?: boolean;
	summaryState?: string;
	planMode?: boolean;
	plan_mode?: boolean;
	activeGoalId?: string;
	committedGoalId?: string;
	goalId?: string;
	hasActiveGoal?: boolean;
	enabled?: boolean;
	disabled?: boolean;
	userDisabled?: boolean;
	off?: boolean;
	noStart?: boolean;
}

export interface InputClassification {
	kind: InputClassificationKind;
	confidence: number;
	reason: string;
	matched?: string;
	/** Barriers that block applying/executing this input *before* it applies. */
	barriers: string[];
	/** Barrier this input itself imposes once applied, if any. */
	imposesBarrier?: string;
	protocolKind: InputControlKind;
	requiresOnboardingConfirmation?: boolean;
	goalChangeRequest?: boolean;
}

const ABORT_RE = /\babort(?:ed)?\b|取消(?:执行|任务|全部)|放弃(?:当前|这个|全部)/i;

function contextMode(context: ClassifyInputContext | undefined): string | undefined {
	return context?.mode ?? context?.controlMode ?? context?.currentMode ?? context?.control?.mode;
}

function contextHasActiveGoal(context: ClassifyInputContext | undefined): boolean {
	if (context?.hasActiveGoal !== undefined) return context.hasActiveGoal;
	return !!(context?.activeGoalId ?? context?.committedGoalId ?? context?.goalId);
}

function contextOff(context: ClassifyInputContext | undefined): boolean {
	return !!context && (context.enabled === false || !!context.disabled || !!context.userDisabled || !!context.off || !!context.noStart);
}

function contextSummaryFailed(context: ClassifyInputContext | undefined): boolean {
	return !!context && (!!context.summaryFailed || context.summaryState === "failed");
}

function contextPlanMode(context: ClassifyInputContext | undefined): boolean {
	return !!context && (!!context.planMode || !!context.plan_mode);
}

/** Barriers a normal input faces, in §5.3 priority order. */
function normalBarriers(context: ClassifyInputContext | undefined): string[] {
	const barriers: string[] = [];
	const mode = contextMode(context);
	if (mode === "paused_by_owner") barriers.push("paused_by_owner");
	if (mode === "scope_uncertain") barriers.push("scope_uncertain");
	if (contextPlanMode(context)) barriers.push("plan_mode");
	if (contextSummaryFailed(context)) barriers.push("summaryFailed");
	if (mode === "completed") barriers.push("completed");
	return barriers;
}

/**
 * Classify owner text, delegating the keyword decision to
 * protocol.classifyInputControl and layering context on top. Conservative:
 * ambiguous scope stays `scope_uncertain` (never an auto-widened fix),
 * resume is only an explicit resume, and a goal while a goal is active is
 * a goal-change request that must pass onboarding confirmation.
 */
export function classifyInput(text: string, context?: ClassifyInputContext): InputClassification {
	const trimmed = (text ?? "").trim();
	if (contextOff(context)) {
		return { kind: "off", confidence: 1, reason: "smart-todo is off / --no-start", matched: trimmed, barriers: ["off"], protocolKind: "none" };
	}
	if (trimmed === "") {
		return { kind: "none", confidence: 1, reason: "empty input", barriers: [], protocolKind: "none" };
	}
	if (ABORT_RE.test(trimmed)) {
		return { kind: "abort", confidence: 0.95, reason: "explicit abort / user stop", matched: trimmed, barriers: [], imposesBarrier: "paused_by_owner", protocolKind: "pause" };
	}
	const base = classifyInputControl(trimmed);
	switch (base.kind) {
		case "pause":
			return { kind: "pause", confidence: 0.95, reason: base.reason ?? "explicit stop/pause", matched: base.matched, barriers: [], imposesBarrier: "paused_by_owner", protocolKind: "pause" };
		case "resume":
			return { kind: "resume", confidence: 0.95, reason: base.reason ?? "explicit resume", matched: base.matched, barriers: [], protocolKind: "resume" };
		case "scope_uncertain":
			return {
				kind: "scope_uncertain", confidence: 0.6,
				reason: base.reason ?? "ambiguous scope; confirm before widening",
				matched: base.matched, barriers: [], imposesBarrier: "scope_uncertain", protocolKind: "scope_uncertain",
			};
		case "goal": {
			const change = contextHasActiveGoal(context);
			return {
				kind: "goal", confidence: 0.9, reason: base.reason ?? "explicit goal start",
				matched: base.matched, barriers: ["onboarding_confirmation"],
				requiresOnboardingConfirmation: true, goalChangeRequest: change, protocolKind: "goal",
			};
		}
		default: {
			const mode = contextMode(context);
			return {
				kind: "normal", confidence: 0.5,
				reason: mode === "paused_by_owner" || mode === "scope_uncertain" || mode === "completed"
					? "ordinary input; control barrier blocks application as work"
					: "ordinary owner input; no control keyword",
				matched: base.matched, barriers: normalBarriers(context), protocolKind: "none",
			};
		}
	}
}

// ---------------------------------------------------------------------------
// Control state machine
// ---------------------------------------------------------------------------

export type ControlEventType =
	| "pause" | "abort" | "resume" | "scope_uncertain" | "scope_clarified" | "complete" | "completed"
	| "reopen" | "activate" | "start" | "goal" | "goal_change" | "normal" | "none" | "off"
	| "plan_mode_enter" | "plan_mode_exit" | "summary_failed" | "summary_recovered";

export interface ControlEvent {
	type?: ControlEventType | string;
	kind?: InputClassificationKind | string;
	inputId?: string;
	seq?: number;
	reason?: string;
	setBy?: "owner" | "system";
	allowedActions?: string[];
	forbiddenActions?: string[];
	/** scope_clarified: owner stated the scope explicitly. */
	clarifiedScope?: boolean;
	goalId?: string;
	newGoalWhileActive?: boolean;
	hasActiveGoal?: boolean;
}

const STANDARD_ACTIONS: Record<SmartTodoControl["mode"], { allowed: string[]; forbidden: string[] }> = {
	active: { allowed: ["continue", "dispatch", "judge", "answer_owner"], forbidden: [] },
	paused_by_owner: { allowed: ["answer_owner", "record_only", "resume_explicit"], forbidden: ["auto_continue", "auto_dispatch", "wake_old_task", "native_continuation"] },
	scope_uncertain: { allowed: ["answer_owner", "record_only", "confirm_scope"], forbidden: ["auto_continue", "auto_dispatch", "widen_scope", "native_continuation"] },
	completed: { allowed: ["answer_owner", "goal_start"], forbidden: ["auto_continue", "auto_dispatch", "restart_goal", "native_continuation"] },
};

function dedupe(values: string[]): string[] {
	return [...new Set(values)];
}

function makeControl(
	mode: SmartTodoControl["mode"],
	current: SmartTodoControl,
	event: ControlEvent,
	reason: string,
	actions?: { allowed: string[]; forbidden: string[] },
): SmartTodoControl {
	const standard = actions ?? STANDARD_ACTIONS[mode];
	return {
		mode,
		setBy: event.setBy ?? (mode === "completed" ? "system" : "owner"),
		inputId: event.inputId ?? current.inputId,
		seq: event.seq ?? current.seq,
		reason,
		allowedActions: dedupe([...standard.allowed, ...(event.allowedActions ?? [])]),
		forbiddenActions: dedupe([...standard.forbidden, ...(event.forbiddenActions ?? [])]),
	};
}

function eventTypeOf(event: ControlEvent | string): ControlEventType | string | undefined {
	if (typeof event === "string") return event;
	return event.type ?? (event.kind as ControlEventType | undefined);
}

/**
 * Pure control transition. Returns a new SmartTodoControl (same reference
 * for no-op events). Paused beats scope_uncertain (both in §5.3 priority
 * and here); a resume from `completed` never restarts the goal; a scope
 * clarification from `paused_by_owner` does not resume; plan-mode and
 * summaryFailed change only the allowed/forbidden lists, not the mode.
 */
export function transitionControl(current: SmartTodoControl, event: ControlEvent | string): SmartTodoControl {
	const normalized: ControlEvent = typeof event === "string" ? { type: event } : event;
	const type = eventTypeOf(normalized);
	const reason = normalized.reason ?? "";
	switch (type) {
		case "pause":
		case "abort":
			return makeControl("paused_by_owner", current, normalized, reason || (type === "abort" ? "abort / user stop" : "explicit pause by owner"));
		case "resume":
			if (current.mode === "paused_by_owner") return makeControl("active", current, normalized, reason || "explicit resume");
			if (current.mode === "scope_uncertain") {
				return normalized.clarifiedScope
					? makeControl("active", current, normalized, reason || "scope clarified and resumed")
					: current;
			}
			if (current.mode === "completed") return current;
			return makeControl("active", current, normalized, reason || "explicit resume");
		case "scope_uncertain":
			if (current.mode === "paused_by_owner") return current;
			return makeControl("scope_uncertain", current, normalized, reason || "ambiguous scope; confirm before widening");
		case "scope_clarified":
			if (current.mode === "scope_uncertain") return makeControl("active", current, normalized, reason || "scope clarified by owner");
			if (current.mode === "paused_by_owner") return current;
			return makeControl("active", current, normalized, reason || "scope clarified by owner");
		case "complete":
		case "completed":
			return makeControl("completed", current, normalized, reason || "goal completed and acknowledged");
		case "reopen":
			if (current.mode === "completed") return makeControl("active", current, normalized, reason || "explicit reopen");
			return current;
		case "activate":
		case "start":
			if (current.mode === "paused_by_owner") return makeControl("active", current, normalized, reason || "explicit start");
			if (current.mode === "scope_uncertain" || current.mode === "completed") return current;
			return makeControl("active", current, normalized, reason || "active");
		case "goal":
		case "goal_change":
			if ((normalized.newGoalWhileActive || normalized.hasActiveGoal) && current.mode === "active") {
				return makeControl("paused_by_owner", current, normalized, reason || "goal change pending onboarding confirmation; old goal paused");
			}
			return current;
		case "plan_mode_enter":
			return {
				...current,
				inputId: normalized.inputId ?? current.inputId,
				seq: normalized.seq ?? current.seq,
				reason: reason || "plan mode: no execution",
				allowedActions: dedupe(["answer_owner", "plan_only"]),
				forbiddenActions: dedupe([...current.forbiddenActions, "auto_continue", "dispatch", "execute"]),
			};
		case "plan_mode_exit":
			return makeControl(current.mode, current, normalized, reason || "plan mode exited");
		case "summary_failed":
			return {
				...current,
				inputId: normalized.inputId ?? current.inputId,
				seq: normalized.seq ?? current.seq,
				reason: reason || "summaryFailed: no automatic retry",
				allowedActions: dedupe(current.allowedActions),
				forbiddenActions: dedupe([...current.forbiddenActions, "auto_summary_retry", "auto_dispatch"]),
			};
		case "summary_recovered":
			return makeControl(current.mode, current, normalized, reason || "summary recovered");
		default:
			return current;
	}
}

export function isControlBarrier(mode: SmartTodoControl["mode"] | string): boolean {
	return mode === "paused_by_owner" || mode === "scope_uncertain" || mode === "completed";
}

export function controlAllowsNormalApply(control: SmartTodoControl): boolean {
	return !isControlBarrier(control.mode);
}

export function controlAllowsAutoContinue(control: SmartTodoControl): boolean {
	return control.mode === "active" && !control.forbiddenActions.includes("auto_continue");
}

// ---------------------------------------------------------------------------
// Priority (§5.3)
// ---------------------------------------------------------------------------

import { CONTROL_PRIORITY, type ControlPriority } from "./protocol";

export interface NextActionPriorityInput {
	control?: SmartTodoControl;
	controlMode?: SmartTodoControl["mode"] | string;
	mode?: string;
	enabled?: boolean;
	disabled?: boolean;
	userDisabled?: boolean;
	off?: boolean;
	noStart?: boolean;
	pausedByOwner?: boolean;
	scopeUncertain?: boolean;
	planMode?: boolean;
	plan_mode?: boolean;
	abort?: boolean;
	abortRequested?: boolean;
	userStop?: boolean;
	summaryFailed?: boolean;
	summaryState?: string;
	completed?: boolean;
	autoContinueAvailable?: boolean;
	autoContinue?: boolean;
	reflectAvailable?: boolean;
	churnAvailable?: boolean;
	hasAutoWork?: boolean;
	quiescent?: boolean;
	budgetExhausted?: boolean;
	ownerWakeAvailable?: boolean;
	hasOwnerInput?: boolean;
	pendingOwnerInput?: boolean;
	queuedNormalInputs?: number;
	events?: readonly InputEvent[];
}

export interface NextAction {
	action: ControlPriority | "none";
	priority: ControlPriority;
	rank: number;
	reason: string;
}

function priorityResult(action: ControlPriority, reason: string): NextAction {
	return { action, priority: action, rank: CONTROL_PRIORITY.indexOf(action), reason };
}

/** First applicable §5.3 priority row, high to low. */
export function nextActionPriority(input: NextActionPriorityInput): NextAction {
	const mode = input.controlMode ?? input.mode ?? input.control?.mode;
	if (input.enabled === false || input.disabled || input.userDisabled || input.off || input.noStart) {
		return priorityResult("off/--no-start", "smart-todo is off / --no-start");
	}
	if (mode === "paused_by_owner" || input.pausedByOwner) {
		return priorityResult("paused_by_owner", "paused by owner; record only, no automatic wake");
	}
	if (mode === "scope_uncertain" || input.scopeUncertain) {
		return priorityResult("scope_uncertain", "scope is uncertain; confirm before widening");
	}
	if (input.planMode || input.plan_mode || mode === "plan_mode") {
		return priorityResult("plan_mode", "plan mode; plan only, no execution");
	}
	if (input.abort || input.abortRequested || input.userStop) {
		return priorityResult("abort/user_stop", "abort / user stop requested");
	}
	if (input.summaryFailed || input.summaryState === "failed") {
		return priorityResult("summaryFailed", "summary failed; no automatic retry");
	}
	if (mode === "completed" || input.completed) {
		return priorityResult("completed", "goal completed; answer only, do not restart");
	}
	if (!input.quiescent && !input.budgetExhausted
		&& (input.autoContinueAvailable || input.autoContinue || input.reflectAvailable || input.churnAvailable || input.hasAutoWork)) {
		return priorityResult("auto_continue/reflect/churn", "automatic continue/reflect work is available");
	}
	if (input.ownerWakeAvailable || input.hasOwnerInput || input.pendingOwnerInput
		|| (typeof input.queuedNormalInputs === "number" && input.queuedNormalInputs > 0)
		|| input.events?.some((event) => event.state === "queued")) {
		return priorityResult("owner_wake", "owner input is waiting to be consumed");
	}
	if (input.quiescent || input.budgetExhausted) {
		return { action: "none", priority: "auto_continue/reflect/churn", rank: CONTROL_PRIORITY.indexOf("auto_continue/reflect/churn"), reason: "quiescent / budget exhausted: auto-continue forbidden; wait for a real owner input" };
	}
	return { action: "none", priority: "owner_wake", rank: CONTROL_PRIORITY.indexOf("owner_wake"), reason: "no barrier and no pending work or owner wake; idle" };
}

// ---------------------------------------------------------------------------
// Apply / withdraw (recompute)
// ---------------------------------------------------------------------------

function bySeq(events: readonly InputEvent[]): InputEvent[] {
	return [...events].sort((a, b) => a.seq - b.seq || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));
}

function classificationContext(state: InputLedgerState, control: SmartTodoControl): ClassifyInputContext {
	return {
		mode: control.mode,
		summaryFailed: state.summaryFailed,
		planMode: state.planMode,
		activeGoalId: state.activeGoalId,
		committedGoalId: state.committedGoalId,
		goalId: state.goalId,
	};
}

function controlFromClassification(control: SmartTodoControl, classification: InputClassification, event: InputEvent): SmartTodoControl {
	const base: ControlEvent = { inputId: event.eventId, seq: event.seq, reason: classification.reason };
	switch (classification.kind) {
		case "pause": return transitionControl(control, { ...base, type: "pause" });
		case "abort": return transitionControl(control, { ...base, type: "abort" });
		case "scope_uncertain": return transitionControl(control, { ...base, type: "scope_uncertain" });
		case "resume": return transitionControl(control, { ...base, type: "resume" });
		case "goal":
			return classification.goalChangeRequest
				? transitionControl(control, { inputId: event.eventId, seq: event.seq, type: "goal_change", newGoalWhileActive: true })
				: control;
		default: return control;
	}
}

/**
 * Re-derive control by replaying every non-withdrawn event (applied or
 * queued) in seq order from `baseControl`. Queued control inputs already
 * impose their barrier; normal inputs never change the mode.
 *
 * BLOCKER 11: a QUEUED resume is the exception — it is replayed only once
 * the host has actually applied it. Replaying a queued resume would let
 * the withdrawal of an unrelated queued input lift a pause early (the
 * resume was never consumed, yet control flipped to active). Applied
 * events and queued barrier inputs (pause / scope_uncertain / abort, and
 * a queued goal change that pauses for onboarding) replay in both
 * directions exactly as before.
 */
export function deriveControl(state: InputLedgerState, events: readonly InputEvent[]): SmartTodoControl {
	let control = state.baseControl ?? defaultActiveControl();
	for (const event of bySeq(events)) {
		if (event.state === "withdrawn") continue;
		const classification = classifyInput(event.text, classificationContext(state, control));
		if (event.state === "queued" && classification.kind === "resume") continue;
		control = controlFromClassification(control, classification, event);
	}
	return control;
}

export function inputWatermarkOf(events: readonly InputEvent[]): number {
	return events.filter((event) => event.state === "applied").reduce((max, event) => Math.max(max, event.seq), 0);
}

export interface ApplyInputResult {
	state: InputLedgerState;
	applied: boolean;
	event?: InputEvent;
	reason?: string;
	/** Queued events that would apply under the resulting control. */
	releasable?: InputEvent[];
}

/**
 * Apply one queued event, if its kind is allowed by the current control
 * barrier. Normal inputs do not apply while paused_by_owner /
 * scope_uncertain / completed, nor behind an earlier queued control
 * input. Control inputs (pause/scope/resume/goal) apply and re-derive
 * the control. Withdrawn events can never be (re-)applied. Pure: a
 * blocked apply returns the input state unchanged.
 */
export function applyInputEvent(state: InputLedgerState, eventId: string, now?: string): ApplyInputResult {
	const target = state.events.find((event) => event.eventId === eventId);
	if (!target) return { state, applied: false, reason: "not_found" };
	if (target.state === "withdrawn") return { state, applied: false, event: target, reason: "withdrawn" };
	if (target.state === "applied") return { state, applied: false, event: target, reason: "already_applied" };

	const classification = classifyInput(target.text, classificationContext(state, state.control));
	if (classification.kind === "normal" || classification.kind === "none" || classification.kind === "off") {
		if (state.enabled === false) return { state, applied: false, event: target, reason: "off" };
		if (isControlBarrier(state.control.mode)) {
			return { state, applied: false, event: target, reason: `control_barrier:${state.control.mode}` };
		}
		const earlierControl = bySeq(state.events).find((event) => event.seq < target.seq && event.state === "queued"
			&& ["pause", "scope_uncertain", "abort"].includes(classifyInput(event.text, classificationContext(state, state.control)).kind));
		if (earlierControl) return { state, applied: false, event: target, reason: `queued_control_barrier:${earlierControl.eventId}` };
	}
	const appliedEvent: InputEvent = { ...target, state: "applied", appliedAt: now ?? target.arrivedAt };
	const events = state.events.map((event) => (event.eventId === eventId ? appliedEvent : event));
	const next: InputLedgerState = { ...state, events, inputWatermark: inputWatermarkOf(events) };
	next.control = deriveControl(next, events);
	return { state: next, applied: true, event: appliedEvent };
}

/**
 * Queued events that would apply, in seq order, under the current control
 * — simulating each release against the control the previous release
 * would impose. Withdrawn/applied events are never releasable. Does not
 * apply anything.
 */
export function releasableInputs(state: InputLedgerState): InputEvent[] {
	let simControl = state.control;
	const releasable: InputEvent[] = [];
	for (const event of bySeq(state.events)) {
		if (event.state !== "queued") continue;
		const classification = classifyInput(event.text, classificationContext(state, simControl));
		if ((classification.kind === "normal" || classification.kind === "none" || classification.kind === "off") && isControlBarrier(simControl.mode)) {
			continue;
		}
		releasable.push(event);
		simControl = controlFromClassification(simControl, classification, event);
	}
	return releasable;
}

export const eventsToApply = releasableInputs;

export interface WithdrawInputResult {
	state: InputLedgerState;
	withdrawn: boolean;
	event?: InputEvent;
	reason?: string;
	/** Queued events released by the recompute (not applied internally). */
	releasable: InputEvent[];
}

/**
 * Withdraw one input by eventId: mark it withdrawn and re-derive control
 * and the watermark from the remaining applied+queued sequence. Budget
 * and cycle counters are carried through untouched. Returns the queued
 * events the recompute releases (e.g. normals queued behind a withdrawn
 * pause) without applying them. Idempotent: withdrawing an unknown or
 * already-withdrawn id changes nothing.
 */
export function withdrawInputEvent(state: InputLedgerState, eventId: string): WithdrawInputResult {
	const target = state.events.find((event) => event.eventId === eventId);
	if (!target) return { state, withdrawn: false, releasable: [], reason: "not_found" };
	if (target.state === "withdrawn") return { state, withdrawn: false, event: target, releasable: [], reason: "already_withdrawn" };
	const withdrawnEvent: InputEvent = { ...target, state: "withdrawn" };
	const events = state.events.map((event) => (event.eventId === eventId ? withdrawnEvent : event));
	const next: InputLedgerState = { ...state, events, inputWatermark: inputWatermarkOf(events) };
	next.control = deriveControl(next, events);
	return { state: next, withdrawn: true, event: withdrawnEvent, releasable: releasableInputs(next) };
}
