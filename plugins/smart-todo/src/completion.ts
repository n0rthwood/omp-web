// Smart TODO v2 completion protocol (design §4.1–4.5, §9, A.1; acceptance
// cases 1–3). Pure: no I/O, no SDK imports, no Date.now/random — every time
// or ordering value is a parameter (`now`, `inputWatermark`).
//
// Wrappers over the frozen `advanceSummaryState` sub-state machine. Two
// rules this module exists to enforce (A.1):
// - "Plugin decides to send" is NOT "host accepted": `requestSummary` only
//   moves `none -> requested` and PERSISTS the outgoing `attemptId`/`runId`
//   so a crash before acceptance can be rebuilt, but the ack-binding
//   (`waiting_ack`) happens exclusively through `hostAccepted`. The ack
//   is valid only from the final assistant text of THAT attempt — tool
//   calls, progress notes, cancellations, errors and other questions never
//   ack, and `completionVersion` invalidation clears the ack. The SDK
//   assistant message carries no id/runId/isFinal, so the caller must
//   supply provenance from the durable journal entry id plus the
//   plugin-tracked run identity and affirmative terminal finality; a
//   candidate missing any of those is NOT an ack.
// - Summary timeout is not "undelivered": recovery first consults the host
//   by `attemptId`. A running or indeterminate host state waits; only a
//   host-confirmed terminal attempt counts toward MAX_SUMMARY_ATTEMPTS, so
//   the same completion is never acknowledged twice and retries are
//   bounded (first attempt + one bounded resend, then `failed`).

import {
	advanceSummaryState,
	decisionOpen,
	MAX_SUMMARY_ATTEMPTS,
	type GoalVerificationResult,
	type SmartTodoCompletion,
	readyToSummarize,
} from "./protocol";
import { goalVerificationForState, type SmartTodoState } from "./state";

// ---------------------------------------------------------------------------
// Readiness (4.1 / 4.2 / 4.3) — mirrors state.ts workClear without importing
// its private reducer, so the gate stays inspectable on any snapshot.
// ---------------------------------------------------------------------------

export type CompletionBlockerKind =
	| "open_requirement"
	| "unverified_requirement"
	| "verification_not_satisfied"
	| "open_node"
	| "undecided_node"
	| "unhandled_report"
	| "owner_decision"
	| "pending_obligation"
	| "control"
	| "onboarding_active"
	| "disabled"
	| "summary_state";

export interface CompletionBlocker {
	kind: CompletionBlockerKind;
	/** Requirement/node/decision/obligation id when the blocker is local. */
	id?: string;
	reason: string;
}

const OPEN_NODE_STATUSES = ["candidate", "proposed", "pending", "in_progress", "blocked"] as const;
/** Unconfirmed onboarding phases (protocol ONBOARDING_PHASES). */
const ONBOARDING_DRAFT_STATUSES = ["draft_grounding", "draft_clarifying", "draft_planning", "draft_review", "draft_publishing", "draft_proposed", "draft_blocked"] as const;
const UNDECIDED_NODE_STATUSES = ["candidate", "proposed"] as const;

export interface UnhandledReport {
	/** The node the stored report belongs to. */
	nodeId: string;
	/** The `state.reports` record id when the report came from that store. */
	reportId?: string;
	reason: string;
}

/**
 * Stored reports that have not been processed (4.2 / A.1): a report filed
 * on a node that is still open, an incomplete/failed (head-only) report
 * that no judgement accepted, a report that arrived after its node was
 * closed (the closing evidence predates it), or a `state.reports` record
 * whose node is still open or no longer exists. Filing a report alone
 * never closes or satisfies work — the node must move on (done/drop) or
 * the report must be reflected in the node's status/evidence.
 */
export function unhandledReports(state: SmartTodoState): UnhandledReport[] {
	const out: UnhandledReport[] = [];
	const seen = new Set<string>();
	for (const n of state.nodes ?? []) {
		if (n.id === "t0") continue;
		const report = n.report;
		if (!report) continue;
		if (report.incomplete || report.failed) {
			seen.add(n.id);
			out.push({ nodeId: n.id, reason: `unhandled ${report.failed ? "failed" : "incomplete"} report for node ${n.id}: it was never accepted in full` });
		} else if ((OPEN_NODE_STATUSES as readonly string[]).includes(n.status)) {
			seen.add(n.id);
			out.push({ nodeId: n.id, reason: `unhandled report for node ${n.id}: node is ${n.status} and the report has not been reflected in its status/evidence` });
		} else if (n.status === "completed" && typeof n.completedSeq === "number" && typeof n.updatedSeq === "number" && n.updatedSeq > n.completedSeq) {
			seen.add(n.id);
			out.push({ nodeId: n.id, reason: `unhandled report for node ${n.id}: the report arrived after the node was completed, so the closing evidence predates it` });
		}
	}
	for (const record of state.reports ?? []) {
		if (seen.has(record.nodeId)) continue;
		const node = (state.nodes ?? []).find((n) => n.id === record.nodeId);
		if (!node || (OPEN_NODE_STATUSES as readonly string[]).includes(node.status)) {
			seen.add(record.nodeId);
			out.push({ nodeId: record.nodeId, reportId: record.reportId, reason: node ? `unhandled report ${record.reportId} for node ${node.id}: node is ${node.status}` : `unhandled report ${record.reportId} for unknown node ${record.nodeId}` });
		}
	}
	return out;
}

