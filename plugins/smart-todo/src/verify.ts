/**
 * Per-requirement verification helpers (design doc 3.3, 4.3, Appendix A.2).
 *
 * Pure module: no I/O, no SDK imports, no Date.now / randomness. Callers
 * pass `now`, ids and versions explicitly so every helper is deterministic
 * and replayable. The strict verdict itself lives in protocol.ts
 * (`goalVerification`); this module adapts a v3 `SmartTodoState` to it and
 * provides the check-page / coverage / batch-apply / waive / expiry
 * operations the completion gate consumes.
 */

import {
	MAX_REQUIREMENT_CHECKS_PER_PAGE,
	goalVerification,
	type GoalVerificationCoverage,
	type GoalVerificationResult,
	type RequirementKind,
	type RequirementVerification,
} from "./protocol";
import {
	goalVerificationForState as stateGoalVerificationForState,
	mutateInternal,
	type SmartTodoRequirement,
	type SmartTodoState,
} from "./state";

// ---------------------------------------------------------------------------
// Shared helpers (used by several exports below)
// ---------------------------------------------------------------------------

/** A waiver only counts when it names an owner message, an action, a
 *  scope covering this requirement, and a per-requirement version.
 *  Waiver versions sequence per requirement, so waiving R2 never
 *  invalidates R1's waiver (no global requirementVersion comparison). */
export function hasValidWaiver(_state: SmartTodoState, requirement: SmartTodoRequirement): boolean {
	const waiver = requirement.waiver;
	return !!waiver
		&& waiver.sourceOwnerMessageId.trim() !== ""
		&& waiver.action.trim() !== ""
		&& waiver.scope.includes(requirement.id)
		&& Number.isInteger(waiver.version) && waiver.version >= 1
		&& (waiver.subjectRevision === undefined || (requirement.subjectRevision !== undefined && waiver.subjectRevision === requirement.subjectRevision))
		&& requirement.status === "waived";
}

/** Due = not waived by an owner-sourced waiver. A `waived` status without
 *  such a waiver does not remove a requirement from the ledger (judges
 *  cannot waive). */
function dueRequirements(state: SmartTodoState): SmartTodoRequirement[] {
	return state.requirements.filter((r) => !hasValidWaiver(state, r));
}

function obligationRequirementIds(state: SmartTodoState, statuses: readonly string[]): string[] {
	const requirementIds = new Set(state.requirements.map((r) => r.id));
	return state.obligations
		.filter((o) => statuses.includes(o.status) && requirementIds.has(o.subjectId))
		.map((o) => o.subjectId);
}

function expiredScopeOf(state: SmartTodoState): "active" | "paused" | "forbidden" {
	if (state.control.mode === "paused_by_owner" || state.control.mode === "scope_uncertain") return "paused";
	if (state.control.mode === "completed") return "forbidden";
	return "active";
}

// ---------------------------------------------------------------------------
// dueRequirementsForCheck — deterministic pagination over the due set
// ---------------------------------------------------------------------------

export interface DueCheckPage {
	/** Requirements on this page, in ledger order. */
	requirements: SmartTodoRequirement[];
	/** Requirement ids on this page. */
	ids: string[];
	page: number;
	pageSize: number;
	/** Size of the selected (pre-pagination) due set. */
	totalDue: number;
	totalPages: number;
	hasMore: boolean;
	nextPage: number | null;
	/** Selected due ids not returned on this page. */
	uncoveredIds: string[];
	uncoveredReason?: GoalVerificationCoverage["uncoveredReason"];
}

/**
 * Requirements a check pass should examine. `asked: false` examines the
 * whole due set; `asked: true` examines only the scope answer's `ids`
 * (ledger order, unknown ids dropped), and with no scope answer examines
 * nothing — the caller must ask first instead of silently checking a
 * subset. Beyond `MAX_REQUIREMENT_CHECKS_PER_PAGE` the caller pages with
 * 1-based `page`; uncovered ids are reported, never marked not-in-scope.
 */
