// Judgement-obligation refill + AutoAdvanceCycle scheduler (design v3 §5.1,
// §5.2, §5.3, §7.2, §9, A.3, A.4, A.5). Pure: no I/O, no SDK imports, no
// timers. Every function takes an explicit `now`/snapshot and returns new
// records; the caller (t5.3 reducer) persists them. Dependency binding and
// freshness come from the frozen protocol (`obligationFresh`,
// `COMMITTED_REQUIRED` semantics); the scheduler only decides WHEN a
// judgement must (re)run and HOW MUCH budget it may consume.
//
// Two rules this module exists to enforce (§5.1 / acceptance 4, 5, 7):
// - An in-flight judgement is never invalidated by an unrelated
//   businessVersion change (node B completing does not stale node A's
//   acceptance): in-flight validation checks identity scope only, and the
//   generated obligations never bind the optional global counters
//   (`businessVersion`, `nodeVersion`). Full dependency comparison happens
//   exactly twice: at enqueue and at commit.
// - The auto-advance budget is monotonic per cycle. Only a real owner input
//   or a valid goal change opens a cycle; reopen, rejudge, restore,
//   counter-evidence and internal judge/reconcile churn never reset it, and
//   once exhausted the system stays quiescent until such input arrives.

import {
	DEFAULT_CYCLE_BUDGETS,
	type AutoAdvanceCycle,
	type ControlPriority,
	CONTROL_PRIORITY,
	type FindingOperation,
	type JudgementKind,
	type JudgementObligation,
	type ObligationStateView,
	cycleExhausted,
	findingKey,
	isRealProgress,
	mergeFinding,
	nextCycleOnEvent,
	obligationFresh,
	type CycleEventKind,
	type ProgressSnapshot,
	type SmartTodoControl,
} from "./protocol";

// ---------------------------------------------------------------------------
// Records (superset of the frozen JudgementObligation)
// ---------------------------------------------------------------------------

export type WorkPhase =
	| "uninitialized"
	| "planning"
	| "executing"
	| "verifying"
	| "waiting_judge"
	| "waiting_report"
	| "waiting_agent"
	| "waiting_owner"
	| "blocked"
	| "inconclusive"
	| "quiescent";

/** Scheduler statuses extend the frozen set with terminal outcomes from
 *  A.3: cancelled (owner stop), skipped, and the retry-exhausted terminals
 *  blocked/inconclusive. */
export type SchedulerObligationStatus =
	| JudgementObligation["status"]
	| "cancelled"
	| "skipped"
	| "blocked"
	| "inconclusive";

export interface ObligationHistoryEntry {
	at?: string;
	event:
		| "enqueued"
		| "started"
		| "finished"
		| "released"
		| "requeued"
		| "stale"
		| "timeout"
		| "failed"
		| "cancelled"
		| "skipped"
		| "blocked"
		| "inconclusive";
	outcome?: string;
	reason?: string;
}

export interface SchedulerObligation
	extends Omit<JudgementObligation, "status"> {
	status: SchedulerObligationStatus;
	/** Set by applyJudgementStart; `timeoutAt` is the release deadline the
	 *  scheduler checks on refill — timeouts are released here, not by
	 *  aborting the underlying promise (A.3). */
	startedAt?: string;
	timeoutAt?: string;
	finishedAt?: string;
	/** Evidence of old results (bounded); a superseded judgement keeps its
	 *  predecessor's outcome here instead of being dropped. */
	history: ObligationHistoryEntry[];
	terminalReason?: string;
}

/** A judgement the goal currently needs but may not have an obligation for
 *  yet. `stage` selects the dependency family; it defaults to a draft plan
 *  review while a draft is bound and no committed goal exists. */
export interface RequiredJudgement {
	kind: JudgementKind;
	subjectId: string;
	reportId?: string;
	reportVersion?: number;
	judgementId?: string;
	stage?: "draft" | "committed";
}

export interface RefillStateView extends ObligationStateView {
	obligations?: readonly SchedulerObligation[];
	required?: readonly RequiredJudgement[];
	cycle?: AutoAdvanceCycle;
	/** Subjects whose work is finished (`kind:subjectId`, e.g. a resolved
	 *  thread decision): their obligations are retired, never requeued
	 *  into pending replacements. */
	retiredSubjects?: readonly string[];
}

export interface RefillStatusUpdate {
	id: string;
	from: SchedulerObligationStatus;
	to: SchedulerObligationStatus;
	reason: string;
}

export interface RefillResult {
	/** The full new obligation list (input untouched). */
	obligations: SchedulerObligation[];
	/** Ids that are now `pending` and ready to be dispatched. */
	enqueued: string[];
	statusUpdates: RefillStatusUpdate[];
	/** In-flight obligations released by timeout. */
	released: string[];
	/** Re-enqueues of already-judged subjects (consumes rejudge budget). */
	rejudged: string[];
	/** Ids moved to a terminal blocked/inconclusive state. */
	terminal: string[];
	/** Required subjects that could not be enqueued (no committed goal /
	 *  no active draft to bind). */
	unenqueued: Array<{ kind: JudgementKind; subjectId: string; reason: string }>;
	/** Cycle copy with retry/rejudge consumption applied, when a cycle was given. */
	cycle?: AutoAdvanceCycle;
}

// ---------------------------------------------------------------------------
// 1. Dependency validation (A.3) — enqueue / in-flight / commit
// ---------------------------------------------------------------------------

export type ValidationPhase = "enqueue" | "flight" | "commit";

export interface DependencyDiffEntry {
	field: string;
	bound: number | string | undefined;
	current: number | string | undefined;
}