/** Work-clear (4.2): no open mainline node (t0 excluded), no open owner
 *  thread/decision, no pending/running judgement obligation, and no
 *  stored report left unprocessed. */
export function isWorkClear(state: SmartTodoState): boolean {
	if ((state.nodes ?? []).some((n) => n.id !== "t0" && (OPEN_NODE_STATUSES as readonly string[]).includes(n.status))) return false;
	if ((state.decisions ?? []).some(decisionOpen)) return false;
	if ((state.obligations ?? []).some((o) => o.status === "pending" || o.status === "running")) return false;
	if (unhandledReports(state).length > 0) return false;
	return true;
}

/** Why a summary cannot be requested yet. Empty = `requestSummary` would
 *  succeed (subject to attempts). Every slice is optional-tolerant so a
 *  projection snapshot works like a full reducer state. */
export function completionBlockers(state: SmartTodoState): CompletionBlocker[] {
	const out: CompletionBlocker[] = [];
	if (state.disabled) out.push({ kind: "disabled", reason: "smart todo is disabled" });
	const draft = state.onboarding;
	// draft_confirmed is the committed goal itself (and draft_cancelled is
	// dead): only an unconfirmed onboarding phase blocks completion.
	if (draft && (ONBOARDING_DRAFT_STATUSES as readonly string[]).includes(draft.status)) {
		out.push({ kind: "onboarding_active", id: draft.draftId, reason: `goal onboarding is active (${draft.status}); completion only applies to a committed goal` });
	}
	const mode = state.control?.mode ?? "active";
	if (mode !== "active") {
		out.push({ kind: "control", reason: `control mode is ${mode}; summary may be requested only while active` });
	}
	const requirements = state.requirements ?? [];
	const verifications = state.verifications ?? [];
	for (const r of requirements) {
		if (r.status === "open") out.push({ kind: "open_requirement", id: r.id, reason: `requirement is open (not met): ${r.text}` });
	}
	for (const r of requirements) {
		if (r.status !== "met") continue;
		const record = verifications.find((v) => v.requirementId === r.id);
		if (!record) out.push({ kind: "unverified_requirement", id: r.id, reason: `met claim without a verification record` });
		else if (record.status !== "verified") out.push({ kind: "unverified_requirement", id: r.id, reason: `met claim but the verification record is ${record.status}` });
	}
	for (const n of state.nodes ?? []) {
		if (n.id === "t0") continue;
		if ((UNDECIDED_NODE_STATUSES as readonly string[]).includes(n.status)) out.push({ kind: "undecided_node", id: n.id, reason: `node is ${n.status} and undecided` });
		else if ((OPEN_NODE_STATUSES as readonly string[]).includes(n.status)) out.push({ kind: "open_node", id: n.id, reason: `node is ${n.status}` });
	}
	for (const report of unhandledReports(state)) {
		out.push({ kind: "unhandled_report", id: report.nodeId, reason: report.reason });
	}
	for (const d of state.decisions ?? []) {
		if (decisionOpen(d)) out.push({ kind: "owner_decision", id: d.id, reason: `owner decision is ${d.status}: ${d.question}` });
	}
	for (const o of state.obligations ?? []) {
		if (o.status === "pending" || o.status === "running") out.push({ kind: "pending_obligation", id: o.id, reason: `judgement obligation ${o.kind} is ${o.status}` });
	}
	const verification = goalVerificationForState(state);
	if (verification.state !== "satisfied") {
		const detail = verification.missing.length > 0 ? ` (missing: ${[...verification.missing].join(", ")})` : "";
		out.push({ kind: "verification_not_satisfied", reason: `goal verification is ${verification.state}${detail}` });
	}
	const completion = state.completion;
	if (completion.summaryState === "requested") out.push({ kind: "summary_state", reason: `summary already requested (attempt ${completion.attempts + 1}); awaiting host acceptance` });
	else if (completion.summaryState === "waiting_ack") out.push({ kind: "summary_state", reason: `waiting for the ack of attempt ${completion.attemptId ?? "?"}` });
	else if (completion.summaryState === "acked") out.push({ kind: "summary_state", reason: "completion already acknowledged; completionVersion change is required before a new cycle" });
	else if (completion.summaryState === "failed") out.push({ kind: "summary_state", reason: `summary failed after ${completion.attempts} attempt(s); manual resend only` });
	return out;
}

export interface CompletionReadiness {
	ready: boolean;
	workClear: boolean;
	verification: GoalVerificationResult;
	blockers: CompletionBlocker[];
}

/** Full readiness view: strict goal verification over the ledger (A.2),
 *  work-clear (4.2) and the protocol `readyToSummarize` conjunction. */
