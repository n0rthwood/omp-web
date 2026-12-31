// Owner thread and authorization (design v3, sections 6.1-6.5, 7.2, 9,
// A.5). Pure reducers over SmartTodoOwnerDecision: no I/O, no SDK imports.
//
// Invariants enforced here (A.5):
// - Owner text is appended verbatim, never truncated or rewritten.
// - Thread messages carry a stable messageId, a monotonic decision-local
//   seq and an immutable version (1; messages are never edited).
// - Status moves only waiting_owner <-> waiting_agent -> resolved
//   (6.5/6.4). An owner append alone never changes status; only the
//   thread-judge mapping or resolveDecision does.
// - Cross-question wrong-answer protection: answers bind to the thread
//   state they saw (expectedThreadSeq / messageId / inputEventId), never
//   to text similarity. Stale answers conflict; re-delivery of a
//   resolved decision's own question never reopens it.
// - explicit_authorization requires an OwnerAuthorization created from a
//   real owner message and bound to that exact message; judges detect
//   authorizations, they are never their source.
// - Authorization scope is exact: a screenshot permission never covers a
//   release approval, a code change or a PR action.

import {
	type OwnerAuthorization,
	type OwnerDecisionStatus,
	type ResolutionType,
	type SmartTodoOwnerDecision,
	type SmartTodoThreadMessage,
	authorizationActive,
	decisionOpen,
	intentKeyFor,
} from "./protocol";

// ---------------------------------------------------------------------------
// Thread entries (protocol-compatible superset of SmartTodoThreadMessage)
// ---------------------------------------------------------------------------

/** Provenance of a thread entry. "system" marks plugin machinery notes;
 *  it is stored as role "agent" so entries stay protocol-compatible. */
export type ThreadEntrySource = "owner" | "judge" | "agent" | "system";

export interface SmartTodoThreadEntry extends SmartTodoThreadMessage {
	/** Stable identity: duplicate delivery of the same message is
	 *  idempotent, never a second entry. */
	messageId: string;
	/** Immutable; appended entries are version 1 forever. */
	version: number;
	source?: ThreadEntrySource;
	/** Applied input event that produced an owner entry (A.5 lifecycle). */
	inputEventId?: string;
	/** Entry surface, e.g. "panel" | "api.answer" | "chat". */
	via?: string;
	/** For owner answers: the decision thread seq the answerer saw. */
	expectedThreadSeq?: number;
	authorizationId?: string;
}

export function findThreadMessage(decision: SmartTodoOwnerDecision, messageId: string): SmartTodoThreadEntry | undefined {
	return decision.thread.find((m) => (m as SmartTodoThreadEntry).messageId === messageId) as SmartTodoThreadEntry | undefined;
}

/** True when this messageId/inputEventId binding is already recorded in
 *  the thread: duplicate delivery is idempotent, never a new entry. */
function bindingSeen(decision: SmartTodoOwnerDecision, binding: { messageId?: string; inputEventId?: string }): boolean {
	if (binding.inputEventId !== undefined && decision.thread.some((m) => (m as SmartTodoThreadEntry).inputEventId === binding.inputEventId)) return true;
	if (binding.messageId !== undefined && decision.thread.some((m) => (m as SmartTodoThreadEntry).messageId === binding.messageId)) return true;
	return false;
}

function threadEntry(seq: number, role: SmartTodoThreadMessage["role"], text: string, now: string, extra: Partial<SmartTodoThreadEntry> & { messageId: string }): SmartTodoThreadEntry {
	return {
		seq,
		role,
		text,
		createdAt: now,
		version: 1,
		...extra,
	};
}

// ---------------------------------------------------------------------------
// Decision factory and intentKey routing (6.2)
// ---------------------------------------------------------------------------

export interface OwnerDecisionDraft {
	id: string;
	kind: string;
	requirementId?: string;
	nodeId?: string;
	reportId?: string;
	question: string;
	why: string;
	options: string[];
	recommendation?: string;
	sourceVerdictId?: string;
	whoMustAct: "agent" | "owner";
	resolutionType: ResolutionType;
	seq?: number;
}