export interface ObligationValidation {
	fresh: boolean;
	reason: string;
	diff: DependencyDiffEntry[];
	/** For committed judgements: whether the judgement's recorded input
	 *  watermark is still the current one. `preceded_current_input` means a
	 *  newer owner input arrived; the result describes the older scope and
	 *  the reducer decides what still applies — it is NOT auto-discarded
	 *  because of unrelated business changes. */
	scope?: "current_input" | "preceded_current_input";
}

const VERSION_FIELDS = [
	"businessVersion",
	"nodeVersion",
	"planVersion",
	"requirementVersion",
	"evidenceVersion",
	"threadVersion",
	"completionVersion",
] as const;

const COMMITTED_REQUIRED: Record<JudgementKind, readonly string[]> = {
	ledger: ["goalVersion", "requirementVersion", "threadVersion"],
	plan: ["goalVersion", "planVersion"],
	triage: ["goalVersion", "requirementVersion"],
	acceptance: ["goalVersion", "requirementVersion", "evidenceVersion", "threadVersion"],
	stop: ["goalVersion", "requirementVersion", "evidenceVersion", "threadVersion", "completionVersion"],
	thread: ["goalVersion", "threadVersion"],
	owner_need: ["goalVersion", "requirementVersion", "evidenceVersion", "threadVersion"],
};

function diffOf(
	dep: JudgementObligation["dependencies"],
	obligation: JudgementObligation,
	state: ObligationStateView,
): DependencyDiffEntry[] {
	const diff: DependencyDiffEntry[] = [];
	if (dep.sessionId !== state.sessionId) diff.push({ field: "sessionId", bound: dep.sessionId, current: state.sessionId });
	if (dep.branchId !== state.branchId) diff.push({ field: "branchId", bound: dep.branchId, current: state.branchId });
	if (dep.kind === "draft") {
		if (dep.draftId !== state.draftId) diff.push({ field: "draftId", bound: dep.draftId, current: state.draftId });
		if (dep.draftVersion !== state.draftVersion) diff.push({ field: "draftVersion", bound: dep.draftVersion, current: state.draftVersion });
		if (dep.controlVersion !== state.controlVersion) diff.push({ field: "controlVersion", bound: dep.controlVersion, current: state.controlVersion });
		if (dep.inputWatermark !== state.inputWatermark) diff.push({ field: "inputWatermark", bound: dep.inputWatermark, current: state.inputWatermark });
		return diff;
	}
	if (dep.goalId !== state.goalId) diff.push({ field: "goalId", bound: dep.goalId, current: state.goalId });
	if (dep.goalVersion !== state.goalVersion) diff.push({ field: "goalVersion", bound: dep.goalVersion, current: state.goalVersion });
	for (const field of VERSION_FIELDS) {
		const bound = dep[field];
		if (bound !== undefined && bound !== state[field]) diff.push({ field, bound, current: state[field] });
	}
	for (const field of COMMITTED_REQUIRED[obligation.kind] ?? []) {
		const key = field as keyof typeof dep & keyof ObligationStateView;
		if (dep[key] === undefined) diff.push({ field: `${field} (unbound)`, bound: undefined, current: state[key] });
	}
	if (dep.controlVersion !== state.controlVersion) diff.push({ field: "controlVersion", bound: dep.controlVersion, current: state.controlVersion });
	if (dep.inputWatermark !== state.inputWatermark) diff.push({ field: "inputWatermark", bound: dep.inputWatermark, current: state.inputWatermark });
	if (obligation.reportId !== undefined) {
		const current = state.reports?.[obligation.reportId];
		if (current !== obligation.reportVersion) diff.push({ field: `report:${obligation.reportId}`, bound: obligation.reportVersion, current });
	}
	return diff;
}

/**
 * Atomic obligation-dependency validation (A.3, acceptance case 4).
 *
 * - `enqueue`/`commit`: full comparison of exactly the versions the
 *   judgement bound (protocol `obligationFresh`). Unbound optional counters
 *   (`businessVersion`, `nodeVersion`, …) are never compared, so an
 *   unrelated B update cannot stale A.
 * - `flight` (also the default when the obligation is `running`): identity
 *   scope only — session, branch and goal/draft identity. Draft
 *   dependencies stay fresh until committed (draft reviews must not die
 *   because unrelated work advanced counters); committed versions are
 *   checked again at commit, never during flight.
 */
export function validateObligationDependencies(
	obligation: JudgementObligation,
	state: ObligationStateView,
	opts?: { at?: ValidationPhase },
): ObligationValidation {
	const dep = obligation.dependencies;
	const phase = opts?.at ?? (obligation.status === "running" ? "flight" : "commit");

	if (dep.kind === "draft" && obligation.kind !== "plan") {
		return { fresh: false, reason: "kind_dependency_mismatch", diff: [{ field: "dependencies.kind", bound: "draft", current: obligation.kind }] };
	}
	if (dep.kind === "committed" && !COMMITTED_REQUIRED[obligation.kind]) {
		return { fresh: false, reason: "unknown_kind", diff: [{ field: "kind", bound: obligation.kind, current: obligation.kind }] };
	}

	if (phase === "flight") {
		if (dep.sessionId !== state.sessionId || dep.branchId !== state.branchId) {
			return { fresh: false, reason: "session_mismatch", diff: diffOf(dep, obligation, state) };
		}
		if (dep.kind === "draft") {
			if (dep.draftId !== state.draftId) {
				return { fresh: false, reason: "draft_identity_changed", diff: diffOf(dep, obligation, state) };
			}
			return { fresh: true, reason: "in_flight_draft_identity_ok", diff: [] };
		}
		if (dep.goalId !== state.goalId) {
			return { fresh: false, reason: "goal_identity_changed", diff: diffOf(dep, obligation, state) };
		}
		return { fresh: true, reason: "in_flight_identity_ok", diff: [], scope: dep.inputWatermark === state.inputWatermark ? "current_input" : "preceded_current_input" };
	}

	const fresh = obligationFresh(obligation, state);
	const diff = diffOf(dep, obligation, state);
	if (fresh) {
		return { fresh: true, reason: "ok", diff: [], scope: dep.kind === "committed" ? (dep.inputWatermark === state.inputWatermark ? "current_input" : "preceded_current_input") : undefined };
	}
	const identity = diff.find((d) => d.field === "sessionId" || d.field === "branchId");
	const unbound = diff.find((d) => d.field.endsWith("(unbound)"));
	const report = diff.find((d) => d.field.startsWith("report:"));
	const goal = diff.find((d) => d.field === "goalId");
	const draft = dep.kind === "draft" ? diff.find((d) => d.field === "draftId" || d.field === "draftVersion") : undefined;
	const reason = identity ? "session_mismatch"
		: goal ? "goal_identity_changed"
		: draft ? "draft_changed"
		: unbound ? `missing_bound_version:${unbound.field.replace(" (unbound)", "")}`
		: report ? "report_changed"
		: diff.some((d) => d.field === "inputWatermark") ? "input_superseded"
		: `stale_version:${diff[0]?.field ?? "unknown"}`;
	return { fresh: false, reason, diff, scope: dep.kind === "committed" && dep.inputWatermark === state.inputWatermark ? "current_input" : "preceded_current_input" };
}