export function completionReadiness(state: SmartTodoState): CompletionReadiness {
	const workClear = isWorkClear(state);
	const verification = goalVerificationForState(state);
	const ready = readyToSummarize(workClear, verification);
	return { ready, workClear, verification, blockers: completionBlockers(state) };
}

// ---------------------------------------------------------------------------
// Summary request / delivery / ack (4.5, A.1)
// ---------------------------------------------------------------------------

export type SummaryDelivery = "smart-todo:complete" | "session_stop";

export interface RequestSummaryArgs {
	/** Run the dispatch will execute in; bound into the state only when the
	 *  host accepts. */
	runId?: string;
	completionId?: string;
	/** Attempt id for the outgoing dispatch (echoed, not yet bound). */
	attemptId?: string;
	inputWatermark?: number;
	now?: string;
	/** Which single delivery channel the scheduler picked (A.1: exactly one). */
	via?: SummaryDelivery;
	/** Manual resend after `failed` (4.5.5). Automatic callers must omit it. */
	manual?: boolean;
}

export interface RequestSummaryOk {
	ok: true;
	state: SmartTodoState;
	completionId: string;
	completionVersion: number;
	attemptId?: string;
	runId?: string;
	inputWatermark?: number;
	delivery: SummaryDelivery;
}

export interface CompletionRefusal {
	ok: false;
	state: SmartTodoState;
	reason: string;
	blockers: CompletionBlocker[];
}

export type RequestSummaryResult = RequestSummaryOk | CompletionRefusal;

function nonEmpty(value: string | undefined): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function cloneState(state: SmartTodoState): SmartTodoState {
	return structuredClone(state);
}

function bind(
	state: SmartTodoState,
	event: Parameters<typeof advanceSummaryState>[1],
	extra?: Partial<SmartTodoCompletion>,
): SmartTodoState {
	const next = cloneState(state);
	const advanced = advanceSummaryState(next.completion, event);
	if (advanced === next.completion) return state;
	next.completion = { ...advanced, ...extra };
	return next;
}

/**
 * Request the one completion summary (A.1 `none -> requested` and the
 * bounded `failed -> requested` manual resend). Gates: control active, no
 * active onboarding draft, not disabled, work clear (4.2), strict goal
 * verification satisfied (4.3), `summaryState` none (or failed with
 * `manual: true`), attempts under the cap. From `none` a new
 * `completionVersion` is minted; from a manual resend the existing
 * completion identity is reused. The returned descriptor is what the
 * scheduler must deliver through exactly ONE channel; the outgoing
 * attemptId/runId are persisted in the returned state before sending.
 */
export function requestSummary(state: SmartTodoState, args: RequestSummaryArgs = {}): RequestSummaryResult {
	const completion = state.completion;
	const manual = args.manual === true;
	if (completion.summaryState === "acked") {
		return { ok: false, state, reason: "completion already acknowledged; invalidate via completionVersion change before a new cycle", blockers: completionBlockers(state) };
	}
	if (completion.summaryState === "failed" && !manual) {
		return { ok: false, state, reason: `summary failed after ${completion.attempts} attempt(s); only a manual resend may retry`, blockers: completionBlockers(state) };
	}
	if (completion.summaryState === "requested" || completion.summaryState === "waiting_ack") {
		return { ok: false, state, reason: `summary already ${completion.summaryState} for completion ${completion.completionId ?? "?"}; never request twice`, blockers: completionBlockers(state) };
	}
	// A manual (owner-authorized) resend resets the attempt budget via
	// `manual_resend`, so the exhausted-attempts gate and the
	// failed-summary blocker must not reject it before the reset.
	if (!manual && completion.attempts >= MAX_SUMMARY_ATTEMPTS) {
		return { ok: false, state, reason: `attempts exhausted (${completion.attempts}/${MAX_SUMMARY_ATTEMPTS})`, blockers: completionBlockers(state) };
	}
	const allBlockers = completionBlockers(state);
	const blockers = manual && completion.summaryState === "failed"
		? allBlockers.filter((b) => b.kind !== "summary_state")
		: allBlockers;
	if (blockers.length > 0) {
		return { ok: false, state, reason: `completion not ready: ${blockers[0].reason}`, blockers };
	}
	const delivery: SummaryDelivery = args.via ?? "smart-todo:complete";
	if (manual) {
		const resent = bind(state, { type: "manual_resend" });
		if (resent === state) {
			return { ok: false, state, reason: "manual resend not allowed in summaryState " + completion.summaryState, blockers };
		}
		const outgoing = cloneState(resent);
		if (nonEmpty(args.attemptId)) outgoing.completion.attemptId = nonEmpty(args.attemptId);
		if (nonEmpty(args.runId)) outgoing.completion.runId = nonEmpty(args.runId);
		return {
			ok: true,
			state: outgoing,
			completionId: nonEmpty(args.completionId) ?? resent.completion.completionId ?? "",
			completionVersion: resent.completion.completionVersion,
			attemptId: nonEmpty(args.attemptId),
			runId: nonEmpty(args.runId),
			inputWatermark: args.inputWatermark ?? state.versions.inputWatermark,
			delivery,
		};
	}
	const nextVersion = state.versions.completionVersion + 1;
	const completionId = nonEmpty(args.completionId) ?? `completion-${nextVersion}`;
	const next = cloneState(state);
	next.versions.completionVersion = nextVersion;
	const advanced = advanceSummaryState(next.completion, {
		type: "ready",
		completionVersion: nextVersion,
		completionId,
		now: nonEmpty(args.now),
		inputWatermark: args.inputWatermark ?? next.versions.inputWatermark,
	});
	if (advanced === next.completion) {
		return { ok: false, state, reason: "ready event rejected in summaryState " + completion.summaryState, blockers };
	}
	next.completion = advanced;
	// Persist the outgoing attempt BEFORE the caller sends anything, so a
	// crash between request and host acceptance is recoverable by attemptId.
	if (nonEmpty(args.attemptId)) next.completion.attemptId = nonEmpty(args.attemptId);
	if (nonEmpty(args.runId)) next.completion.runId = nonEmpty(args.runId);
	return {
		ok: true,
		state: next,
		completionId,
		completionVersion: nextVersion,
		attemptId: nonEmpty(args.attemptId),
		runId: nonEmpty(args.runId),
		inputWatermark: next.completion.inputWatermark,
		delivery,
	};
}