export function dueRequirementsForCheck(
	state: SmartTodoState,
	options: { asked: boolean; ids?: readonly string[]; page?: number; pageSize?: number } = { asked: false },
): DueCheckPage {
	const page = options.page ?? 1;
	if (!Number.isInteger(page) || page < 1) throw new Error("page must be a positive integer");
	const pageSize = Math.min(MAX_REQUIREMENT_CHECKS_PER_PAGE, Math.max(1, Math.floor(options.pageSize ?? MAX_REQUIREMENT_CHECKS_PER_PAGE)));
	const allDue = dueRequirements(state);
	let selected: SmartTodoRequirement[];
	if (!options.asked) {
		selected = allDue;
	} else if (options.ids === undefined) {
		selected = [];
	} else {
		const named = new Set(options.ids);
		selected = allDue.filter((r) => named.has(r.id));
	}
	const start = (page - 1) * pageSize;
	const pageRequirements = selected.slice(start, start + pageSize);
	// Uncovered = selected ids still to come on later pages. When a scope
	// was asked but no answer arrived, nothing was selected: every due id
	// is uncovered, with the scope reason.
	const uncoveredIds = options.asked && options.ids === undefined
		? allDue.map((r) => r.id)
		: selected.slice(start + pageSize).map((r) => r.id);
	const totalPages = selected.length === 0 ? 0 : Math.ceil(selected.length / pageSize);
	let uncoveredReason: GoalVerificationCoverage["uncoveredReason"] | undefined;
	if (uncoveredIds.length > 0) {
		uncoveredReason = options.asked && options.ids === undefined ? "scope_not_selected"
			: selected.length > pageSize ? "cap_truncated" : "unknown";
	} else if (selected.length === 0) {
		uncoveredReason = "no_open_items";
	}
	return {
		requirements: pageRequirements,
		ids: pageRequirements.map((r) => r.id),
		page,
		pageSize,
		totalDue: selected.length,
		totalPages,
		hasMore: page < totalPages,
		nextPage: page < totalPages ? page + 1 : null,
		uncoveredIds,
		...(uncoveredReason !== undefined && { uncoveredReason }),
	};
}

// ---------------------------------------------------------------------------
// coverageOf — the 3.4 coverage block over the current state
// ---------------------------------------------------------------------------

export type VerificationCoverage = GoalVerificationCoverage;

/**
 * Coverage over the whole ledger: `checked` = due requirements with any
 * verification record, `uncovered` = due requirements with none (or not in
 * an explicitly supplied `checkedRequirementIds`). When no explicit check
 * set is given an uncovered item is reported as `unknown` — the state
 * alone cannot tell a truncated page from an unchecked item; when the
 * caller supplies the set, an over-cap selection is `cap_truncated` and a
 * scope answer that omitted the item is `scope_not_selected`.
 */
export function coverageOf(state: SmartTodoState, opts: {
	now?: string;
	checkedRequirementIds?: string[];
	timeoutRequirementIds?: string[];
	inProgressRequirementIds?: string[];
} = {}): VerificationCoverage {
	const result = goalVerification({
		requirements: state.requirements.map((r) => ({
			requirementId: r.id,
			kind: r.kind ?? "deliverable",
			requirementVersion: state.versions.requirementVersion,
			subjectRevision: r.subjectRevision ?? 1,
			...(r.waiver ? { waiver: r.waiver } : {}),
		})),
		verifications: state.verifications,
		goalVersion: state.versions.goalVersion,
		evidenceVersion: state.versions.evidenceVersion,
		...(opts.now !== undefined && { now: opts.now }),
		checkedRequirementIds: opts.checkedRequirementIds
			?? state.requirements.filter((r) => state.verifications.some((v) => v.requirementId === r.id)).map((r) => r.id),
		timeoutRequirementIds: opts.timeoutRequirementIds ?? obligationRequirementIds(state, ["timeout"]),
		inProgressRequirementIds: opts.inProgressRequirementIds ?? obligationRequirementIds(state, ["pending", "running"]),
		expiredScope: expiredScopeOf(state),
		pageSize: MAX_REQUIREMENT_CHECKS_PER_PAGE,
	});
	const coverage = { ...result.coverage };
	if (coverage.uncovered > 0) {
		coverage.uncoveredReason = opts.checkedRequirementIds === undefined ? "unknown"
			: coverage.due > MAX_REQUIREMENT_CHECKS_PER_PAGE ? "cap_truncated" : "scope_not_selected";
	} else if (coverage.due === 0 && coverage.uncoveredReason === undefined) {
		coverage.uncoveredReason = "no_open_items";
	}
	return coverage;
}