// ---------------------------------------------------------------------------
// 2. Dependency binding + refill (A.3: stale/failed/timeout requeue,
//    partial/final share judgementId, bounded retries → blocked/inconclusive)
// ---------------------------------------------------------------------------

/** Default retry bound: the initial attempt plus `maxJudgeRetries` retries. */
export function retryLimit(cycle?: AutoAdvanceCycle): number {
	return 1 + (cycle?.maxJudgeRetries ?? DEFAULT_CYCLE_BUDGETS.maxJudgeRetries);
}

const TERMINAL_OF_KIND: Record<JudgementKind, "blocked" | "inconclusive"> = {
	ledger: "blocked",
	plan: "blocked",
	acceptance: "blocked",
	stop: "blocked",
	triage: "inconclusive",
	thread: "inconclusive",
	owner_need: "inconclusive",
};

/** Bind a fresh dependency snapshot for a new/requeued judgement. Only the
 *  kind's required committed versions are bound — never the optional global
 *  counters, so B's business changes cannot stale A (§5.1). */
export function bindDependencies(
	kind: JudgementKind,
	state: ObligationStateView,
	stage?: "draft" | "committed",
): JudgementObligation["dependencies"] | undefined {
	const resolvedStage = stage ?? (kind === "plan" && state.draftId !== undefined && state.goalId === undefined ? "draft" : "committed");
	if (resolvedStage === "draft") {
		if (state.draftId === undefined || state.draftVersion === undefined) return undefined;
		return {
			kind: "draft",
			sessionId: state.sessionId,
			branchId: state.branchId,
			draftId: state.draftId,
			draftVersion: state.draftVersion,
			controlVersion: state.controlVersion,
			inputWatermark: state.inputWatermark,
		};
	}
	if (state.goalId === undefined || state.goalVersion === undefined) return undefined;
	const dep: Extract<JudgementObligation["dependencies"], { kind: "committed" }> = {
		kind: "committed",
		sessionId: state.sessionId,
		branchId: state.branchId,
		goalId: state.goalId,
		goalVersion: state.goalVersion,
		controlVersion: state.controlVersion,
		inputWatermark: state.inputWatermark,
	};
	for (const field of COMMITTED_REQUIRED[kind]) {
		const value = state[field as keyof ObligationStateView];
		if (value === undefined) return undefined;
		(dep as unknown as Record<string, number>)[field] = value as number;
	}
	return dep;
}

function withHistory(ob: SchedulerObligation, entry: ObligationHistoryEntry): SchedulerObligation {
	const history = [...ob.history, entry];
	return { ...ob, history: history.length > 8 ? history.slice(history.length - 8) : history };
}

/** Obligation ids are deterministic per subject, watermark and attempt so a
 *  requeue after the same input can never collide with a live record. */
function obligationId(kind: JudgementKind, subjectId: string, inputWatermark: number, attempts: number): string {
	return `${kind}:${subjectId}#${inputWatermark}.${attempts}`;
}

/** Durable subject identity carried on a record (F3): requeues must
 *  preserve it so recovery replays the exact subject, not a
 *  reconstruction from general history. */
const SUBJECT_EXTRA_KEYS = ["subjectKey", "ownerInputEventId", "ownerMessageId", "candidates", "retryCount"] as const;
function subjectExtras(ob: SchedulerObligation): Record<string, unknown> {
	const src = ob as unknown as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of SUBJECT_EXTRA_KEYS) if (src[key] !== undefined) out[key] = src[key];
	return out;
}

function requeuedCopy(ob: SchedulerObligation, state: RefillStateView, stage?: "draft" | "committed", judgementId?: string): SchedulerObligation | undefined {
	const dependencies = bindDependencies(ob.kind, state, stage);
	if (!dependencies) return undefined;
	const id = obligationId(ob.kind, ob.subjectId, state.inputWatermark, ob.attempts);
	return {
		id,
		kind: ob.kind,
		subjectId: ob.subjectId,
		reportId: ob.reportId,
		// Rebind the report version too: a requeue bound to the old
		// version is stale again on the very next pass.
		reportVersion: ob.reportId ? state.reports?.[ob.reportId] ?? ob.reportVersion : ob.reportVersion,
		judgementId: judgementId ?? `j-${state.inputWatermark}-${id}`,
		dependencies,
		status: "pending",
		attempts: ob.attempts,
		history: [...ob.history, { event: "requeued", reason: ob.terminalReason }],
		...subjectExtras(ob),
	} as SchedulerObligation;
}