/** Delta findings 2+4 (#218): drop the deferred-resend intent. The
 *  completion lifecycle moved on — an attempt is outgoing (the resend is
 *  no longer deferred) or the completion is invalidated — and a stale
 *  intent must never re-trigger a dispatch. */
function clearDeferredResend(completion: SmartTodoCompletion): SmartTodoCompletion {
	if (completion.deferredResend === undefined) return completion;
	const next = { ...completion };
	delete next.deferredResend;
	return next;
}

/** Persist an outgoing attempt on a `requested` completion without sending
 *  it (recovery resend path): the new attemptId/runId are durable before
 *  the dispatch, so a second crash still restores the pending attempt.
 *  The deferred-resend intent dies here: the attempt IS the resend. */
export function bindOutgoingAttempt(state: SmartTodoState, args: { attemptId: string; runId?: string }): CompletionActionResult {
	const attemptId = nonEmpty(args.attemptId);
	if (!attemptId) return { ok: false, state, reason: "outgoing attempt requires a non-empty attemptId" };
	if (state.completion.summaryState !== "requested") return { ok: false, state, reason: `outgoing attempt not allowed in summaryState ${state.completion.summaryState}` };
	const next = cloneState(state);
	next.completion.attemptId = attemptId;
	if (nonEmpty(args.runId)) next.completion.runId = nonEmpty(args.runId);
	next.completion = clearDeferredResend(next.completion);
	return { ok: true, state: next };
}

export interface HostAcceptedArgs {
	attemptId: string;
	runId?: string;
	inputWatermark?: number;
}

export interface CompletionActionResult {
	ok: boolean;
	state: SmartTodoState;
	reason?: string;
	/** True when an ack was rejected as stale and the old summary was
	 *  invalidated in its place (BLOCKER 8): `state.completion.
	 *  summaryState` is then `none` with a fresh `completionVersion`,
	 *  never `acked`. `ok: true` together with this flag means the ack
	 *  path reached a terminal decision WITHOUT acknowledging — consumers
	 *  must check `summaryState === "acked"` (or this flag) before acting
	 *  on the result. */
	staleAckInvalidated?: boolean;
}

/** Host confirmed the run/message was accepted (A.1 `requested ->
 *  waiting_ack`); this is where `attemptId`/`runId` become the binding the
 *  ack must match. */
export function hostAccepted(state: SmartTodoState, args: HostAcceptedArgs): CompletionActionResult {
	const attemptId = nonEmpty(args.attemptId);
	if (!attemptId) return { ok: false, state, reason: "host acceptance requires a non-empty attemptId" };
	const next = bind(state, { type: "host_accepted", attemptId, runId: nonEmpty(args.runId), inputWatermark: args.inputWatermark });
	if (next === state) return { ok: false, state, reason: `host acceptance not allowed in summaryState ${state.completion.summaryState}` };
	return { ok: true, state: next };
}

/** Host refused the dispatch (send failed). Counts one attempt; stays
 *  `requested` until MAX_SUMMARY_ATTEMPTS is reached, then `failed`. */
export function hostRejected(state: SmartTodoState): CompletionActionResult {
	const next = bind(state, { type: "host_rejected" });
	if (next === state) return { ok: false, state, reason: `host rejection not applicable in summaryState ${state.completion.summaryState}` };
	return { ok: true, state: next };
}

/** The bound attempt is confirmed terminated (cancel, host loss, confirmed
 *  timeout without a deliverable). Counts one attempt; `requested` for a
 *  bounded resend, `failed` once the cap is reached. */
export function attemptTerminated(state: SmartTodoState): CompletionActionResult {
	const next = bind(state, { type: "attempt_terminated" });
	if (next === state) return { ok: false, state, reason: `attempt termination not applicable in summaryState ${state.completion.summaryState}` };
	return { ok: true, state: next };
}