export function createOwnerDecision(draft: OwnerDecisionDraft): SmartTodoOwnerDecision {
	if (draft.id.trim() === "") throw new TypeError("decision id required");
	if (draft.question.trim() === "") throw new TypeError("decision question required");
	return {
		id: draft.id,
		intentKey: intentKeyFor({ kind: draft.kind, requirementId: draft.requirementId, nodeId: draft.nodeId, reportId: draft.reportId }),
		question: draft.question,
		why: draft.why,
		options: [...draft.options],
		recommendation: draft.recommendation,
		nodeId: draft.nodeId,
		requirementId: draft.requirementId,
		sourceVerdictId: draft.sourceVerdictId,
		whoMustAct: draft.whoMustAct,
		resolutionType: draft.resolutionType,
		status: "waiting_owner",
		thread: [],
		seq: draft.seq ?? 0,
	};
}

export function findDecisionByIntentKey(decisions: readonly SmartTodoOwnerDecision[], intentKey: string): SmartTodoOwnerDecision | undefined {
	return decisions.find((d) => d.intentKey === intentKey);
}

export interface IntentRouteMessage {
	intentKey: string;
	text: string;
	messageId?: string;
	inputEventId?: string;
	/** Thread seq the message was written against. */
	expectedThreadSeq?: number;
}

export interface IntentRoute {
	action: "append" | "create" | "ignore";
	decision?: SmartTodoOwnerDecision;
	reason?: "open_match" | "no_match" | "resolved_redeliver" | "resolved_stale_answer" | "resolved_intent_new";
}


function isRedeliveryOfDecision(decision: SmartTodoOwnerDecision, message: IntentRouteMessage): boolean {
	// Exact verbatim re-delivery of this decision's own question (a
	// replay/re-ask of the same ask) is a binding artifact, not a new
	// question. Fuzzy text similarity is deliberately NOT used.
	if (message.text.trim() === decision.question.trim()) return true;
	return message.expectedThreadSeq !== undefined && message.expectedThreadSeq <= decision.seq;
}

/**
 * intentKey dedupe (6.2 / A.5). Same intent (requirement/node/report +
 * kind) routes to the existing open decision instead of creating a
 * duplicate dN. A resolved decision is never reopened: re-delivery of
 * its question, a duplicate binding or a stale (old-thread-seq) answer
 * is ignored; only a genuinely new message (fresh binding, new text)
 * may start a new decision on the same intent.
 */
export function routeIntentMessage(decisions: readonly SmartTodoOwnerDecision[], message: IntentRouteMessage): IntentRoute {
	const existing = findDecisionByIntentKey(decisions, message.intentKey);
	if (!existing) return { action: "create", reason: "no_match" };
	if (decisionOpen(existing)) return { action: "append", decision: existing, reason: "open_match" };
	if (bindingSeen(existing, message)) return { action: "ignore", decision: existing, reason: "resolved_redeliver" };
	if (isRedeliveryOfDecision(existing, message)) return { action: "ignore", decision: existing, reason: "resolved_stale_answer" };
	return { action: "create", decision: existing, reason: "resolved_intent_new" };
}

// ---------------------------------------------------------------------------
// Status transitions (6.5 / 5.3)
// ---------------------------------------------------------------------------

const THREAD_STATUS_TRANSITIONS: Record<OwnerDecisionStatus, readonly OwnerDecisionStatus[]> = {
	waiting_owner: ["waiting_agent", "resolved"],
	waiting_agent: ["waiting_owner", "resolved"],
	resolved: [],
};

export function threadStatusCanTransition(from: OwnerDecisionStatus, to: OwnerDecisionStatus): boolean {
	return THREAD_STATUS_TRANSITIONS[from].includes(to);
}

function transitionStatus(decision: SmartTodoOwnerDecision, to: OwnerDecisionStatus): SmartTodoOwnerDecision {
	if (!threadStatusCanTransition(decision.status, to)) {
		throw new TypeError(`illegal thread status transition ${decision.status} -> ${to}`);
	}
	return { ...decision, status: to };
}

/** Idempotent move: staying in the same status is a no-op, not an
 *  illegal self-transition. */
function ensureStatus(decision: SmartTodoOwnerDecision, to: OwnerDecisionStatus): SmartTodoOwnerDecision {
	return decision.status === to ? decision : transitionStatus(decision, to);
}