/**
 * Decide what judgements are required right now (§5.1): missing required
 * subjects are enqueued; done/stale obligations whose bound dependencies no
 * longer hold are requeued (rejudge budget); failed/timeout obligations
 * retry within the cycle's judge-retry budget, then settle into
 * `blocked`/`inconclusive` instead of being dropped; running obligations
 * past their `timeoutAt` are released here (never by only aborting the
 * underlying promise) and requeued with the rest. Partial and final
 * verdicts of one subject keep the same `judgementId`, so findings stay
 * replaceable/revocable via `mergeFinding`.
 *
 * Pure: returns the full new list plus the applied status updates.
 */
export function refillObligations(state: RefillStateView, now?: string): RefillResult {
	const previous = state.obligations ?? [];
	const obligations: SchedulerObligation[] = previous.map((ob) => ({ ...ob }));
	const statusUpdates: RefillStatusUpdate[] = [];
	const enqueued: string[] = [];
	const released: string[] = [];
	const rejudged: string[] = [];
	const terminal: string[] = [];
	const unenqueued: Array<{ kind: JudgementKind; subjectId: string; reason: string }> = [];
	let cycle = state.cycle ? { ...state.cycle, actionsSent: [...state.cycle.actionsSent] } : undefined;
	const limit = retryLimit(state.cycle);
	const budgetLeft = () => (cycle ? !cycleExhaustedSoft(cycle) : true);

	const mark = (index: number, to: SchedulerObligationStatus, reason: string, event: ObligationHistoryEntry["event"]) => {
		const ob = obligations[index];
		if (ob.status === to && ob.terminalReason === reason) return;
		statusUpdates.push({ id: ob.id, from: ob.status, to, reason });
		obligations[index] = withHistory({ ...ob, status: to, terminalReason: to === "blocked" || to === "inconclusive" ? reason : ob.terminalReason, startedAt: to === "running" ? ob.startedAt : to === "timeout" || to === "failed" ? ob.startedAt : undefined, timeoutAt: to === "running" ? ob.timeoutAt : undefined }, { at: now, event, reason });
	};

	const consumeRetry = (kind: "judgeRetries" | "rejudgeCalls") => {
		if (!cycle) return;
		cycle = { ...cycle, [kind]: cycle[kind] + 1 };
	};

	// Retry a failed/timed-out obligation within the bound, else settle it
	// into a terminal blocked/inconclusive state instead of dropping it.
	const retryOrTerminal = (index: number, ob: SchedulerObligation, failure: "timeout" | "failed") => {
		// The duplicate guard excludes this record itself: a failed
		// obligation that was never started (attempts unchanged) must
		// still be retryable under its consumed id.
		const retries = ob.attempts < limit && budgetLeft()
			&& !obligations.some((candidate, ci) => ci !== index && candidate.id === obligationId(ob.kind, ob.subjectId, state.inputWatermark, ob.attempts));
		if (retries) {
			const stage = ob.dependencies.kind === "draft" ? "draft" : "committed";
			let next = requeuedCopy(ob, state, stage);
			// A failure recorded without a start carries the same id as
			// the retry: consume the id by advancing the attempt.
			if (next && next.id === ob.id) next = { ...next, id: obligationId(ob.kind, ob.subjectId, state.inputWatermark, ob.attempts + 1), attempts: ob.attempts + 1 };
			if (next) {
				consumeRetry("judgeRetries");
				mark(index, failure, `requeued_after_${failure}`, "requeued");
				obligations.push(next);
				enqueued.push(next.id);
				return;
			}
		}
		mark(index, TERMINAL_OF_KIND[ob.kind], ob.attempts >= limit ? "retry_limit_reached" : "judge_retry_budget_exhausted", failure === "timeout" ? "timeout" : "failed");
		terminal.push(ob.id);
	};

	// A record whose requeue already exists later in the list is audit
	// history, not live work: only the last record of a subject chain is
	// decided here, so predecessors are never blocked a second time.
	const superseded = (index: number, ob: SchedulerObligation) =>
		obligations.slice(index + 1).some((later) => later.kind === ob.kind && later.subjectId === ob.subjectId && later.reportId === ob.reportId);

	// Pass 1: release timed-out in-flight work and retry it in this same
	// pass; done obligations are re-checked against their bound
	// dependencies (rejudge), running ones only against timeout.
	const retired = new Set(state.retiredSubjects ?? []);
	const retire = (index: number, ob: SchedulerObligation) => {
		if (ob.status === "pending") {
			statusUpdates.push({ id: ob.id, from: ob.status, to: "cancelled", reason: "retired_subject" });
			obligations[index] = withHistory({ ...ob, status: "cancelled", terminalReason: "retired_subject" }, { at: now, event: "cancelled", reason: "retired_subject" });
		} else if (ob.status !== "done") {
			statusUpdates.push({ id: ob.id, from: ob.status, to: "done", reason: "retired_subject" });
			obligations[index] = withHistory({ ...ob, status: "done", terminalReason: "retired_subject" }, { at: now, event: "finished", outcome: "retired_subject", reason: "retired_subject" });
		}
	};
	for (let i = 0; i < obligations.length; i++) {
		const ob = obligations[i];
		// Records enqueued by this pass are already decided; the loop
		// grows into them, so never re-decide a fresh requeue.
		if (enqueued.includes(ob.id)) continue;
		if (retired.has(`${ob.kind}:${ob.subjectId}`) && ob.status !== "running") {
			retire(i, ob);
			continue;
		}
		if (ob.status === "running") {
			if (now !== undefined && ob.timeoutAt !== undefined && now > ob.timeoutAt) {
				released.push(ob.id);
				retryOrTerminal(i, ob, "timeout");
			}
			continue;
		}
		if (superseded(i, ob)) continue;
		if (ob.status === "timeout" || ob.status === "failed") {
			retryOrTerminal(i, ob, ob.status);
			continue;
		}
		if (ob.status === "done") {
			const check = validateObligationDependencies({ ...ob, status: "done" }, state, { at: "enqueue" });
			if (!check.fresh) {
				const stage = ob.dependencies.kind === "draft" ? "draft" : "committed";
				const next = requeuedCopy(ob, state, stage);
				if (next && budgetLeft() && !obligations.some((candidate, ci) => ci !== i && candidate.id === next.id)) {
					consumeRetry("rejudgeCalls");
					mark(i, "stale", `stale:${check.reason}`, "stale");
					obligations.push(next);
					enqueued.push(next.id);
					rejudged.push(next.id);
				} else {
					mark(i, "done", budgetLeft() ? "stale_but_cannot_rebind" : "stale_but_rejudge_budget_exhausted", "stale");
				}
			}
			continue;
		}
		// pending: retire a record whose bound dependencies no longer
		// hold and rebind it fresh in the same pass. Leaving a stale
		// pending record untouched lets it block completion forever
		// while a later allocation mints a second record for the same
		// subject (BLOCKER 6/10). A fresh pending record is untouched.
		if (ob.status === "pending") {
			const check = validateObligationDependencies({ ...ob, status: "running" }, state, { at: "commit" });
			if (check.fresh || superseded(i, ob)) continue;
			const stage = ob.dependencies.kind === "draft" ? "draft" : "committed";
			let next = requeuedCopy(ob, state, stage);
			if (next && next.id === ob.id) next = { ...next, id: obligationId(ob.kind, ob.subjectId, state.inputWatermark, ob.attempts + 1), attempts: ob.attempts + 1 };
			if (next && budgetLeft() && !obligations.some((candidate, ci) => ci !== i && candidate.id === next.id)) {
				consumeRetry("judgeRetries");
				mark(i, "stale", `stale:${check.reason}`, "stale");
				obligations.push(next);
				enqueued.push(next.id);
			} else {
				mark(i, "stale", budgetLeft() ? "stale_pending_retired" : "stale_pending_budget_exhausted", "stale");
			}
		}
	}

	// Pass 2: required subjects without a live obligation (pending, running,
	// or freshly requeued above) are enqueued with bound current versions.
	for (const need of state.required ?? []) {
		if (retired.has(`${need.kind}:${need.subjectId}`)) continue;
		const stage = need.stage ?? (need.kind === "plan" && state.draftId !== undefined && state.goalId === undefined ? "draft" : "committed");
		// Pass 1 owns retry/rejudge; terminal records must never be revived.
		// Only a subject whose records are all cancelled/skipped is missing.
		const live = obligations.some((ob) => ob.kind === need.kind && ob.subjectId === need.subjectId && ob.reportId === need.reportId
			&& (ob.status === "pending" || ob.status === "running" || ob.status === "done" || ob.status === "failed" || ob.status === "timeout" || ob.status === "stale" || ob.status === "blocked" || ob.status === "inconclusive"));
		if (live) continue;
		const dependencies = bindDependencies(need.kind, state, stage);
		if (!dependencies) {
			unenqueued.push({ kind: need.kind, subjectId: need.subjectId, reason: stage === "draft" ? "no_active_draft" : "no_committed_goal" });
			continue;
		}
		const id = obligationId(need.kind, need.subjectId, state.inputWatermark, 0);
		if (obligations.some((ob) => ob.id === id)) continue;
		const ob: SchedulerObligation = {
			id,
			kind: need.kind,
			subjectId: need.subjectId,
			reportId: need.reportId,
			reportVersion: need.reportVersion,
			judgementId: need.judgementId ?? `j-${state.inputWatermark}-${id}`,
			dependencies,
			status: "pending",
			attempts: 0,
			history: [{ at: now, event: "enqueued", reason: "required" }],
		};
		obligations.push(ob);
		enqueued.push(id);
	}

	return { obligations, enqueued, statusUpdates, released, rejudged, terminal, unenqueued, cycle };
}