// ---------------------------------------------------------------------------
// goalVerificationForState — protocol strict verdict over a v3 state
// ---------------------------------------------------------------------------

export function goalVerificationForState(state: SmartTodoState, opts: {
	now?: string;
	checkedRequirementIds?: string[];
	timeoutRequirementIds?: string[];
	inProgressRequirementIds?: string[];
} = {}): GoalVerificationResult {
	return stateGoalVerificationForState(state, opts);
}

// ---------------------------------------------------------------------------
// applyVerificationResults — batch apply with version + negative-result rules
// ---------------------------------------------------------------------------

export interface VerificationResultInput {
	requirementId: string;
	kind: RequirementKind;
	outcome: "verified" | "failed" | "unverified" | "inconclusive" | "timeout";
	verifiedBy?: RequirementVerification["verifiedBy"];
	verifiedAt?: string;
	evidenceRefs?: RequirementVerification["evidenceRefs"];
	counterEvidenceRefs?: string[];
	note?: string;
	issuedAt?: string;
	expiresAt?: string;
	endpoint?: string;
	profile?: string;
	availability?: string;
	/** Negative-result evidence (3.3 table). */
	result?: "PASS" | "FAIL";
	methodValid?: boolean;
	processVerified?: boolean;
	ownerConfirmed?: boolean;
}

export interface ApplyVerificationMeta {
	now?: string;
	verifiedAt?: string;
	/** Explicitly claimed versions; a mismatch with the state rejects. */
	validForGoalVersion?: number;
	validForEvidenceVersion?: number;
	requirementVersion?: number;
}

export interface ApplyVerificationOutcome {
	state: SmartTodoState;
	applied: string[];
	rejected: { requirementId: string; reason: string }[];
	/** Timeout outcomes are not evidence: reported, never written. */
	timeouts: string[];
}

interface PreparedVerification {
	params: Record<string, unknown>;
	requirementId: string;
}

/** Translate one result through the negative-result table, or return a
 *  rejection reason. A complete, method-valid FAIL satisfies a
 *  `test_conclusion`; a product/deliverable FAIL never satisfies; a
 *  method_compliance judgement without an inspected process is
 *  inconclusive, never inferred from a product FAIL; authorization and
 *  subjective satisfaction require the owner's own behaviour or words. */