// ---------------------------------------------------------------------------
// Owner appends (6.4: all entries enter through appendOwnerMessage)
// ---------------------------------------------------------------------------

export interface AppendOwnerMessageInput {
	messageId: string;
	seq: number;
	text: string;
	inputEventId?: string;
	/** Entry surface provenance, e.g. "panel" | "api.answer" | "chat". */
	source?: string;
	/** Thread seq the answer was written against (A.5 expectedThreadSeq). */
	expectedThreadSeq?: number;
	now: string;
}

export type AppendOwnerReason = "appended" | "duplicate_input" | "stale_answer" | "resolved_locked";

export interface AppendOwnerResult {
	decision: SmartTodoOwnerDecision;
	/** Null when the append was rejected or was an idempotent duplicate. */
	message: SmartTodoThreadEntry | null;
	reason: AppendOwnerReason;
}

/**
 * The single owner entry point (6.4). Appends the owner text verbatim,
 * never truncating it. Purely appends: status is unchanged (the thread
 * judge classifies the reply); no authorization is created here and the
 * decision is never resolved directly by an owner append.
 *
 * Conflicts (A.5 跨问题错答防护):
 * - duplicate messageId/inputEventId -> idempotent no-op;
 * - answer bound to an older thread state (expectedThreadSeq < current
 *   decision seq) -> stale_answer conflict, decision unchanged;
 * - anything appended to a resolved decision -> resolved_locked (an old
 *   question re-delivered or a late answer never reopens it).
 */
export function appendOwnerMessage(decision: SmartTodoOwnerDecision, input: AppendOwnerMessageInput): AppendOwnerResult {
	if (input.messageId.trim() === "") throw new TypeError("owner messageId required");
	if (input.text.trim() === "") throw new TypeError("owner text required");
	if (input.now.trim() === "") throw new TypeError("owner timestamp required");
	if (input.seq <= decision.seq) throw new TypeError(`owner message seq ${input.seq} must be greater than decision seq ${decision.seq}`);

	if (bindingSeen(decision, input)) {
		return { decision, message: null, reason: "duplicate_input" };
	}
	if (!decisionOpen(decision)) {
		return { decision, message: null, reason: "resolved_locked" };
	}
	if (input.expectedThreadSeq !== undefined && input.expectedThreadSeq < decision.seq) {
		return { decision, message: null, reason: "stale_answer" };
	}
	const message = threadEntry(input.seq, "owner", input.text, input.now, {
		messageId: input.messageId,
		source: "owner",
		via: input.source,
		inputEventId: input.inputEventId,
		expectedThreadSeq: input.expectedThreadSeq,
	});
	return {
		decision: { ...decision, thread: [...decision.thread, message], seq: input.seq },
		message,
		reason: "appended",
	};
}

function appendRoleMessage(
	decision: SmartTodoOwnerDecision,
	input: { messageId: string; seq: number; text: string; evidence?: string; now: string; via?: string; authorizationId?: string },
	role: "judge" | "agent",
	source: ThreadEntrySource,
): SmartTodoOwnerDecision {
	if (input.messageId.trim() === "") throw new TypeError("messageId required");
	if (input.text.trim() === "" && (input.evidence ?? "").trim() === "") throw new TypeError("machine thread message needs text or evidence");
	if (input.now.trim() === "") throw new TypeError("timestamp required");
	if (input.seq <= decision.seq) throw new TypeError(`thread message seq ${input.seq} must be greater than decision seq ${decision.seq}`);
	if (decision.thread.some((m) => (m as SmartTodoThreadEntry).messageId === input.messageId)) throw new TypeError(`duplicate thread messageId ${input.messageId}`);
	const message = threadEntry(input.seq, role, input.text, input.now, {
		messageId: input.messageId,
		source,
		via: input.via,
		evidence: input.evidence,
		authorizationId: input.authorizationId,
	});
	return { ...decision, thread: [...decision.thread, message], seq: input.seq };
}

/**
 * Thread-judge note. Factual evidence and status only: it never changes
 * decision status, never resolves, never creates an authorization and is
 * never an owner answer (createOwnerAuthorization and resolveDecision
 * reject judge-sourced owner claims by construction).
 */