/** Budget gate used by refill: a cycle already over a JUDGE budget line
 *  may not spawn more judge work. Wake/no-progress lines deliberately do
 *  not gate refill (a pure judge→reconcile loop sends no wake), but the
 *  judge lines do (A.4: maxAutoWakes cannot limit judge→reconcile→judge,
 *  so judgeCalls / judgeRetries / rejudgeCalls get their own bounds from
 *  the protocol `DEFAULT_CYCLE_BUDGETS`). Full exhaustion, including
 *  wakes/no-progress/autoActions, is `cycleExhausted` and gates
 *  `canAutoAdvance`. */
function cycleExhaustedSoft(cycle: AutoAdvanceCycle): boolean {
	return (
		cycle.judgeCalls >= (cycle.maxJudgeCalls ?? DEFAULT_CYCLE_BUDGETS.maxJudgeCalls) ||
		cycle.judgeRetries >= cycle.maxJudgeRetries ||
		cycle.rejudgeCalls >= (cycle.maxRejudge ?? DEFAULT_CYCLE_BUDGETS.maxRejudge)
	);
}

// ---------------------------------------------------------------------------
// 3. In-flight lifecycle (A.3: stale/cancelled/skipped/timeout/failed
//    handled distinctly, old-result evidence preserved)
// ---------------------------------------------------------------------------

export const DEFAULT_JUDGE_TIMEOUT_MS = 120_000;

export interface StartOptions {
	now?: string;
	timeoutMs?: number;
}

export interface LifecycleResult {
	ok: boolean;
	reason: string;
	obligations: SchedulerObligation[];
	/** True when the finish released the in-flight marker. */
	released?: boolean;
	/** Retry still possible within the bound (refill performs it). */
	retryable?: boolean;
	/** For `done` finishes: whether the reported snapshots constitute real
	 *  progress (A.4). */
	progressed?: boolean;
}

/** Claim an obligation for execution. Only `pending` can start; a second
 *  start of a running obligation is rejected (the timeout release in
 *  `refillObligations` is the only way a wedged `running` clears). */