/** Owner-driven resend after `failed` (4.5.5): allowed, no business work. */
export function manualResend(state: SmartTodoState): CompletionActionResult {
	const next = bind(state, { type: "manual_resend" });
	if (next === state) return { ok: false, state, reason: `manual resend not allowed in summaryState ${state.completion.summaryState}` };
	return { ok: true, state: next };
}

/** Goal/success-criteria/key-evidence changed so the completion no longer
 *  holds (4.4, A.1): clear the ack, reset attempts, return to `none`.
 *  Carries the new `completionVersion` into the completion identity. */
export function invalidateCompletion(state: SmartTodoState, opts: { completionVersion?: number } = {}): CompletionActionResult {
	if (state.completion.summaryState === "none" && opts.completionVersion === undefined) {
		return { ok: false, state, reason: "completion already invalidated (summaryState none)" };
	}
	const next = cloneState(state);
	next.versions.completionVersion = opts.completionVersion ?? state.versions.completionVersion + 1;
	const advanced = advanceSummaryState(next.completion, { type: "completion_invalidated" });
	// Delta findings 2+4: the invalidation terminalizes the whole
	// completion lifecycle — the deferred-resend intent dies with it
	// (advanceSummaryState's spread would otherwise carry it into the
	// fresh `none` cycle).
	next.completion = { ...clearDeferredResend(advanced), completionVersion: next.versions.completionVersion };
	return { ok: true, state: next };
}

// ---------------------------------------------------------------------------
// Ack predicate (4.5.3/4.5.4, A.1) — only the final assistant text of the
// bound attempt may ack.
// ---------------------------------------------------------------------------

export interface SummaryAckCandidate {
	/** Message id of the final assistant text (becomes summaryMessageId). */
	messageId: string;
	role: string;
	text: string;
	/** Tool calls attached to the message: an array (any length > 0) or a
	 *  count. Any tool call disqualifies. */
	toolCalls?: readonly unknown[] | number;
	runId?: string;
	completionId?: string;
	attemptId?: string;
	/** Terminal-message marker; `false` (explicitly non-final) disqualifies. */
	isFinal?: boolean;
	/** Mid-turn progress marker. */
	isProgress?: boolean;
	/** Structured message kind when the host provides one. */
	kind?: string;
	/** Host stop reason for the message. */
	stopReason?: string;
}

const PROGRESS_KINDS: Record<string, true> = {
	progress: true, partial: true, intermediate: true, agent_end: true,
	tool_call: true, tool_result: true, cancelled: true, cancel: true, error: true, aborted: true,
};
const NON_FINAL_STOP_REASONS: Record<string, true> = {
	toolUse: true, tool_use: true, abort: true, aborted: true, cancelled: true, error: true, length: true,
};

/**
 * True only when `candidate` is the ack for the attempt currently bound in
 * `waiting_ack`: same completionId, same attemptId, same runId (when the
 * state bound one), assistant role, non-empty final text, no tool calls,
 * explicitly final, and not a progress/other-question/cancelled message.
 * Candidates for a different completion/attempt/run — e.g. an answer to
 * another owner question — never ack.
 */
export function isSummaryAckFor(state: SmartTodoState, candidate: SummaryAckCandidate): boolean {
	const completion = state.completion;
	if (completion.summaryState !== "waiting_ack") return false;
	// Affirmative provenance, never leniency: the SDK assistant message has
	// no id/runId/isFinal, so the caller must have built the candidate
	// from a durable journal entry id (messageId), the plugin-tracked
	// run identity (runId, bound by hostAccepted), and affirmative
	// terminal finality. Missing any of these is a rejection, not a guess.
	if (typeof candidate?.messageId !== "string" || candidate.messageId.trim().length === 0) return false;
	if (candidate.role !== "assistant") return false;
	if (typeof candidate.text !== "string" || candidate.text.trim().length === 0) return false;
	const attachedCalls = candidate.toolCalls === undefined
		? 0
		: typeof candidate.toolCalls === "number" ? Math.max(0, candidate.toolCalls) : candidate.toolCalls.length;
	if (attachedCalls > 0) return false;
	if (candidate.completionId !== completion.completionId) return false;
	if (candidate.attemptId !== completion.attemptId || candidate.attemptId === undefined) return false;
	if (!nonEmpty(completion.runId) || !nonEmpty(candidate.runId) || candidate.runId !== completion.runId) return false;
	if (candidate.isFinal !== true) return false;
	if (candidate.stopReason !== "stop") return false;
	if (candidate.isProgress === true) return false;
	if (candidate.kind !== undefined && PROGRESS_KINDS[candidate.kind] === true) return false;
	if (candidate.stopReason !== undefined && NON_FINAL_STOP_REASONS[candidate.stopReason] === true) return false;
	return true;
}

/** Which phase of the completion protocol an ack-staleness check runs in
 *  (#219-3):
 *  - `pre_ack` (default): the ack is being applied while the summary is
 *    still in flight — the full completion conditions are revalidated,
 *    including the control mode (a summary is only valid while control
 *    is `active`).
 *  - `post_ack`: the ack is being re-checked AFTER the completion was
 *    already applied (recovery ack, native finalize). The runtime syncs
 *    `control.mode = "completed"` BEFORE the native finalize runs
 *    (index.ts syncCompletedControl), so the `control` blocker is
 *    expected here and must not read as staleness.
 */