export function appendJudgeThreadMessage(
	decision: SmartTodoOwnerDecision,
	input: { messageId: string; seq: number; text: string; evidence?: string; now: string; authorizationId?: string },
): SmartTodoOwnerDecision {
	return appendRoleMessage(decision, input, "judge", "judge");
}

/** Agent-side work report. Never changes status; the judge classifies. */
export function appendAgentThreadMessage(
	decision: SmartTodoOwnerDecision,
	input: { messageId: string; seq: number; text: string; evidence?: string; now: string },
): SmartTodoOwnerDecision {
	return appendRoleMessage(decision, input, "agent", "agent");
}

/** Plugin-machinery note (status changes, authorization records). Stored
 *  as role "agent" with source "system" to stay protocol-compatible;
 *  never changes status. */
export function appendSystemThreadMessage(
	decision: SmartTodoOwnerDecision,
	input: { messageId: string; seq: number; text: string; evidence?: string; now: string; authorizationId?: string },
): SmartTodoOwnerDecision {
	return appendRoleMessage(decision, input, "agent", "system");
}

// ---------------------------------------------------------------------------
// Authorization (6.2, A.5 授权事实)
// ---------------------------------------------------------------------------

export interface OwnerSourceMessage {
	role: "owner";
	messageId: string;
	inputEventId?: string;
	seq: number;
	text: string;
}

export interface CreateAuthorizationOptions {
	id: string;
	/** The one bounded action, e.g. "release_approval". Defaults to
	 *  scope[0]: a single owner message authorizes exactly one action. */
	action?: string;
	/** goal/node/requirement/resource the authorization targets. */
	target?: string;
	version?: number;
}

/**
 * Record an OwnerAuthorization from a REAL owner thread message. Judge-
 * or agent-sourced entries are rejected at the type and runtime level.
 * Authorization only exists for applied input: an owner message without
 * an inputEventId cannot authorize (A.5 input lifecycle). Scope entries
 * are exact action tokens; matching is exact, never prefix-based.
 */
export function createOwnerAuthorization(ownerMessage: OwnerSourceMessage, scope: readonly string[], options: CreateAuthorizationOptions): OwnerAuthorization {
	if (ownerMessage.role !== "owner") throw new TypeError("authorization source must be an owner message");
	if (ownerMessage.messageId.trim() === "") throw new TypeError("owner messageId required");
	if (ownerMessage.text.trim() === "") throw new TypeError("owner message text required");
	if ((ownerMessage.inputEventId ?? "").trim() === "") throw new TypeError("authorization requires the applied inputEventId of the owner message");
	if (scope.length === 0 || scope.some((s) => s.trim() === "")) throw new TypeError("authorization needs a non-empty exact scope");
	if (options.id.trim() === "") throw new TypeError("authorization id required");
	return {
		id: options.id,
		ownerMessageId: ownerMessage.messageId,
		inputEventId: ownerMessage.inputEventId ?? "",
		action: options.action ?? scope[0],
		target: options.target ?? "",
		scope: [...scope],
		grantedAtSeq: ownerMessage.seq,
		version: options.version ?? 1,
		status: "active",
		source: "owner",
	};
}

/** Exact-match only: a permission covers an action when the action equals
 *  the authorized action or one scope token. No prefixes, no substrings:
 *  a screenshot permission never covers a release/code/PR action. */
export function authorizationCovers(auth: OwnerAuthorization, action: string): boolean {
	return auth.action === action || auth.scope.includes(action);
}

export function revokeAuthorization(auth: OwnerAuthorization, input: { revokedBy: string }): OwnerAuthorization {
	if (input.revokedBy.trim() === "") throw new TypeError("revocation must reference the owner message id that revoked it");
	return { ...auth, status: "revoked", revokedBy: input.revokedBy };
}

export function expireAuthorization(auth: OwnerAuthorization): OwnerAuthorization {
	return { ...auth, status: "expired" };
}

// ---------------------------------------------------------------------------
// Resolution (6.1, 6.4: resolved only when the resolutionType allows)
// ---------------------------------------------------------------------------