export function applyJudgementStart(
	state: { obligations?: readonly SchedulerObligation[] },
	obligationId: string,
	opts?: StartOptions,
): LifecycleResult {
	const obligations = (state.obligations ?? []).map((ob) => ({ ...ob, history: [...ob.history] }));
	const i = obligations.findIndex((ob) => ob.id === obligationId);
	if (i < 0) return { ok: false, reason: "unknown_obligation", obligations };
	const ob = obligations[i];
	if (ob.status !== "pending") return { ok: false, reason: `not_startable:${ob.status}`, obligations };
	const now = opts?.now;
	const timeoutAt = now !== undefined
		? new Date(new Date(now).getTime() + (opts?.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS)).toISOString()
		: undefined;
	obligations[i] = withHistory({
		...ob,
		status: "running",
		attempts: ob.attempts + 1,
		startedAt: now,
		timeoutAt,
	}, { at: now, event: "started" });
	return { ok: true, reason: "running", obligations };
}

export type JudgementOutcome = "done" | "stale" | "cancelled" | "skipped" | "timeout" | "failed";

export interface JudgementFinishResult {
	outcome: JudgementOutcome;
	reason?: string;
	/** Commit-time dependency verdict (from validateObligationDependencies);
	 *  a `done` whose dependencies went stale at commit is recorded as
	 *  superseded, its result kept as evidence but not applied. */
	fresh?: boolean;
	/** Real-progress snapshots around the finish (A.4). */
	progress?: { prev: ProgressSnapshot; next: ProgressSnapshot };
}

/** Apply a judgement outcome. Statuses are distinct: `stale` (superseded),
 *  `cancelled` (owner stop), `skipped`, `timeout`, `failed`, `done`; every
 *  finish appends the outcome to the obligation's history so evidence of
 *  old results survives a later requeue. Input is never mutated. */
export function applyJudgementFinish(
	state: { obligations?: readonly SchedulerObligation[]; cycle?: AutoAdvanceCycle },
	obligationId: string,
	result: JudgementFinishResult,
	now?: string,
): LifecycleResult {
	const obligations = (state.obligations ?? []).map((ob) => ({ ...ob, history: [...ob.history] }));
	const i = obligations.findIndex((ob) => ob.id === obligationId);
	if (i < 0) return { ok: false, reason: "unknown_obligation", obligations };
	const ob = obligations[i];
	if (ob.status !== "running") return { ok: false, reason: `not_running:${ob.status}`, obligations };
	const status: SchedulerObligationStatus = result.outcome === "done" && result.fresh === false ? "stale" : result.outcome;
	const released = status !== "done";
	const progressed = result.outcome === "done" && result.progress ? isRealProgress(result.progress.prev, result.progress.next) : undefined;
	obligations[i] = withHistory({
		...ob,
		status,
		finishedAt: now,
		startedAt: undefined,
		timeoutAt: undefined,
		terminalReason: result.reason,
	}, { at: now, event: status === "done" ? "finished" : "released", outcome: result.outcome, reason: result.reason });
	return {
		ok: true,
		reason: status,
		obligations,
		released,
		retryable: released ? ob.attempts < retryLimit(state.cycle) : undefined,
		progressed,
	};
}

// ---------------------------------------------------------------------------
// 4. AutoAdvanceCycle budget + gates (A.4, A.5)
// ---------------------------------------------------------------------------

export type WakeKind = "wake" | "judge" | "rejudge" | "action";

export interface WakeOutcome {
	/** Explicit verdict; when absent, computed from the snapshots. */
	progress?: boolean;
	prev?: ProgressSnapshot;
	next?: ProgressSnapshot;
	/** Action label appended to the cycle's audit trail. */
	actionId?: string;
}

/** The slice of an owner decision the phase derivation needs. */
export interface PhaseDecision {
	id: string;
	status: "waiting_owner" | "waiting_agent" | "resolved";
	nodeId?: string;
	requirementId?: string;
}

/** The slice of a judgement obligation the phase derivation needs. */
export interface PhaseObligation {
	kind: JudgementKind;
	subjectId: string;
	status: string;
}

export interface SchedulerStateView {
	control: SmartTodoControl;
	workPhase?: WorkPhase;
	planMode?: boolean;
	/** abort / 用户叫停 (priority 5). */
	userStop?: boolean;
	disabled?: boolean;
	summaryFailed?: boolean;
	onboardingActive?: boolean;
	cycle?: AutoAdvanceCycle;
	/** Any obligation currently `running` (blocks duplicate wakes while
	 *  waiting_judge). */
	judgementRunning?: boolean;
	/** Owner decisions, for scoping `waiting_owner`: a decision blocks only
	 *  its own node/requirement scope, never unrelated runnable work. */
	decisions?: readonly PhaseDecision[];
	/** Judgement obligations, for scoping `waiting_owner` the same way. */
	obligations?: readonly PhaseObligation[];
	/** Open node ids still runnable (not blocked by a waiting_owner scope). */
	openNodeIds?: readonly string[];
}

/** Scopes a waiting_owner decision blocks: its node, requirement, or itself. */
export function waitingOwnerScopes(decisions: readonly PhaseDecision[] = []): Set<string> {
	const scopes = new Set<string>();
	for (const d of decisions) {
		if (d.status !== "waiting_owner") continue;
		if (d.nodeId) scopes.add(d.nodeId);
		if (d.requirementId) scopes.add(d.requirementId);
		scopes.add(d.id);
	}
	return scopes;
}

/** True when runnable work exists outside every waiting_owner scope. */
export function hasUnblockedRunnable(state: SchedulerStateView): boolean {
	const blocked = waitingOwnerScopes(state.decisions ?? []);
	const runnableObligation = (state.obligations ?? []).some(
		(o) => (o.status === "pending" || o.status === "running") && !blocked.has(o.subjectId));
	if (runnableObligation) return true;
	return (state.openNodeIds ?? []).some((id) => !blocked.has(id));
}