export type AckStalenessPhase = "pre_ack" | "post_ack";

export interface AckStalenessOptions {
	phase?: AckStalenessPhase;
	/** Live runtime guards that live OUTSIDE the state snapshot (the
	 *  judgement queue size, queued unjudged inputs — index.ts
	 *  requestCompletionIfReady checks). Injected by the caller so the
	 *  pure module stays I/O-free; default is no-op (empty list). */
	liveGuards?: () => readonly string[];
}

/**
 * Why an ack arriving NOW is stale (BLOCKER 8 + #219-3): the verification
 * basis the summary was built on no longer holds, or the completion
 * conditions changed while the summary was in flight. A met requirement
 * whose verified record is no longer CURRENT — because `evidenceVersion`
 * moved while the summary was in flight (a bare report bumps the evidence
 * basis), or `goalVersion` / `requirementVersion` moved — means the
 * summary text describes evidence the ledger no longer accepts, so the
 * ack is stale; unverified claims ALWAYS invalidate, in every phase.
 *
 * On top of that, every non-`summary_state` completion blocker is
 * staleness: an open node added under the goal, a new pending obligation,
 * an open owner decision, a paused control, an active onboarding draft —
 * any of these means work the summary never saw landed after it was
 * built. The `summary_state` blocker is the in-flight summary itself and
 * is never staleness. In `post_ack` the `control` blocker is also
 * tolerated when the control mode is `completed`: that is the runtime's
 * own synced completed-control, set before the native finalize, not a
 * condition change. An OPEN (never-met) requirement is NOT staleness:
 * the strict readiness gate in `requestSummary` never lets such a ledger
 * reach `waiting_ack`, so the requirement dimension is covered by the
 * verification check above.
 */
export function ackStalenessReason(state: SmartTodoState, opts: AckStalenessOptions = {}): string | undefined {
	const phase = opts.phase ?? "pre_ack";
	const verification = goalVerificationForState(state);
	if (verification.unverifiedClaims.length > 0) {
		return `verification basis is stale (${verification.unverifiedClaims.join(", ")}: a met requirement has no verified record current for goalVersion ${state.versions.goalVersion} / evidenceVersion ${state.versions.evidenceVersion})`;
	}
	for (const guard of opts.liveGuards?.() ?? []) {
		if (typeof guard === "string" && guard.trim().length > 0) return `live completion guard failed: ${guard}`;
	}
	for (const blocker of completionBlockers(state)) {
		if (blocker.kind === "summary_state") continue;
		if (phase === "post_ack" && blocker.kind === "control" && state.control?.mode === "completed") continue;
		return `completion conditions changed: ${blocker.reason}`;
	}
	return undefined;
}

/** Apply a validated ack (A.1 `waiting_ack -> acked`): clears the
 *  pending/failed exclusivity (`summaryFailed` false, `acknowledged` true)
 *  and records `summaryMessageId`. Refuses anything `isSummaryAckFor`
 *  rejects, so control remains untouched on refusal.
 *
 *  BLOCKER 8 — `isSummaryAckFor` is identity-only by design; this is
 *  where the evidence is revalidated at ack time (see
 *  `ackStalenessReason`). While the summary was in flight,
 *  `evidenceVersion` can move or a bare report can invalidate the
 *  verification the summary was built on. A stale ack is NOT applied:
 *  the old summary is invalidated (summaryState back to `none` with a
 *  fresh `completionVersion`, `staleAckInvalidated: true`) and the caller
 *  must re-check the completion conditions before requesting a new
 *  summary. The attempt is not counted against the budget — it delivered
 *  its final text; the conditions changed, the attempt did not fail.
 *  `ok: true` here means the ack path reached a terminal decision, NOT
 *  that the completion is acked. */
export function applySummaryAck(state: SmartTodoState, candidate: SummaryAckCandidate, opts: AckStalenessOptions = {}): CompletionActionResult {
	if (!isSummaryAckFor(state, candidate)) {
		return { ok: false, state, reason: "message is not the ack for the bound summary attempt" };
	}
	const stale = ackStalenessReason(state, opts);
	if (stale !== undefined) {
		const invalidated = invalidateCompletion(state);
		return {
			ok: true,
			state: invalidated.ok ? invalidated.state : state,
			reason: `stale ack: ${stale}; the old summary is invalidated and the completion conditions must be re-checked`,
			staleAckInvalidated: true,
		};
	}
	const next = bind(state, {
		type: "ack",
		completionId: candidate.completionId as string,
		attemptId: candidate.attemptId as string,
		runId: candidate.runId,
		summaryMessageId: candidate.messageId,
	});
	if (next === state) return { ok: false, state, reason: "ack event rejected by the summary state machine" };
	return { ok: true, state: next };
}

// ---------------------------------------------------------------------------
// Timeout / restart recovery (A.1: 超时必须先查询宿主)
// ---------------------------------------------------------------------------