export interface ResolveDecisionInput {
	resolutionType: ResolutionType;
	resolution: { by: "owner" | "judge"; text: string; reasoning: string };
	/** objective_evidence: non-empty agent evidence. */
	evidence?: string;
	/** Owner-backed resolutions: the owner thread message id cited. */
	sourceOwnerMessageId?: string;
	/** explicit_authorization: an OwnerAuthorization id. */
	authorizationId?: string;
	/** The concrete action being authorized (exact match against the
	 *  authorization's action/scope — never a prefix). Required for
	 *  explicit_authorization: an absent action never matches. */
	action?: string;
	/** Exact target the authorization must be bound to. When the decision
	 *  carries a requirement/node binding, the authorization target must
	 *  match that binding canonically (bare id, `node:<id>`,
	 *  `requirement:<id>` or the decision id). */
	target?: string;
	/** Required for explicit_authorization: the authorization must be
	 *  active, exactly scoped, and bound to sourceOwnerMessageId. */
	authorizations?: readonly OwnerAuthorization[];
	seq: number;
	now: string;
}

function findOwnerMessage(decision: SmartTodoOwnerDecision, messageId: string): SmartTodoThreadEntry | undefined {
	const message = findThreadMessage(decision, messageId);
	return message !== undefined && message.role === "owner" ? message : undefined;
}

function validateResolution(decision: SmartTodoOwnerDecision, input: ResolveDecisionInput): void {
	if (input.resolutionType !== decision.resolutionType) {
		throw new TypeError(`resolutionType ${input.resolutionType} does not match decision ${decision.id} (${decision.resolutionType})`);
	}
	if (input.resolution.text.trim() === "" || input.resolution.reasoning.trim() === "") throw new TypeError("resolution text and reasoning required");
	if (input.seq <= decision.seq) throw new TypeError(`resolution seq ${input.seq} must be greater than decision seq ${decision.seq}`);
	switch (input.resolutionType) {
		case "objective_evidence": {
			if ((input.evidence ?? "").trim() === "") throw new TypeError("objective_evidence requires non-empty agent evidence; an owner or judge statement alone never resolves it");
			break;
		}
		case "explicit_authorization": {
			const ownerId = input.sourceOwnerMessageId ?? "";
			if (ownerId.trim() === "" || findOwnerMessage(decision, ownerId) === undefined) {
				throw new TypeError("explicit_authorization requires a source owner message present in the thread");
			}
			const authId = input.authorizationId ?? "";
			if (authId.trim() === "") throw new TypeError("explicit_authorization requires an OwnerAuthorization id");
			// A bare id is not an authorization: the store must be checked
			// with the shared predicate (A.5), so a vague reply that never
			// produced a record cannot unlock approval.
			if (input.authorizations === undefined) {
				throw new TypeError("explicit_authorization requires the authorization store to validate the authorization");
			}
			if ((input.action ?? "").trim() === "") {
				throw new TypeError("explicit_authorization requires an exact action (absent action never matches)");
			}
			const auth = input.authorizations.find((a) => a.id === authId);
			if (!auth || !authorizationActive([...input.authorizations], authId, input.action)) {
				throw new TypeError("explicit_authorization authorization is not active (revoked, expired, judge-sourced or out of scope)");
			}
			if (input.target !== undefined && input.target.trim() !== "" && input.target !== auth.target) {
				throw new TypeError("explicit_authorization target does not match the authorization target exactly");
			}
			// A decision bound to a requirement/node may only be released by
			// an authorization targeting exactly that requirement/node.
			if (decision.requirementId || decision.nodeId) {
				const canonical = new Set([
					decision.id,
					...(decision.requirementId ? [decision.requirementId, `requirement:${decision.requirementId}`] : []),
					...(decision.nodeId ? [decision.nodeId, `node:${decision.nodeId}`] : []),
				]);
				if (!canonical.has(auth.target)) {
					throw new TypeError(`explicit_authorization target ${auth.target || "(empty)"} does not match decision binding ${[...canonical].join(" / ")}`);
				}
			}
			if (auth.ownerMessageId !== ownerId) {
				throw new TypeError("authorization is not bound to the cited owner message");
			}
			break;
		}
		case "owner_action": {
			const ownerId = input.sourceOwnerMessageId ?? "";
			if (ownerId.trim() === "" || findOwnerMessage(decision, ownerId) === undefined) {
				throw new TypeError("owner_action requires the owner confirmation message present in the thread; a judge statement never confirms an owner action");
			}
			break;
		}
		case "subjective_judgement": {
			const ownerId = input.sourceOwnerMessageId ?? "";
			const message = ownerId.trim() === "" ? undefined : findOwnerMessage(decision, ownerId);
			if (message === undefined || message.text.trim() === "") {
				throw new TypeError("subjective_judgement requires the owner statement present in the thread");
			}
			break;
		}
	}
}