/**
 * Derive the work phase from ALL runnable obligations, not from the first
 * waiting_owner thread: a thread waiting on the owner blocks only its own
 * scope, so unrelated pending obligations / open nodes keep the phase
 * `executing` (or `waiting_judge` while a judgement runs) and auto-advance
 * continues for them. `waiting_owner` is reported only when nothing outside
 * the waiting scopes can run.
 */
export function deriveWorkPhase(input: {
	decisions?: readonly PhaseDecision[];
	obligations?: readonly PhaseObligation[];
	openNodeIds?: readonly string[];
}): WorkPhase {
	const obligations = input.obligations ?? [];
	if (obligations.some((o) => o.status === "running")) return "waiting_judge";
	const blocked = waitingOwnerScopes(input.decisions ?? []);
	if (obligations.some((o) => o.status === "pending" && !blocked.has(o.subjectId))) return "executing";
	if ((input.openNodeIds ?? []).some((id) => !blocked.has(id))) return "executing";
	if ((input.decisions ?? []).some((d) => d.status === "waiting_owner")) return "waiting_owner";
	if ((input.decisions ?? []).some((d) => d.status === "waiting_agent")) return "waiting_agent";
	return "quiescent";
}

export interface GateDecision {
	allowed: boolean;
	/** First blocking gate, named after the CONTROL_PRIORITY entry it
	 *  implements (or a budget/phase reason). */
	reason: string;
	priority?: ControlPriority;
	/** When the block is budget exhaustion, the phase to move to. */
	suggestPhase?: WorkPhase;
}

export interface CycleStartResult {
	cycle?: AutoAdvanceCycle;
	started: boolean;
	reason: string;
}

/**
 * Open an AutoAdvanceCycle. Only a real owner input or a valid goal change
 * creates one; `reopen`, rejudge, restore and counter-evidence return the
 * previous cycle untouched — budget is never reset internally (A.4).
 */
export function startCycle(state: { cycle?: AutoAdvanceCycle }, event: { kind: CycleEventKind; eventId?: string }): CycleStartResult {
	if (event.kind !== "owner_input" && event.kind !== "goal_change") {
		return { cycle: state.cycle, started: false, reason: `${event.kind}_does_not_start_cycle` };
	}
	const cycle = nextCycleOnEvent(state.cycle, event.kind, event.eventId);
	return { cycle, started: true, reason: `${event.kind}_cycle_started` };
}

/** Evaluate the control/budget gates in CONTROL_PRIORITY order (§5.3). */
export function evaluateGates(state: SchedulerStateView): GateDecision {
	if (state.disabled) return { allowed: false, reason: "off", priority: "off/--no-start" };
	if (state.control.mode === "paused_by_owner") return { allowed: false, reason: "paused_by_owner", priority: "paused_by_owner" };
	if (state.control.mode === "scope_uncertain") return { allowed: false, reason: "scope_uncertain", priority: "scope_uncertain" };
	if (state.planMode) return { allowed: false, reason: "plan_mode", priority: "plan_mode" };
	if (state.userStop) return { allowed: false, reason: "abort_user_stop", priority: "abort/user_stop" };
	if (state.summaryFailed) return { allowed: false, reason: "summary_failed", priority: "summaryFailed" };
	if (state.control.mode === "completed") return { allowed: false, reason: "completed", priority: "completed" };
	if (state.onboardingActive) return { allowed: false, reason: "onboarding_active" };
	// Phase facts dominate budget detail: once quiescent/blocked the reason
	// is the phase itself, until real input opens a new cycle.
	if (state.workPhase === "quiescent") return { allowed: false, reason: "phase_quiescent" };
	if (state.workPhase === "blocked" || state.workPhase === "inconclusive") return { allowed: false, reason: `phase_${state.workPhase}` };
	if (!state.cycle) return { allowed: false, reason: "no_cycle" };
	const cycle = state.cycle;
	if (cycle.wakesSent >= cycle.maxAutoWakes) return { allowed: false, reason: "budget_exhausted:maxAutoWakes", suggestPhase: "quiescent" };
	if (cycle.noProgress >= cycle.noProgressLimit) return { allowed: false, reason: "budget_exhausted:noProgress", suggestPhase: "quiescent" };
	if (cycle.judgeRetries >= cycle.maxJudgeRetries) return { allowed: false, reason: "budget_exhausted:maxJudgeRetries", suggestPhase: "quiescent" };
	if (cycle.judgeCalls >= (cycle.maxJudgeCalls ?? DEFAULT_CYCLE_BUDGETS.maxJudgeCalls)) return { allowed: false, reason: "budget_exhausted:maxJudgeCalls", suggestPhase: "quiescent" };
	if (cycle.rejudgeCalls >= (cycle.maxRejudge ?? DEFAULT_CYCLE_BUDGETS.maxRejudge)) return { allowed: false, reason: "budget_exhausted:maxRejudge", suggestPhase: "quiescent" };
	if (cycle.autoActions >= (cycle.maxAutoActions ?? DEFAULT_CYCLE_BUDGETS.maxAutoActions)) return { allowed: false, reason: "budget_exhausted:maxAutoActions", suggestPhase: "quiescent" };
	// A waiting_owner decision blocks only its own scope: unrelated runnable
	// obligations / open nodes keep advancing (deriveWorkPhase reports the
	// phase from all of them). Only when nothing outside the waiting scopes
	// can run is the whole work phase blocked.
	if (state.workPhase === "waiting_owner" && !hasUnblockedRunnable(state)) return { allowed: false, reason: "waiting_owner_no_repeat" };
	if (state.workPhase === "waiting_judge" && state.judgementRunning) return { allowed: false, reason: "waiting_judge_inflight_no_duplicate_wake" };
	return { allowed: true, reason: "ok" };
}