export type HostAttemptStatus = "running" | "completed" | "failed" | "not_found" | "unknown";

export interface SummaryRecoveryArgs {
	/** Attempt the persisted state points at (bound `waiting_ack`), or the
	 *  attempt the caller dispatched while still `requested`. */
	attemptId?: string;
	runId?: string;
	hostStatus: HostAttemptStatus;
	/** Final message the host produced for that attempt, when completed. */
	finalMessage?: SummaryAckCandidate;
	/** #219-3: phase/liveGuards options threaded into the recovery ack
	 *  re-check (recovery runs after a restart, where the runtime may
	 *  have synced the completed control before the ack is re-applied). */
	ackOptions?: AckStalenessOptions;
}

export type SummaryRecoveryAction = "wait" | "ack" | "resend" | "failed" | "none";

export interface SummaryRecoveryResult {
	action: SummaryRecoveryAction;
	state: SmartTodoState;
	reason: string;
	completionId?: string;
	attemptId?: string;
}

/**
 * Decide what a restart/timeout leaves to do for the persisted attempt
 * (A.1). Never retries indefinitely: `resend` is returned at most
 * MAX_SUMMARY_ATTEMPTS times and the state itself tracks the budget; an
 * `acked` completion returns `none` forever, so a success summary is never
 * emitted twice. A `running` or `unknown` host state always waits — a
 * local timeout alone never terminates an attempt ("超时不等于未交付").
 */
export function recoverSummaryAttempt(state: SmartTodoState, args: SummaryRecoveryArgs): SummaryRecoveryResult {
	const completion = state.completion;
	const identity = { completionId: completion.completionId, attemptId: completion.attemptId ?? args.attemptId };
	if (completion.summaryState === "acked") {
		return { action: "none", state, reason: `completion ${completion.completionId} already acknowledged; never re-emit the success summary`, ...identity };
	}
	if (completion.summaryState === "failed") {
		return { action: "none", state, reason: `summary failed after ${completion.attempts} attempt(s); manual resend only`, ...identity };
	}
	if (completion.summaryState === "none") {
		return { action: "none", state, reason: "no pending summary attempt", ...identity };
	}
	if (args.hostStatus === "running" || args.hostStatus === "unknown") {
		return { action: "wait", state, reason: `host reports the attempt as ${args.hostStatus}; a timeout alone is not proof of non-delivery`, ...identity };
	}
	if (completion.summaryState === "waiting_ack") {
		if (args.hostStatus === "completed") {
			const finalMessage = args.finalMessage;
			if (finalMessage && isSummaryAckFor(state, finalMessage)) {
				const applied = applySummaryAck(state, finalMessage, args.ackOptions);
				if (applied.ok) {
					return {
						action: "ack",
						state: applied.state,
						reason: applied.staleAckInvalidated
							? `stale ack during recovery: ${applied.reason}`
							: `host delivered the final text of attempt ${completion.attemptId}; acked after recovery`,
						...identity,
					};
				}
			}
			// Completed run without a valid final text: the attempt produced
			// no deliverable summary — it terminated.
			const terminated = attemptTerminated(state);
			return terminated.state.completion.summaryState === "failed"
				? { action: "failed", state: terminated.state, reason: "attempt completed without a valid summary and the attempt budget is exhausted", ...identity }
				: { action: "resend", state: terminated.state, reason: "attempt completed without a valid summary; one bounded resend remains", ...identity };
		}
		// hostStatus failed / not_found: the bound attempt is gone.
		const terminated = attemptTerminated(state);
		return terminated.state.completion.summaryState === "failed"
			? { action: "failed", state: terminated.state, reason: `host confirms attempt ${completion.attemptId ?? args.attemptId} is ${args.hostStatus}; budget exhausted`, ...identity }
			: { action: "resend", state: terminated.state, reason: `host confirms attempt ${completion.attemptId ?? args.attemptId} is ${args.hostStatus}; one bounded resend remains`, ...identity };
	}
	// summaryState "requested": dispatched or about to dispatch, nothing bound.
	if (args.hostStatus === "completed") {
		return { action: "wait", state, reason: "host completed a run the state never bound; call hostAccepted first before treating anything as an ack", ...identity };
	}
	if (args.attemptId === undefined) {
		return { action: "wait", state, reason: "dispatch not yet host-bound; cannot attribute a host failure to it", ...identity };
	}
	const rejected = hostRejected(state);
	return rejected.state.completion.summaryState === "failed"
		? { action: "failed", state: rejected.state, reason: `host rejects the dispatch of attempt ${args.attemptId}; budget exhausted`, ...identity }
		: { action: "resend", state: rejected.state, reason: `host rejects the dispatch of attempt ${args.attemptId}; re-dispatch within the budget`, ...identity };
}

/** True when the request has been waiting longer than `timeoutMs`. Uses
 *  `requestedAt` (the only persisted timestamp); absent/invalid inputs
 *  never produce a timeout. A timeout is a prompt to QUERY the host (see
 *  `recoverSummaryAttempt`), never by itself a state transition. */