/**
 * Authoritative resolve. `by: "judge"` is allowed only where a judge can
 * legitimately conclude: objective_evidence (with evidence) and
 * explicit_authorization (detecting an owner authorization). Judge-
 * sourced owner_action / subjective_judgement resolutions are illegal.
 */
export function resolveDecision(decision: SmartTodoOwnerDecision, input: ResolveDecisionInput): SmartTodoOwnerDecision {
	if (!decisionOpen(decision)) throw new TypeError(`decision ${decision.id} is already resolved; never reopen`);
	validateResolution(decision, input);
	const resolved: SmartTodoOwnerDecision = {
		...decision,
		status: "resolved",
		resolution: { by: input.resolution.by, text: input.resolution.text, reasoning: input.resolution.reasoning, seq: input.seq },
		seq: input.seq,
	};
	const note = threadEntry(input.seq, "agent", `resolved(${input.resolutionType}) by ${input.resolution.by}: ${input.resolution.text}`, input.now, {
		messageId: `${decision.id}-resolved-${input.seq}`,
		source: "system",
		evidence: input.evidence,
		authorizationId: input.authorizationId,
	});
	return { ...resolved, thread: [...resolved.thread, note] };
}

// ---------------------------------------------------------------------------
// Thread judge trigger and output mapping (6.4, section 9)
// ---------------------------------------------------------------------------

export interface ThreadJudgeTriggerEvent {
	kind: "owner_message" | "judge_output" | "agent_report";
	/** Input lifecycle state; undefined counts as applied. */
	state?: "queued" | "applied" | "withdrawn";
	inputEventId?: string;
	messageId?: string;
}

/**
 * Trigger the thread judge when a NEW owner message lands on an open
 * decision: waiting_owner (the reply must be classified) or waiting_agent
 * (owner info arrived while agent work is pending). Queued or withdrawn
 * inputs never trigger (A.5); resolved decisions never retrigger (a
 * re-delivered old question never reopens them); the judge's own outputs
 * do not trigger the judge again.
 */
export function shouldTriggerThreadJudge(decision: SmartTodoOwnerDecision, event: ThreadJudgeTriggerEvent): boolean {
	if (event.kind !== "owner_message") return false;
	if (event.state === "queued" || event.state === "withdrawn") return false;
	if (!decisionOpen(decision)) return false;
	if (!bindingSeen(decision, event)) return true;
	// Seen binding: fresh only when it is the newest entry — the message
	// this very event just applied. The same binding on an older entry is
	// a replayed input and never retriggers the judge.
	const newest = decision.thread.at(-1) as SmartTodoThreadEntry | undefined;
	if (newest === undefined) return false;
	if (event.messageId !== undefined && newest.messageId === event.messageId) return true;
	return event.inputEventId !== undefined && newest.inputEventId === event.inputEventId;
}

export type ThreadJudgeOutput =
	| { type: "satisfied"; text: string; reasoning: string; evidence?: string; sourceOwnerMessageId?: string; authorizationId?: string; action?: string; target?: string }
	| { type: "resolved"; text: string; reasoning: string; evidence?: string; sourceOwnerMessageId?: string; authorizationId?: string; action?: string; target?: string }
	| { type: "needs_agent"; text: string; reasoning: string; evidence?: string; nodeId?: string; taskId?: string }
	| { type: "needs_owner"; text: string; reasoning: string }
	| { type: "authorization"; text: string; reasoning: string; authorizationId: string };