function prepareVerification(
	state: SmartTodoState,
	result: VerificationResultInput,
	meta: ApplyVerificationMeta,
): { prepared: PreparedVerification } | { reason: string } {
	const requirement = state.requirements.find((r) => r.id === result.requirementId);
	if (!requirement) return { reason: `unknown requirement id: ${result.requirementId}` };
	if (requirement.kind !== undefined && requirement.kind !== result.kind) {
		return { reason: `kind ${result.kind} does not match requirement ${requirement.id} kind ${requirement.kind}` };
	}
	for (const [field, current] of [
		["validForGoalVersion", state.versions.goalVersion],
		["validForEvidenceVersion", state.versions.evidenceVersion],
		["requirementVersion", state.versions.requirementVersion],
	] as const) {
		const claimed = meta[field];
		if (claimed !== undefined && claimed !== current) return { reason: `${field} is stale: claimed ${claimed}, current ${current}` };
	}
	const verifiedAt = result.verifiedAt ?? meta.verifiedAt ?? meta.now;
	if (!verifiedAt) return { reason: "verifiedAt is required (result, meta.verifiedAt or meta.now)" };
	const verifiedBy = result.verifiedBy ?? "judge";
	const evidenceRefs = result.evidenceRefs ?? [];
	let status: RequirementVerification["status"] = result.outcome === "timeout" ? "inconclusive" : result.outcome;
	const noteParts = result.note ? [result.note] : [];
	if (result.outcome === "verified" || result.outcome === "failed") {
		const failed = result.outcome === "failed" || result.result === "FAIL";
		if (failed && result.kind === "test_conclusion") {
			if (result.methodValid === true && evidenceRefs.length > 0) {
				status = "verified";
				noteParts.push("FAIL report accepted: complete and method-valid test_conclusion");
			} else if (result.outcome === "verified") {
				return { reason: "test_conclusion FAIL satisfies only with methodValid and evidenceRefs" };
			} else {
				status = "failed";
			}
		} else if (failed && (result.kind === "product_property" || result.kind === "deliverable")) {
			status = "failed";
		} else if (result.kind === "method_compliance" && result.processVerified !== true) {
			status = "inconclusive";
			noteParts.push("method_compliance requires an inspected process; product FAIL alone does not prove a process violation");
		} else if (result.kind === "authorization" || result.kind === "subjective") {
			if (status === "verified" && (verifiedBy !== "owner" || result.ownerConfirmed !== true)) {
				return { reason: `${result.kind} satisfaction requires verifiedBy owner and ownerConfirmed` };
			}
		}
	}
	if (status === "verified" && evidenceRefs.length === 0) return { reason: "verified verification requires evidenceRefs" };
	if (status === "verified" && (result.kind === "authorization" || result.kind === "subjective") && verifiedBy !== "owner") {
		return { reason: `${result.kind} verification requires verifiedBy owner` };
	}
	return {
		prepared: {
			requirementId: result.requirementId,
			params: {
				op: "verification",
				requirementId: result.requirementId,
				kind: result.kind,
				status,
				verifiedBy,
				verifiedAt,
				validForGoalVersion: state.versions.goalVersion,
				validForEvidenceVersion: state.versions.evidenceVersion,
				requirementVersion: state.versions.requirementVersion,
				...(evidenceRefs.length > 0 && { evidenceRefs }),
				...(result.counterEvidenceRefs && result.counterEvidenceRefs.length > 0 && { counterEvidenceRefs: result.counterEvidenceRefs }),
				...(noteParts.length > 0 && { note: noteParts.join(" ") }),
				...(result.issuedAt && { issuedAt: result.issuedAt }),
				...(result.expiresAt && { expiresAt: result.expiresAt }),
				...(result.endpoint && { endpoint: result.endpoint }),
				...(result.profile && { profile: result.profile }),
				...(result.availability && { availability: result.availability }),
			},
		},
	};
}

/**
 * Apply a batch of check results atomically: every result is validated
 * against the state's current goal/evidence/requirement versions first;
 * if any is rejected, the original state is returned untouched. Applying
 * bumps only `businessVersion` (via the reducer) — never the goal,
 * evidence or requirement versions. Timeouts write no record.
 */
export function applyVerificationResults(
	state: SmartTodoState,
	results: VerificationResultInput[],
	meta: ApplyVerificationMeta = {},
): ApplyVerificationOutcome {
	const prepared: PreparedVerification[] = [];
	const rejected: ApplyVerificationOutcome["rejected"] = [];
	const timeouts: string[] = [];
	for (const result of results) {
		if (result.outcome === "timeout") {
			if (!state.requirements.some((r) => r.id === result.requirementId)) {
				rejected.push({ requirementId: result.requirementId, reason: `unknown requirement id: ${result.requirementId}` });
			} else {
				timeouts.push(result.requirementId);
			}
			continue;
		}
		const outcome = prepareVerification(state, result, meta);
		if ("prepared" in outcome) prepared.push(outcome.prepared);
		else rejected.push({ requirementId: result.requirementId, reason: outcome.reason });
	}
	if (rejected.length > 0) return { state, applied: [], rejected, timeouts: [] };
	let next = state;
	try {
		for (const item of prepared) {
			next = mutateInternal(next, item.params, { maxNodes: 1_000_000, maxDepth: 100 }, "judge");
		}
	} catch (error) {
		return {
			state,
			applied: [],
			rejected: [{ requirementId: prepared[0]?.requirementId ?? "", reason: error instanceof Error ? error.message : String(error) }],
			timeouts: [],
		};
	}
	return { state: next, applied: prepared.map((p) => p.requirementId), rejected: [], timeouts };
}

// ---------------------------------------------------------------------------
// waiveRequirement — owner-only, owner-sourced waiver
// ---------------------------------------------------------------------------