/** May the scheduler advance on its own right now? Combines the control
 *  gates with the cycle budget; exhaustion always suggests `quiescent`, and
 *  nothing but a new owner input / goal change (a new cycle) can reopen. */
export function canAutoAdvance(state: SchedulerStateView, now?: string): GateDecision {
	void now;
	return evaluateGates(state);
}

export interface RecordWakeResult {
	cycle: AutoAdvanceCycle;
	exhausted: boolean;
	/** Which budget line tripped, when exhausted. */
	exhaustedReason?: string;
	/** Whether this event registered as real progress (and reset noProgress). */
	progressed: boolean;
	suggestPhase?: WorkPhase;
}

/**
 * Book one scheduler action against the cycle (A.4). Wakes, actions,
 * judge calls and rejudge calls each hit their own counter; a finish
 * without real progress increments `noProgress`, real progress resets
 * `noProgress` only (never the other budgets). Internal events (judge
 * callbacks, reconcile persistence, wake receipts) cannot reset anything:
 * reset happens exclusively in `startCycle` on owner input / goal change.
 */
export function recordWake(
	state: { cycle?: AutoAdvanceCycle },
	kind: WakeKind,
	outcome?: WakeOutcome,
): RecordWakeResult {
	if (!state.cycle) throw new TypeError("recordWake requires an active cycle");
	const cycle: AutoAdvanceCycle = { ...state.cycle, actionsSent: [...state.cycle.actionsSent] };
	switch (kind) {
		case "wake":
			cycle.wakesSent += 1;
			break;
		case "action":
			cycle.autoActions += 1;
			break;
		case "judge":
			cycle.judgeCalls += 1;
			break;
		case "rejudge":
			cycle.rejudgeCalls += 1;
			break;
	}
	if (outcome?.actionId !== undefined) cycle.actionsSent = [...cycle.actionsSent, outcome.actionId].slice(-32);
	const progressed = outcome?.progress ?? (outcome?.prev !== undefined && outcome?.next !== undefined ? isRealProgress(outcome.prev, outcome.next) : false);
	if (progressed) {
		cycle.noProgress = 0;
	} else {
		cycle.noProgress += 1;
	}
	const exhaustedReason = cycle.wakesSent >= cycle.maxAutoWakes ? "budget_exhausted:maxAutoWakes"
		: cycle.noProgress >= cycle.noProgressLimit ? "budget_exhausted:noProgress"
		: cycle.judgeRetries >= cycle.maxJudgeRetries ? "budget_exhausted:maxJudgeRetries"
		: cycle.judgeCalls >= (cycle.maxJudgeCalls ?? DEFAULT_CYCLE_BUDGETS.maxJudgeCalls) ? "budget_exhausted:maxJudgeCalls"
		: cycle.rejudgeCalls >= (cycle.maxRejudge ?? DEFAULT_CYCLE_BUDGETS.maxRejudge) ? "budget_exhausted:maxRejudge"
		: cycle.autoActions >= (cycle.maxAutoActions ?? DEFAULT_CYCLE_BUDGETS.maxAutoActions) ? "budget_exhausted:maxAutoActions"
		: undefined;
	return { cycle, exhausted: exhaustedReason !== undefined, exhaustedReason, progressed, suggestPhase: exhaustedReason ? "quiescent" : undefined };
}

// ---------------------------------------------------------------------------
// 5. Unique continuation arbitration (A.5: plugin and native Goal
//    continuation share one arbiter; at most one continues)
// ---------------------------------------------------------------------------

export type ContinuationSource = "plugin_auto_continue" | "native_goal_continuation" | "extension_prompt";

export interface ContinuationCandidate {
	id: string;
	source: ContinuationSource;
	note?: string;
}

export interface ContinuationArbitration {
	winner?: ContinuationCandidate;
	suppressed: Array<{ id: string; source: ContinuationSource; reason: string }>;
}

const CONTINUATION_PRIORITY: ContinuationSource[] = ["plugin_auto_continue", "native_goal_continuation", "extension_prompt"];

/**
 * Pick at most one continuation. While paused_by_owner, scope_uncertain,
 * completed, plan mode, user stop, summaryFailed, onboarding, or budget
 * exhaustion (quiescent/blocked/inconclusive) holds, EVERY mechanism is
 * suppressed — including native Goal continuation: plugin quiescence must
 * extend to the host, not just to the plugin's own paths. When allowed, the
 * highest-priority candidate wins and the rest are recorded as
 * `superseded_by:<id>` so no two mechanisms both continue.
 */
export function arbitrateContinuation(
	state: SchedulerStateView,
	candidates: readonly ContinuationCandidate[],
): ContinuationArbitration {
	const gate = evaluateGates(state);
	if (!gate.allowed) {
		return {
			suppressed: candidates.map((c) => ({ id: c.id, source: c.source, reason: gate.reason })),
		};
	}
	const sorted = [...candidates].sort((a, b) => CONTINUATION_PRIORITY.indexOf(a.source) - CONTINUATION_PRIORITY.indexOf(b.source));
	const winner = sorted[0];
	return {
		winner,
		suppressed: sorted.slice(1).map((c) => ({ id: c.id, source: c.source, reason: `superseded_by:${winner.id}` })),
	};
}

// ---------------------------------------------------------------------------
// 6. Finding application shared by partial/final verdicts (delegates to the
//    frozen protocol mergeFinding; exposed so callers key strictly by
//    (judgementId, findingKey) with add/replace/revoke semantics)
// ---------------------------------------------------------------------------

export {
	findingKey,
	mergeFinding,
	type FindingOperation,
	CONTROL_PRIORITY,
	DEFAULT_CYCLE_BUDGETS,
	cycleExhausted,
};