/**
 * Map a thread-judge output onto the decision without letting the judge
 * answer for the owner:
 * - satisfied/resolved resolve ONLY with the backing the resolutionType
 *   demands (objective_evidence: evidence; explicit_authorization: an
 *   authorization id bound to a thread owner message; owner_action /
 *   subjective_judgement: an owner message already in the thread).
 *   Without backing the output degrades safely: missing evidence becomes
 *   agent work, missing owner backing becomes an owner follow-up.
 * - needs_agent -> waiting_agent; needs_owner -> waiting_owner
 *   (same thread, no new dN); authorization -> judge note only, the
 *   reducer still resolves through explicit_authorization.
 * - A resolved decision is returned unchanged.
 */
export function applyThreadJudgeOutput(
	decision: SmartTodoOwnerDecision,
	output: ThreadJudgeOutput,
	seq: number,
	now: string,
	authorizations?: readonly OwnerAuthorization[],
): SmartTodoOwnerDecision {
	if (!decisionOpen(decision)) return decision;
	if (seq <= decision.seq) throw new TypeError(`judge output seq ${seq} must be greater than decision seq ${decision.seq}`);
	const judgeMessageId = `${decision.id}-judge-${seq}`;
	const appendJudge = (text: string, evidence?: string, authorizationId?: string): SmartTodoOwnerDecision =>
		appendJudgeThreadMessage(decision, { messageId: judgeMessageId, seq, text, evidence, now, authorizationId });

	switch (output.type) {
		case "satisfied":
		case "resolved": {
			const resolution = { by: "judge" as const, text: output.text, reasoning: output.reasoning };
			const candidate: ResolveDecisionInput = {
				resolutionType: decision.resolutionType,
				resolution,
				evidence: output.evidence,
				sourceOwnerMessageId: output.sourceOwnerMessageId,
				authorizationId: output.authorizationId,
				action: output.action,
				target: output.target ?? (decision.requirementId ? `requirement:${decision.requirementId}` : decision.nodeId ? `node:${decision.nodeId}` : undefined),
				authorizations,
				seq,
				now,
			};
			try {
				return resolveDecision(decision, candidate);
			} catch {
				// Degrade: never let an unbacked judge verdict resolve.
				const needsOwner = decision.resolutionType === "explicit_authorization" || decision.resolutionType === "owner_action" || decision.resolutionType === "subjective_judgement";
				const degraded = appendJudge(`judge claimed ${output.type} without valid backing: ${output.reasoning}`);
				return ensureStatus(degraded, needsOwner ? "waiting_owner" : "waiting_agent");
			}
		}
		case "needs_agent": {
			// Persist the concrete follow-up the agent must do, not the
			// judge's reasoning about it (10): the thread must stay actionable.
			const followUp = output.text.trim() ? output.text : output.reasoning;
			const next = appendJudge(`needs_agent: ${followUp}${output.reasoning && output.reasoning !== output.text ? ` (${output.reasoning})` : ""}`, output.evidence);
			return ensureStatus(next, "waiting_agent");
		}
		case "needs_owner": {
			const next = appendJudge(`needs_owner: ${output.reasoning}`);
			return ensureStatus(next, "waiting_owner");
		}
		case "authorization": {
			// Judge detected (never granted) an authorization: record it,
			// keep waiting_owner; resolution flows through explicit_authorization.
			return appendJudge(`authorization detected: ${output.reasoning}`, undefined, output.authorizationId);
		}
	}
}

// ---------------------------------------------------------------------------
// Obligation preservation (6.3 questions migration, 6.5 v26, case 6)
// ---------------------------------------------------------------------------

export type ObligationKind = "approval" | "confirmation" | "evidence" | "screenshot" | "agent_work" | "answer";

export interface OwnerObligation {
	key: string;
	kind: ObligationKind;
	decisionId?: string;
	description: string;
}

export interface ObligationClaim {
	/** Obligation key addressed; when omitted the claim satisfies the
	 *  first still-open obligation of the same kind. */
	key?: string;
	satisfies: ObligationKind;
	by: "owner" | "agent" | "judge";
	messageId?: string;
	authorizationId?: string;
	/** Exact action/target the claim must be bound to (when supplied). */
	action?: string;
	target?: string;
	evidence?: string;
	/** Thread seq of the evidence/agent claim. Evidence pre-dating a
	 *  later owner counter-report is refuted (d7: the earlier HTTP-200
	 *  claim does not survive "VNC 里面是空的"). */
	seq?: number;
}