export function summaryAttemptTimedOut(state: SmartTodoState, args: { now: string; timeoutMs: number }): boolean {
	const { now, timeoutMs } = args;
	if (!(timeoutMs > 0) || typeof now !== "string" || now.length === 0) return false;
	const requestedAt = state.completion.requestedAt;
	if (typeof requestedAt !== "string" || requestedAt.length === 0) return false;
	const start = Date.parse(requestedAt);
	const at = Date.parse(now);
	if (!Number.isFinite(start) || !Number.isFinite(at)) return false;
	if (state.completion.summaryState !== "requested" && state.completion.summaryState !== "waiting_ack") return false;
	return at - start >= timeoutMs;
}

// ---------------------------------------------------------------------------
// t0 close and native Goal completion (4.4, A.1 native Goal 关闭)
// ---------------------------------------------------------------------------

export interface T0CloseArgs {
	/** The owner explicitly ended the goal. Only honoured together with a
	 *  recorded, applied owner input event id (`ownerEventId`) — a bare
	 *  agent-supplied flag is never authority. */
	ownerEnded?: boolean;
	ownerEventId?: string;
}

/** t0 may close only after the completion is acked (`completed`), or when
 *  an authenticated owner-end event (recorded applied owner input) is
 *  cited. Never just because work is clear, and never on a bare
 *  `ownerEnded: true` flag: an unacked completion keeps t0 open. */
export function shouldCloseRootT0(state: SmartTodoState, args: T0CloseArgs = {}): boolean {
	const root = (state.nodes ?? []).find((n) => n.id === "t0");
	if (!root) return false;
	if (args.ownerEnded === true && nonEmpty(args.ownerEventId)) {
		const recorded = (state.inputs ?? []).find((e) => e.eventId === args.ownerEventId && e.state === "applied");
		if (recorded) return true;
	}
	return state.completion.summaryState === "acked" && state.completion.acknowledged === true;
}

export interface NativeGoalCompletion {
	goalId: string;
	completionId: string;
	completionVersion: number;
	attemptId?: string;
	summaryMessageId?: string;
	acknowledged: true;
	/** Call-site marker so the host records WHERE the complete came from. */
	source: "smart-todo:completion-acked";
	/** Dedupe key for the host's idempotent completeGoal. */
	idempotencyKey: string;
}

export interface NativeGoalCompletionArgs {
	/** completionIds the host already ran completeGoal for; a hit returns
	 *  null so the same completion is never completed twice. */
	alreadyCompleted?: readonly string[];
	/** #219-3: staleness options for the re-check. This function is
	 *  inherently a POST-ack call (it only fires on an acked
	 *  completion), and the runtime syncs the completed control BEFORE
	 *  finalize (syncCompletedControl), so the re-check defaults to
	 *  `phase: "post_ack"` — the control blocker is then tolerated when
	 *  the mode is `completed`, everything else still blocks. Callers
	 *  may still override the phase explicitly. */
	ackOptions?: AckStalenessOptions;
}

/**
 * Idempotent payload for the host's `completeGoal(goalId, completionId)`
 * (A.1). Null unless the completion is acked, the goal is a native goal
 * (plugin-only mode maintains Smart TODO completion alone), and the host
 * has not already completed this completionId. Pre-ack states (requested/
 * waiting_ack/failed/none) can never fire native completion. Same inputs
 * always yield a deep-equal payload (pure, no clock, no randomness).
 */
export function buildNativeGoalCompletion(state: SmartTodoState, args: NativeGoalCompletionArgs = {}): NativeGoalCompletion | null {
	const completion = state.completion;
	if (completion.summaryState !== "acked" || completion.acknowledged !== true) return null;
	if (!completion.completionId) return null;
	// BLOCKER 8 safety net: never request native completion on a completion
	// whose verification basis no longer holds. A stale ack is invalidated
	// at apply time; this gate also catches an acked state whose evidence
	// moved afterwards without an invalidation having landed (e.g. a missed
	// counter-evidence path). #219-3: this is a post-ack call and the
	// runtime syncs the completed control BEFORE finalize, so the re-check
	// defaults to phase "post_ack" — the control blocker is tolerated when
	// the mode is `completed`, every other blocker still blocks.
	const stale = ackStalenessReason(state, { phase: "post_ack", ...args.ackOptions });
	if (stale !== undefined) return null;
	const goalId = state.goal?.nativeGoalId ?? (state.goal?.source === "native" ? state.goalId : undefined);
	if (!goalId) return null;
	if ((args.alreadyCompleted ?? []).includes(completion.completionId)) return null;
	return {
		goalId,
		completionId: completion.completionId,
		completionVersion: completion.completionVersion,
		attemptId: completion.attemptId,
		summaryMessageId: completion.summaryMessageId,
		acknowledged: true,
		source: "smart-todo:completion-acked",
		idempotencyKey: `completeGoal:${completion.completionId}:${completion.attemptId ?? "no-attempt"}`,
	};
}

/** Convenience gate around `buildNativeGoalCompletion`. */
export function shouldCompleteNativeGoal(state: SmartTodoState, args: NativeGoalCompletionArgs = {}): boolean {
	return buildNativeGoalCompletion(state, args) !== null;
}