/**
 * Waive one requirement from the owner's own words. Only an owner (the
 * `user` origin of the reducer) may waive; an agent or judge call throws.
 * The waiver must carry a non-empty `sourceOwnerMessageId`, an `action`
 * and a non-empty `scope` covering the requirement; the reducer stamps
 * it with the requirement's next per-requirement waiver version (the
 * global requirementVersion is untouched).
 */
export function waiveRequirement(
	state: SmartTodoState,
	params: { id?: string; requirementId?: string; sourceOwnerMessageId: string; action: string; scope: string[] },
	actor: "owner" | "agent" | "judge" | "user" = "owner",
): SmartTodoState {
	if (actor === "agent" || actor === "judge") {
		throw new Error(`waive is the owner's call: ${actor} cannot waive a requirement`);
	}
	if (!params.sourceOwnerMessageId?.trim()) throw new Error("sourceOwnerMessageId is required");
	if (!params.action?.trim()) throw new Error("action is required");
	if (!Array.isArray(params.scope) || params.scope.length === 0 || params.scope.some((s) => !s.trim())) {
		throw new Error("waive requires a non-empty scope");
	}
	return mutateInternal(state, {
		op: "waive",
		...(params.id !== undefined ? { id: params.id } : { requirementId: params.requirementId }),
		sourceOwnerMessageId: params.sourceOwnerMessageId,
		action: params.action,
		scope: [...new Set(params.scope)],
	}, { maxNodes: 1_000_000, maxDepth: 100 }, "user");
}

// ---------------------------------------------------------------------------
// reopenExpiredDeliverables — temporary-deliverable expiry by scope
// ---------------------------------------------------------------------------

export interface ReopenExpiredOutcome {
	state: SmartTodoState;
	/** Requirements whose expired verified record was reopened. */
	reopened: string[];
	/** Expired records under a paused/forbidden scope: recorded only. */
	recordedOnly: string[];
}

/**
 * Expire temporary deliverables (VNC-style: `expiresAt` on the
 * verification record) as of `now`. Under an active control the
 * requirement reopens (`met` → `open`) and its record becomes
 * `unverified` at the current versions, preserving
 * `issuedAt`/`expiresAt`/`endpoint`/`profile`/`availability` for audit.
 * Under a paused, scope-uncertain or completed control (or while any
 * action is forbidden) the expiry is recorded only — the state is
 * returned untouched and the ids are reported in `recordedOnly`. Waived
 * requirements are never reopened. Idempotent: an already-unverified
 * record is not reprocessed.
 */
export function reopenExpiredDeliverables(state: SmartTodoState, now: string): ReopenExpiredOutcome {
	const expired = state.verifications.filter((v) => v.status === "verified" && !!v.expiresAt && now > v.expiresAt);
	const activeScope = state.control.mode === "active" && state.control.forbiddenActions.length === 0;
	const reopened: string[] = [];
	const recordedOnly: string[] = [];
	if (!activeScope) {
		for (const record of expired) {
			const requirement = state.requirements.find((r) => r.id === record.requirementId);
			if (requirement && requirement.status !== "waived") recordedOnly.push(record.requirementId);
		}
		return { state, reopened, recordedOnly };
	}
	const toReopen = expired.filter((v) => state.requirements.find((r) => r.id === v.requirementId)?.status !== "waived");
	if (toReopen.length === 0) return { state, reopened, recordedOnly };
	const next = structuredClone(state);
	for (const record of toReopen) {
		const requirement = next.requirements.find((r) => r.id === record.requirementId);
		if (requirement && requirement.status === "met") requirement.status = "open";
		next.verifications = next.verifications.map((v) => v.requirementId === record.requirementId
			? {
				...v,
				status: "unverified" as const,
				verifiedAt: now,
				requirementVersion: next.versions.requirementVersion,
				validForGoalVersion: next.versions.goalVersion,
				validForEvidenceVersion: next.versions.evidenceVersion,
				note: `temporary deliverable expired at ${record.expiresAt}; re-verification required`,
			}
			: v);
		reopened.push(record.requirementId);
	}
	next.versions = { ...next.versions, businessVersion: next.versions.businessVersion + 1 };
	next.seq += 1;
	next.revision += 1;
	next.pendingContext = true;
	return { state: next, reopened, recordedOnly };
}