/** True when an owner counter-report on the thread postdates the claim. */
function refutedByLaterOwnerReport(decision: SmartTodoOwnerDecision, claim: ObligationClaim): boolean {
	const claimSeq = claim.seq;
	if (claimSeq === undefined) return false;
	return decision.thread.some((m) => m.role === "owner" && m.seq > claimSeq);
}

export interface ObligationSplit {
	satisfied: string[];
	open: OwnerObligation[];
}

function claimSatisfies(decision: SmartTodoOwnerDecision, claim: ObligationClaim, authorizations: readonly OwnerAuthorization[] | undefined): boolean {
	// Kinds match exactly: delivering a screenshot can never satisfy
	// approval, and a judge claim never satisfies an owner obligation.
	if ((claim.satisfies === "approval" || claim.satisfies === "confirmation") && claim.by === "judge") return false;
	switch (claim.satisfies) {
		case "approval": {
			// Approval is never satisfied by a bare owner message: it
			// needs an OwnerAuthorization (exact scope, owner-sourced,
			// active). An ambiguous or rejected reply therefore never
			// unlocks approval (A.5 / acceptance 6).
			const authId = claim.authorizationId ?? "";
			if (authId === "") return false;
			if (authorizations !== undefined) {
				const auth = authorizations.find((a) => a.id === authId);
				if (!auth || !authorizationActive([...authorizations], authId, claim.action)) return false;
				if (claim.action !== undefined && claim.action !== "" && claim.action !== auth.action && !auth.scope.includes(claim.action)) return false;
				if (claim.target !== undefined && claim.target !== "" && claim.target !== auth.target) return false;
				const source = findThreadMessage(decision, auth.ownerMessageId);
				if (source === undefined || source.role !== "owner") return false;
			}
			return true;
		}
		case "confirmation":
		case "answer": {
			if (claim.by !== "owner" || (claim.messageId ?? "").trim() === "") return false;
			return findOwnerMessage(decision, claim.messageId ?? "") !== undefined;
		}
		case "evidence": {
			if ((claim.evidence ?? "").trim() === "") return false;
			if (refutedByLaterOwnerReport(decision, claim)) return false;
			return claim.by === "agent" || claim.by === "owner";
		}
		case "screenshot": {
			if ((claim.evidence ?? "").trim() === "") return false;
			return !refutedByLaterOwnerReport(decision, claim);
		}
		case "agent_work": {
			return claim.by === "agent";
		}
	}
}

/**
 * Mixed verdict / obligation preservation (6.3, 6.5 v26, acceptance 6).
 * When a reply resolves one obligation but introduces or leaves others,
 * EVERY remaining obligation is returned open — nothing is dropped, and
 * the first/most-convenient item is not preferred. Matching is exact by
 * kind (optionally by key) and conservative: an ambiguous or
 * mis-provenanced claim keeps its obligation open.
 */
export function splitObligations(
	decision: SmartTodoOwnerDecision,
	obligations: readonly OwnerObligation[],
	claims: readonly ObligationClaim[],
	authorizations?: readonly OwnerAuthorization[],
): ObligationSplit {
	const used = new Set<number>();
	const satisfied: string[] = [];
	const open: OwnerObligation[] = [];
	for (const obligation of obligations) {
		let satisfiedBy = -1;
		for (let i = 0; i < claims.length; i++) {
			if (used.has(i)) continue;
			const claim = claims[i];
			if (claim.key !== undefined && claim.key !== obligation.key) continue;
			if (claim.satisfies !== obligation.kind) continue;
			if (claimSatisfies(decision, claim, authorizations)) {
				satisfiedBy = i;
				break;
			}
		}
		if (satisfiedBy >= 0) {
			used.add(satisfiedBy);
			satisfied.push(obligation.key);
		} else {
			open.push(obligation);
		}
	}
	return { satisfied, open };
}

/** The unaddressed half of splitObligations. */
export function unresolvedObligations(
	decision: SmartTodoOwnerDecision,
	obligations: readonly OwnerObligation[],
	claims: readonly ObligationClaim[],
	authorizations?: readonly OwnerAuthorization[],
): OwnerObligation[] {
	return splitObligations(decision, obligations, claims, authorizations).open;
}
