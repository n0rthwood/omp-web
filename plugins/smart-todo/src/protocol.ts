/**
 * Smart TODO v2 protocol freeze (design doc v3, sections 3, 4.1, 5.1, 6.1,
 * 7.2, 8.1 and Appendix A.1-A.7).
 *
 * Pure module: no I/O, no SDK imports, no Date.now / randomness inside.
 * Callers pass `now`, `seq` and ids explicitly so every predicate is
 * deterministic and replayable from the event log.
 */

// ---------------------------------------------------------------------------
// 1. Versions and identity (3.1)
// ---------------------------------------------------------------------------

export interface SmartTodoIdentity {
	sessionId: string;
	branchId: string;
	goalId: string;
	eventId: string;
}

export interface SmartTodoVersions {
	inputSeq: number;
	inputWatermark: number;
	businessVersion: number;
	goalVersion: number;
	requirementVersion: number;
	evidenceVersion: number;
	threadVersion: number;
	controlVersion: number;
	completionVersion: number;
	projectionVersion: number;
	goalDraftVersion: number;
}

export function emptyVersions(): SmartTodoVersions {
	return {
		inputSeq: 0,
		inputWatermark: 0,
		businessVersion: 0,
		goalVersion: 0,
		requirementVersion: 0,
		evidenceVersion: 0,
		threadVersion: 0,
		controlVersion: 0,
		completionVersion: 0,
		projectionVersion: 0,
		goalDraftVersion: 0,
	};
}

/** Version counters a business event may bump. Ordering counters
 *  (inputSeq/inputWatermark/projectionVersion) are not business versions. */
export type BumpableVersionKey =
	| "businessVersion"
	| "goalVersion"
	| "requirementVersion"
	| "evidenceVersion"
	| "threadVersion"
	| "controlVersion"
	| "completionVersion"
	| "goalDraftVersion";

export function bumpVersion(v: SmartTodoVersions, key: BumpableVersionKey): SmartTodoVersions {
	switch (key) {
		case "businessVersion":
		case "goalVersion":
		case "requirementVersion":
		case "evidenceVersion":
		case "threadVersion":
		case "controlVersion":
		case "completionVersion":
		case "goalDraftVersion":
			return { ...v, [key]: v[key] + 1 };
		default:
			throw new TypeError(`not a bumpable version: ${String(key)}`);
	}
}

// ---------------------------------------------------------------------------
// 2. Vision (3.2)
// ---------------------------------------------------------------------------

export interface SmartTodoVision {
	original: string;
	successCriteria: string[];
	constraints: string[];
	ownerMessages: { seq: number; text: string; quote?: string }[];
	updatedSeq: number;
}

// ---------------------------------------------------------------------------
// 3. Requirement verification (3.3, A.2)
// ---------------------------------------------------------------------------

export type RequirementKind =
	| "deliverable"
	| "test_conclusion"
	| "product_property"
	| "method_compliance"
	| "authorization"
	| "subjective";

export type RequirementVerificationStatus = "unverified" | "verified" | "failed" | "waived" | "inconclusive";

export interface RequirementWaiver {
	sourceOwnerMessageId: string;
	action: string;
	scope: string[];
	version: number;
	/** Per-requirement subject revision the waiver was granted against.
	 *  A waiver is valid only while the requirement's subject revision
	 *  is unchanged; any restatement of the requirement clears it. */
	subjectRevision?: number;
}

export interface RequirementVerification {
	requirementId: string;
	requirementVersion: number;
	kind: RequirementKind;
	status: RequirementVerificationStatus;
	evidenceRefs: { id: string; kind: "report" | "verdict" | "owner_message" | "artifact"; locator: string }[];
	counterEvidenceRefs: string[];
	verifiedBy: "judge" | "owner" | "evidence";
	verifiedAt: string;
	validForGoalVersion: number;
	validForEvidenceVersion: number;
	note?: string;
	waiver?: RequirementWaiver;
	// Temporary-deliverable validity (VNC-style). Presence of expiresAt
	// makes the record time-sensitive; see goalVerification.
	issuedAt?: string;
	expiresAt?: string;
	endpoint?: string;
	profile?: string;
	availability?: string;
}

export interface RequirementForVerification {
	requirementId: string;
	kind: RequirementKind;
	requirementVersion: number;
	subjectRevision?: number;
	waiver?: RequirementWaiver;
}

export interface GoalVerificationInput {
	requirements: RequirementForVerification[];
	verifications: RequirementVerification[];
	goalVersion: number;
	evidenceVersion: number;
	/** Count of `met` claims not yet backed by a verification record. */
	unverifiedClaims?: number;
	/** Requirement ids the current check pass actually examined. When
	 *  omitted every due requirement is assumed checked. */
	checkedRequirementIds?: string[];
	/** Single-pass check cap (design: 24). Beyond it, pagination must cover
	 *  the remainder; unchecked items stay uncovered, never not_in_scope. */
	pageSize?: number;
	timeoutRequirementIds?: string[];
	inProgressRequirementIds?: string[];
	/** Expiry handling for temporary deliverables: "active" scope reopens,
	 *  "paused"/"forbidden" only records the expiry. Default "active". */
	expiredScope?: "active" | "paused" | "forbidden";
	/** ISO timestamp the expiry is judged against (pure: never Date.now()). */
	now?: string;
}

export interface GoalVerificationCoverage {
	due: number;
	checked: number;
	uncovered: number;
	failed: number;
	timeout: number;
	inProgress: number;
	notApplicable: number;
	uncoveredReason?: "no_open_items" | "scope_not_selected" | "decomposition_pending" | "cap_truncated" | "unknown";
}

export interface GoalVerificationResult {
	state: "uninitialized" | "evaluating" | "open" | "satisfied" | "blocked" | "inconclusive";
	missing: string[];
	counterEvidence: string[];
	evidence: string[];
	failedTests: { requirementId: string; detail: string; kind: RequirementKind }[];
	unverifiedClaims: string[];
	coverage: GoalVerificationCoverage;
}

export const MAX_REQUIREMENT_CHECKS_PER_PAGE = 24;

function isValidWaiver(waiver: RequirementWaiver | undefined, subjectRevision?: number): waiver is RequirementWaiver {
	if (!waiver || waiver.sourceOwnerMessageId.trim() === "" || waiver.action.trim() === "" || waiver.scope.length === 0) return false;
	if (!Number.isInteger(waiver.version) || waiver.version < 1) return false;
	// Bind to the per-requirement subject revision, never to the waiver's
	// own version (self-validating) or the global requirementVersion.
	if (waiver.subjectRevision !== undefined) {
		return subjectRevision !== undefined && waiver.subjectRevision === subjectRevision;
	}
	return true;
}

function isCurrent(verification: RequirementVerification, req: RequirementForVerification, goalVersion: number, evidenceVersion: number): boolean {
	return (
		verification.requirementId === req.requirementId &&
		verification.requirementVersion === req.requirementVersion &&
		verification.validForGoalVersion === goalVersion &&
		verification.validForEvidenceVersion === evidenceVersion
	);
}

function isExpired(verification: RequirementVerification, now: string | undefined): boolean {
	return !!verification.expiresAt && !!now && now > verification.expiresAt;
}

/**
 * Strict goal-verification predicate (A.2). Satisfied only when the ledger
 * is non-empty, every non-waived requirement has a current `verified`
 * record, there are no failed/unverified/inconclusive non-waived items, no
 * unverified `met` claims, and coverage spans all due requirements
 * (pagination beyond the page cap must be complete).
 */
export function goalVerification(input: GoalVerificationInput): GoalVerificationResult {
	const pageSize = input.pageSize ?? MAX_REQUIREMENT_CHECKS_PER_PAGE;
	const unverifiedClaimCount = input.unverifiedClaims ?? 0;
	const checkedSet = input.checkedRequirementIds ? new Set(input.checkedRequirementIds) : undefined;
	const expiredScope = input.expiredScope ?? "active";

	const missing: string[] = [];
	const counterEvidence: string[] = [];
	const evidence: string[] = [];
	const failedTests: GoalVerificationResult["failedTests"] = [];
	const unverifiedClaims: string[] = [];
	for (let i = 0; i < unverifiedClaimCount; i++) unverifiedClaims.push(`unverified-claim:${i + 1}`);

	if (input.requirements.length === 0) {
		return {
			state: "uninitialized",
			missing,
			counterEvidence,
			evidence,
			failedTests,
			unverifiedClaims,
			coverage: {
				due: 0, checked: 0, uncovered: 0, failed: 0,
				timeout: input.timeoutRequirementIds?.length ?? 0,
				inProgress: input.inProgressRequirementIds?.length ?? 0,
				notApplicable: 0, uncoveredReason: "no_open_items",
			},
		};
	}

	const due: RequirementForVerification[] = [];
	let notApplicable = 0;
	for (const req of input.requirements) {
		if (isValidWaiver(req.waiver, req.subjectRevision)) {
			notApplicable++;
			continue;
		}
		// A `waived` verification without an owner-sourced waiver does not
		// waive: judges cannot waive, and an owner waiver must be recorded
		// on the requirement itself.
		due.push(req);
	}

	let checked = 0;
	let failed = 0;
	let hasInconclusive = false;
	let hasExpiredRecordedOnly = false;
	const uncovered: string[] = [];

	for (const req of due) {
		const records = input.verifications.filter((v) => v.requirementId === req.requirementId);
		if (records.length > 0) checked++;
		if (checkedSet && !checkedSet.has(req.requirementId)) uncovered.push(req.requirementId);

		const current = records.find((v) => isCurrent(v, req, input.goalVersion, input.evidenceVersion));
		if (!current) {
			// Stale (wrong goal/evidence/requirement version) or absent:
			// never satisfies, never silently passes.
			missing.push(req.requirementId);
			continue;
		}
		if (isExpired(current, input.now)) {
			if (expiredScope === "active") {
				missing.push(req.requirementId);
			} else {
				// Paused/forbidden: record only, do not auto-reopen.
				hasExpiredRecordedOnly = true;
				evidence.push(`expired-recorded:${req.requirementId}`);
			}
			continue;
		}
		switch (current.status) {
			case "verified":
				evidence.push(...current.evidenceRefs.map((r) => r.id));
				break;
			case "failed":
				failed++;
				failedTests.push({ requirementId: req.requirementId, detail: current.note ?? "verification failed", kind: current.kind });
				counterEvidence.push(...current.counterEvidenceRefs);
				break;
			case "unverified":
				missing.push(req.requirementId);
				break;
			case "inconclusive":
				hasInconclusive = true;
				counterEvidence.push(...current.counterEvidenceRefs);
				break;
			case "waived":
				// Waiver arrived via verification only; a judge verdict
				// (or a waiver without owner source) cannot waive.
				if (current.verifiedBy !== "owner" || !isValidWaiver(current.waiver, req.subjectRevision)) {
					missing.push(req.requirementId);
				} else {
					notApplicable++;
				}
				break;
		}
	}

	const timeoutCount = input.timeoutRequirementIds?.length ?? 0;
	const coverage: GoalVerificationCoverage = {
		due: due.length,
		checked,
		uncovered: uncovered.length,
		failed,
		timeout: timeoutCount,
		inProgress: input.inProgressRequirementIds?.length ?? 0,
		notApplicable,
		...(uncovered.length > 0
			? { uncoveredReason: input.requirements.length > pageSize || checkedSet ? ("cap_truncated" as const) : ("unknown" as const) }
			: due.length === 0
				? { uncoveredReason: "no_open_items" as const }
				: {}),
	};

	const uniqueCounter = [...new Set(counterEvidence)];
	const result: GoalVerificationResult = {
		state: "open",
		missing: [...new Set(missing)],
		counterEvidence: uniqueCounter,
		evidence: [...new Set(evidence)],
		failedTests,
		unverifiedClaims,
		coverage,
	};
	if (failed > 0) result.state = "blocked";
	else if (hasInconclusive || timeoutCount > 0) result.state = "inconclusive";
	else if (hasExpiredRecordedOnly) result.state = "evaluating";
	else if (uncovered.length > 0 || result.missing.length > 0 || unverifiedClaimCount > 0) result.state = "open";
	else if (due.length > 0 && failed === 0) result.state = "satisfied";
	return result;
}

export interface NegativeResult {
	result: "PASS" | "FAIL";
	/** Test was complete and method-eligible (test_conclusion). */
	methodValid?: boolean;
	/** The actual execution process was inspected (method_compliance). */
	processVerified?: boolean;
	/** An owner behaviour/verbatim confirmed it (authorization/subjective). */
	ownerConfirmed?: boolean;
}

/** Negative-result table (3.3 / A.2): a FAIL can satisfy a
 *  test_conclusion only when the test itself was complete and
 *  method-eligible; a product_property FAIL never satisfies; a
 *  method_compliance judgement is about the observed process, never
 *  inferred from a product FAIL; authorization/subjective need owner
 *  behaviour, never a judge verdict. */
export function negativeResultSatisfies(kind: RequirementKind, negative: NegativeResult): boolean {
	switch (kind) {
		case "test_conclusion":
			return negative.result === "FAIL" ? negative.methodValid === true : true;
		case "product_property":
		case "deliverable":
			return negative.result === "PASS";
		case "method_compliance":
			return negative.result === "PASS" && negative.processVerified === true;
		case "authorization":
		case "subjective":
			return negative.ownerConfirmed === true;
	}
}

// ---------------------------------------------------------------------------
// 4. Owner thread and permission (6.1, A.5)
// ---------------------------------------------------------------------------

export type OwnerDecisionStatus = "waiting_owner" | "waiting_agent" | "resolved";
export type ResolutionType = "objective_evidence" | "explicit_authorization" | "owner_action" | "subjective_judgement";

export interface SmartTodoThreadMessage {
	seq: number;
	role: "judge" | "owner" | "agent";
	text: string;
	evidence?: string;
	createdAt: string;
}

export interface SmartTodoOwnerDecision {
	id: string;
	intentKey: string;
	question: string;
	why: string;
	options: string[];
	recommendation?: string;
	nodeId?: string;
	requirementId?: string;
	sourceVerdictId?: string;
	whoMustAct: "agent" | "owner";
	resolutionType: ResolutionType;
	status: OwnerDecisionStatus;
	thread: SmartTodoThreadMessage[];
	resolution?: { by: "owner" | "judge"; text: string; reasoning: string; seq: number };
	seq: number;
}

export function intentKeyFor(input: { requirementId?: string; nodeId?: string; reportId?: string; kind: string }): string {
	return `${input.kind}:${input.requirementId ?? ""}:${input.nodeId ?? ""}:${input.reportId ?? ""}`;
}

export function decisionOpen(d: SmartTodoOwnerDecision): boolean {
	return d.status === "waiting_owner" || d.status === "waiting_agent";
}

export function decisionWaitingOwner(d: SmartTodoOwnerDecision): boolean {
	return d.status === "waiting_owner";
}

export function decisionResolved(d: SmartTodoOwnerDecision): boolean {
	return d.status === "resolved" && !!d.resolution;
}

export interface OwnerAuthorization {
	id: string;
	ownerMessageId: string;
	inputEventId: string;
	action: string;
	target: string;
	scope: string[];
	grantedAtSeq: number;
	version: number;
	revokedBy?: string;
	status: "active" | "revoked" | "expired";
	/** Judges may only *detect* an authorization, never be its source. */
	source?: "owner" | "judge";
}

/** Active iff recorded from a real owner message, not revoked/expired,
 *  and (when `action` is given) the action is within the authorized
 *  action or scope. A judge-sourced record is never active. */
export function authorizationActive(authorizations: OwnerAuthorization[], id: string, action?: string): boolean {
	const auth = authorizations.find((a) => a.id === id);
	if (!auth || auth.status !== "active") return false;
	if (auth.source === "judge" || auth.ownerMessageId.trim() === "") return false;
	if (auth.action === undefined || auth.action.trim() === "") return false;
	if (action !== undefined && action !== auth.action && !auth.scope.includes(action)) return false;
	return true;
}

export interface OwnerEvent {
	seq: number;
	sessionId: string;
	branchId: string;
	inputEventId?: string;
	state: "queued" | "applied" | "withdrawn";
	kind?: "message" | "ui";
	text?: string;
	/** Authenticated UI operation that produced a kind:"ui" event
	 *  (goal_start | goal_confirm | goal_cancel | goal_revise | promote
	 *  | off). A UI event is authority only for its own operation. */
	uiOp?: string;
	draftId?: string;
	proposalId?: string;
	draftVersion?: number;
}

/** Operation-specific owner intents (BLOCKER 15): an applied owner event
 *  is authority only for the operation its text actually requests. A
 *  recorded event about something else never authorizes a goal start or
 *  a cancellation, however fresh it is. */
// A start marker alone ("启动服务器") is not a Smart TODO activation:
// the marker must be bound to smart-todo / goal / 目标 scope.
const GOAL_START_INTENT_RE = /(作为\s*goal|goal\s*启动|启动\s*(?:smart|todo)|换个目标|换.*目标|新目标|start.*smart|smart.*goal|把.*(文档|总结|这段|这个).*(作为|当).*(goal|目标))/i;
// Negated start instructions ("不要启动", "别启动", "先不启动", "not start",
// "don't start") are refusals, never start authority. The veto looks at the
// window immediately before the first start marker, so an affirmative
// sentence about a different action cannot launder a negation.
const GOAL_START_NEGATION_RE = /(?:不要|别|先不|暂缓|取消|不|没|未|never|do\s*not|don['’]?t|not)\s*[^，。,;；]{0,4}$/i;
export function isGoalStartIntent(text: string): boolean {
	// Caller-chosen goal text contained in the message is NOT intent:
	// the agent picks goalText, so containment proves nothing about the
	// owner's request (BLOCKER 15). Only an affirmative start marker in
	// the owner's own text counts; authenticated slash/UI events are
	// handled by the caller (kind === "ui"), not here.
	const trimmed = (text ?? "").trim();
	if (!trimmed || /[?？]\s*$/.test(trimmed)) return false;
	const match = GOAL_START_INTENT_RE.exec(trimmed);
	if (!match) return false;
	if (GOAL_START_NEGATION_RE.test(trimmed.slice(0, match.index))) return false;
	if (/(?:不了|不要|不|no|not|never)/i.test(trimmed.slice(match.index + match[0].length, match.index + match[0].length + 4))) return false;
	return true;
}
const CANCEL_INTENT_RE = /(取消|cancel|算了|放弃|不要(这个|继续)|drop\s+(?:the\s+)?(?:draft|plan|goal))/i;
export function isCancelIntent(text: string): boolean {
	const trimmed = (text ?? "").trim();
	if (!trimmed) return false;
	// "不要取消" / "别 cancel" negates the cancellation itself.
	if (/(?:不要|别|先不|不|没|never|do\s*not|don['’]?t)\s*(?:再\s*)?(?:取消|cancel)/i.test(trimmed)) return false;
	return CANCEL_INTENT_RE.test(trimmed);
}

const EXPLICIT_CONFIRM_RE = /(确认|同意.*(计划|方案)|按(这个|此)计划|初始化|confirm(?:ed)?|approve[ds]?\s+(?:the\s+)?plan)/i;
const VAGUE_CONFIRM_RE = /^(好|好的|嗯|行|ok|okay|继续|开始|开始\s*smart\s*todo|go\s*ahead)$/i;
// Negation immediately before a confirm word ("不要确认", "not confirmed",
// "先不确认", "取消确认") makes the statement a refusal, never a confirmation.
const NEGATION_RE = /(不要|不|没|别|先不|暂缓|取消|拒绝|not|no|don['’]?t|never|cancel|decline)\s*$/i;

export function isExplicitConfirmation(event: OwnerEvent): boolean {
	// UI events confirm only when they are the authenticated confirm
	// operation itself; a cancel/revise/start UI event is not a
	// confirmation, however fresh.
	if (event.kind === "ui") return event.uiOp === "goal_confirm" || event.uiOp === "confirm";
	const text = (event.text ?? "").trim();
	if (text === "" || VAGUE_CONFIRM_RE.test(text)) return false;
	// A question is never a confirmation: interrogatives ("需要确认吗？",
	// "是否按这个计划开始？", "Should I confirm?") ask whether to confirm,
	// they do not confirm. Only an affirmative imperative/statement counts.
	if (/[?？]\s*$/.test(text) || /[?？]/.test(text) || /吗\s*$/.test(text)) return false;
	if (/^(是否|是不是|要不要|能不能|可不可以|需要|应该|shall|should|do you want|is it (ok|okay)|confirm\?)/i.test(text)) return false;
	if (/(需要|是否|是不是|要不要|能不能|可不可以|应该|要).{0,14}(确认|同意|初始化|批准|开始|吗)/.test(text) && /吗/.test(text)) return false;
	const match = EXPLICIT_CONFIRM_RE.exec(text);
	if (!match) return false;
	// A confirm word negated in the preceding window is ambiguous/refusal.
	const before = text.slice(0, match.index);
	if (NEGATION_RE.test(before) || /(不要|不|没|别|先不|暂缓|取消|拒绝|not|no|don['’]?t|never|cancel|decline)/i.test(before.slice(-12))) return false;
	// Trailing negation after the confirm word ("确认不了", "confirm not") also negates.
	if (/(不了|不要|不|no|not|never)/i.test(text.slice(match.index + match[0].length, match.index + match[0].length + 6))) return false;
	return true;
}

/**
 * Owner confirmation gate (2A.4 / A.7). Valid only when the proposal was
 * delivered before the owner event on the same authority timeline, the
 * confirmation binds the current proposal/draft/session/branch, the
 * input event was applied (not queued/withdrawn), and the confirmation
 * is explicit. Pending/failed/indeterminate proposals, stale versions,
 * vague replies and withdrawn inputs never confirm.
 */
export function ownerConfirmationValid(
	proposal: SmartTodoGoalProposal,
	confirmation: SmartTodoGoalConfirmation,
	ownerEvent: OwnerEvent,
): boolean {
	if (proposal.deliveryState !== "delivered" || proposal.deliveredSeq === undefined) return false;
	if (ownerEvent.sessionId !== proposal.sessionId || ownerEvent.branchId !== proposal.branchId) return false;
	if (ownerEvent.seq <= proposal.deliveredSeq) return false;
	if (confirmation.proposalId !== proposal.proposalId) return false;
	if (confirmation.draftId !== proposal.draftId || confirmation.draftVersion !== proposal.draftVersion) return false;
	if (confirmation.sessionId !== proposal.sessionId || confirmation.branchId !== proposal.branchId) return false;
	if (confirmation.proposalSeq !== proposal.proposalSeq) return false;
	if (confirmation.deliveredSeq < proposal.deliveredSeq) return false;
	if (typeof confirmation.inputEventId !== "string" || confirmation.inputEventId.trim() === "" || confirmation.inputEventId !== ownerEvent.inputEventId) return false;
	if (!confirmation.ownerMessageId || confirmation.ownerMessageId.trim() === "") return false;
	if (ownerEvent.state !== "applied") return false;
	if (!isExplicitConfirmation(ownerEvent)) return false;
	return true;
}

// ---------------------------------------------------------------------------
// 5. Control and input (7.2, A.5)
// ---------------------------------------------------------------------------

export interface SmartTodoControl {
	mode: "active" | "paused_by_owner" | "scope_uncertain" | "completed";
	setBy: "owner" | "system";
	inputId: string;
	seq: number;
	reason: string;
	allowedActions: string[];
	forbiddenActions: string[];
}

export interface SmartTodoInputEvent {
	eventId: string;
	seq: number;
	text: string;
	state: "queued" | "applied" | "withdrawn";
	messageId?: string;
	arrivedAt: string;
	appliedAt?: string;
}

/** Priority, high to low (5.3). The first matching entry wins. */
export const CONTROL_PRIORITY = [
	"off/--no-start",
	"paused_by_owner",
	"scope_uncertain",
	"plan_mode",
	"abort/user_stop",
	"summaryFailed",
	"completed",
	"auto_continue/reflect/churn",
	"owner_wake",
] as const;

export type ControlPriority = (typeof CONTROL_PRIORITY)[number];

export type InputControlKind = "pause" | "resume" | "scope_uncertain" | "goal" | "none";

export interface InputControlClassification {
	kind: InputControlKind;
	matched?: string;
	reason?: string;
}

const PAUSE_RE = /(停下来|暂停|先停|停一下|停止|叫停|stop|pause|hold on)/i;
const GOAL_START_RE = /(作为\s*goal\s*启动|作为goal启动|启动\s*smart\s*todo.*goal|goal.*启动|把.*(文档|总结|这段|这个).*(作为|当).*(goal|目标).*(启动|开始)|start.*smart[-\s]?todo.*goal|\/smart-todo\s+goal)/i;
const RESUME_RE = /^(继续|继续工作|恢复|resume|continue|go ahead|keep going)$/i;
const ISSUE_AND_FIX_RE = /(issue).*(修|修复|fix)|(修|修复|fix).*(issue)/i;

/**
 * Conservative control classification of raw owner text. Ambiguous scope
 * (e.g. "写到 issue 里面修") is scope_uncertain, never an auto-widened
 * authorization to repair code.
 */
export function classifyInputControl(text: string): InputControlClassification {
	const trimmed = text.trim();
	if (PAUSE_RE.test(trimmed)) return { kind: "pause", matched: trimmed, reason: "explicit stop/pause" };
	if (GOAL_START_RE.test(trimmed)) return { kind: "goal", matched: trimmed, reason: "explicit goal start" };
	if (ISSUE_AND_FIX_RE.test(trimmed)) return { kind: "scope_uncertain", matched: trimmed, reason: "issue filing and repair combined; scope not explicit" };
	if (RESUME_RE.test(trimmed)) return { kind: "resume", matched: trimmed, reason: "explicit resume" };
	return { kind: "none", matched: trimmed };
}

// ---------------------------------------------------------------------------
// 6. Onboarding (2A.1, A.7)
// ---------------------------------------------------------------------------

export type GoalDraftStatus =
	| "draft_grounding" | "draft_clarifying" | "draft_planning" | "draft_review"
	| "draft_publishing" | "draft_proposed" | "draft_confirmed" | "draft_blocked" | "draft_cancelled";

export interface SmartTodoGoalProposal {
	proposalId: string;
	messageId: string;
	sessionId: string;
	branchId: string;
	draftId: string;
	draftVersion: number;
	proposalSeq: number;
	deliveryState: "pending" | "delivered" | "failed" | "indeterminate";
	deliveredSeq?: number;
	deliveredAt?: string;
	text: string;
}

export interface SmartTodoGoalConfirmation {
	confirmationId: string;
	eventId: string;
	ownerMessageId: string;
	inputEventId: string;
	sessionId: string;
	branchId: string;
	draftId: string;
	draftVersion: number;
	proposalId: string;
	proposalSeq: number;
	deliveredSeq: number;
	confirmedAt: string;
}

export interface SmartTodoGoalReview {
	reviewId: string;
	status: "passed" | "changes_requested" | "failed";
	draftId: string;
	draftVersion: number;
	reviewedAt: string;
	note?: string;
	/** Independent reviewer provenance: "judge" only when an independent
	 *  review result was supplied; "agent" marks a self-asserted record. */
	reviewedBy?: "judge" | "agent";
	/** Control/input dependencies the review was bound to at review time. */
	controlVersion?: number;
	inputWatermark?: number;
	/** Independent review evidence (verdict id / judge result id) when supplied. */
	reviewEvidence?: string;
}

export interface SmartTodoGoalDraft {
	draftId: string;
	draftVersion: number;
	goalText: string;
	baseGoalId?: string;
	status: GoalDraftStatus;
	grounding: {
		facts: { claim: string; source: "repo" | "memory" | "web" | "document" | "environment"; locator: string; checkedAt: string }[];
		assumptions: string[];
		unresolved: string[];
	};
	vision: { original: string; successCriteria: string[]; constraints: string[]; nonGoals: string[] };
	plan: {
		phases: { title: string; purpose: string; acceptance: string; tasks?: string[] }[];
		requirements: { text: string; quote?: string; kind?: string }[];
		risks: string[];
	};
	ownerQuestions: { id: string; question: string; why: string; answer?: string; askedAt: string }[];
	proposal?: SmartTodoGoalProposal;
	confirmation?: SmartTodoGoalConfirmation;
	review?: SmartTodoGoalReview;
	createdAt: string;
	updatedAt: string;
}

/** Active onboarding phases: a draft in one of these blocks execution. */
export const ONBOARDING_PHASES: ReadonlySet<GoalDraftStatus> = new Set<GoalDraftStatus>([
	"draft_grounding", "draft_clarifying", "draft_planning", "draft_review",
	"draft_publishing", "draft_proposed", "draft_blocked",
]);

/** Legal draft transitions (5.3 / A.7). `draft_confirmed` is transient:
 *  it exists only inside the atomic confirm+init reducer, so it has no
 *  outgoing draft transitions. Review must precede propose; the only
 *  bypass is the explicit skip `draft_planning -> draft_publishing`.
 *  Cancellation is legal from any draft state. */
export const ONBOARDING_TRANSITIONS: Record<GoalDraftStatus, readonly GoalDraftStatus[]> = {
	draft_grounding: ["draft_clarifying", "draft_planning", "draft_review", "draft_publishing", "draft_blocked", "draft_cancelled"],
	draft_clarifying: ["draft_clarifying", "draft_planning", "draft_blocked", "draft_cancelled"],
	draft_planning: ["draft_review", "draft_publishing", "draft_grounding", "draft_blocked", "draft_cancelled"],
	draft_review: ["draft_publishing", "draft_planning", "draft_blocked", "draft_cancelled"],
	draft_publishing: ["draft_proposed", "draft_publishing", "draft_planning", "draft_cancelled"],
	draft_proposed: ["draft_confirmed", "draft_grounding", "draft_cancelled"],
	draft_confirmed: [],
	draft_blocked: ["draft_clarifying", "draft_planning", "draft_cancelled"],
	draft_cancelled: [],
};

export function canTransitionDraft(from: GoalDraftStatus, to: GoalDraftStatus): boolean {
	return ONBOARDING_TRANSITIONS[from]?.includes(to) ?? false;
}

// ---------------------------------------------------------------------------
// 7. Completion (4.1, A.1)
// ---------------------------------------------------------------------------

export type SummaryState = "none" | "requested" | "waiting_ack" | "acked" | "failed";

export interface SmartTodoCompletion {
	summaryState: SummaryState;
	completionVersion: number;
	completionId?: string;
	attemptId?: string;
	attempts: number;
	summaryMessageId?: string;
	acknowledged: boolean;
	requestedAt?: string;
	runId?: string;
	inputWatermark?: number;
	summaryFailed: boolean;
	/** Delta findings 2+4 (#218): a DURABLE deferred-resend intent. The
	 *  terminated attempt's bounded resend was gated by a blocker and
	 *  left the completion in `requested` WITHOUT an attemptId — a
	 *  restart used to reconstruct no pending attempt and nothing ever
	 *  re-evaluated the resend. The intent survives the restart: it is
	 *  consumed (dispatch when ready, kept when still blocked) at the
	 *  withdrawal re-evaluation, the rebuild reconstruction and every
	 *  blocker-clear point, and cleared when the attempt actually goes
	 *  out (bindOutgoingAttempt) or the completion is invalidated.
	 *  Optional-tolerant: snapshots written before this field carry no
	 *  intent (absent = nothing deferred). */
	deferredResend?: boolean;
}

export const MAX_SUMMARY_ATTEMPTS = 2;

export function readyToSummarize(workClear: boolean | { clear: boolean }, goalVerification: { state: string }): boolean {
	const clear = typeof workClear === "boolean" ? workClear : workClear.clear;
	return clear && goalVerification.state === "satisfied";
}

export type SummaryEvent =
	| { type: "ready"; completionVersion?: number; completionId?: string; now?: string; inputWatermark?: number }
	| { type: "host_accepted"; attemptId: string; runId?: string; inputWatermark?: number }
	| { type: "host_rejected" }
	| { type: "ack"; completionId: string; attemptId: string; runId?: string; summaryMessageId: string }
	| { type: "attempt_terminated" }
	| { type: "completion_invalidated" }
	| { type: "manual_resend" };

/**
 * Mutually exclusive summary sub-state machine (A.1). `summaryFailed`
 * and a pending state can never hold simultaneously: the single
 * `summaryState` field is the only source of truth.
 */
export function advanceSummaryState(current: SmartTodoCompletion, event: SummaryEvent): SmartTodoCompletion {
	switch (event.type) {
		case "ready": {
			if (current.summaryState !== "none") return current;
			return {
				...current,
				summaryState: "requested",
				completionVersion: event.completionVersion ?? current.completionVersion,
				completionId: event.completionId ?? current.completionId,
				requestedAt: event.now ?? current.requestedAt,
				inputWatermark: event.inputWatermark ?? current.inputWatermark,
				summaryFailed: false,
			};
		}
		case "host_accepted": {
			if (current.summaryState !== "requested") return current;
			return { ...current, summaryState: "waiting_ack", attemptId: event.attemptId, runId: event.runId, inputWatermark: event.inputWatermark ?? current.inputWatermark };
		}
		case "host_rejected": {
			if (current.summaryState !== "requested") return current;
			const attempts = current.attempts + 1;
			// Round-3 P1 (#218): the rejected dispatch is dead — the
			// bounded-resend branch drops the attempt identity with it
			// (mirroring attempt_terminated). Retaining it made the
			// deferred-resend intent unreachable (deferredResendIntent
			// requires an absent attemptId) and let a restart re-charge
			// the same rejected attempt against the budget.
			return attempts >= MAX_SUMMARY_ATTEMPTS
				? { ...current, summaryState: "failed", attempts, summaryFailed: true }
				: { ...current, attempts, attemptId: undefined, runId: undefined };
		}
		case "ack": {
			if (current.summaryState !== "waiting_ack") return current;
			if (event.completionId !== current.completionId || event.attemptId !== current.attemptId) return current;
			if (event.runId !== undefined && current.runId !== undefined && event.runId !== current.runId) return current;
			return { ...current, summaryState: "acked", acknowledged: true, summaryMessageId: event.summaryMessageId, summaryFailed: false };
		}
		case "attempt_terminated": {
			if (current.summaryState !== "waiting_ack") return current;
			const attempts = current.attempts + 1;
			return attempts >= MAX_SUMMARY_ATTEMPTS
				? { ...current, summaryState: "failed", attempts, summaryFailed: true }
				: { ...current, summaryState: "requested", attempts, attemptId: undefined, runId: undefined };
		}
		case "completion_invalidated": {
			if (current.summaryState === "none") return current;
			return { ...current, summaryState: "none", acknowledged: false, completionId: undefined, attemptId: undefined, attempts: 0, summaryMessageId: undefined, runId: undefined, summaryFailed: false };
		}
		case "manual_resend": {
			if (current.summaryState !== "failed") return current;
			return { ...current, summaryState: "requested", attempts: 0, summaryFailed: false, attemptId: undefined, runId: undefined };
		}
	}
}

// ---------------------------------------------------------------------------
// 8. Budgets (5.2, A.4)
// ---------------------------------------------------------------------------

export interface AutoAdvanceCycle {
	cycleId: string;
	startedBy: "owner_input" | "goal_change" | "reopen";
	maxAutoWakes: number;
	maxJudgeRetries: number;
	noProgressLimit: number;
	maxJudgeCalls: number;
	maxRejudge: number;
	maxAutoActions: number;
	noProgress: number;
	wakesSent: number;
	judgeRetries: number;
	judgeCalls: number;
	rejudgeCalls: number;
	autoActions: number;
	actionsSent: string[];
}

/**
 * Per-cycle budget defaults (A.4). `maxAutoWakes` cannot bound a pure
 * judge→reconcile→judge loop (no wake is ever sent), so judge work gets
 * its own lines: `maxJudgeCalls` 12 total judge calls, `maxRejudge` 4
 * re-judgements of already-done obligations, and `maxAutoActions` 8
 * non-wake auto actions. `maxJudgeRetries` 2 bounds failed/timeout
 * retries of a single obligation family separately. Only a real owner
 * input or goal change opens a new cycle; internal events never reset
 * any counter (see `nextCycleOnEvent`).
 */
export const DEFAULT_CYCLE_BUDGETS = {
	maxAutoWakes: 8,
	maxJudgeRetries: 2,
	noProgressLimit: 3,
	maxJudgeCalls: 12,
	maxRejudge: 4,
	maxAutoActions: 8,
} as const;

export function cycleExhausted(cycle: AutoAdvanceCycle): boolean {
	return (
		cycle.wakesSent >= cycle.maxAutoWakes ||
		cycle.noProgress >= cycle.noProgressLimit ||
		cycle.judgeRetries >= cycle.maxJudgeRetries ||
		cycle.judgeCalls >= (cycle.maxJudgeCalls ?? DEFAULT_CYCLE_BUDGETS.maxJudgeCalls) ||
		cycle.rejudgeCalls >= (cycle.maxRejudge ?? DEFAULT_CYCLE_BUDGETS.maxRejudge) ||
		cycle.autoActions >= (cycle.maxAutoActions ?? DEFAULT_CYCLE_BUDGETS.maxAutoActions)
	);
}

/** Observable progress snapshot. `evidence` values are conclusions
 *  (version/conclusion hash), not prose: a text rewrite of an existing
 *  evidence record therefore does not register as progress. */
export interface ProgressSnapshot {
	requirementVerifications?: Record<string, string>;
	goalVersion?: number;
	goalText?: string;
	constraints?: string[];
	inputWatermark?: number;
	appliedInputIds?: string[];
	evidence?: Record<string, string>;
	nodeStatuses?: Record<string, string>;
}

/**
 * Real progress only (A.4): requirement verification/status change,
 * goal/constraint change, new applied owner input, new evidence that
 * changes a verification conclusion, or an effective node status
 * change. Verdict paraphrases, evidence rewrites, synonym nodes and
 * audit/UI/reconcile persistence are not progress.
 */
export function isRealProgress(prev: ProgressSnapshot, next: ProgressSnapshot): boolean {
	if (prev.goalVersion !== undefined && next.goalVersion !== undefined && prev.goalVersion !== next.goalVersion) return true;
	if (prev.goalText !== undefined && next.goalText !== undefined && prev.goalText !== next.goalText) return true;
	if (JSON.stringify(prev.constraints ?? []) !== JSON.stringify(next.constraints ?? [])) return true;
	if ((next.inputWatermark ?? 0) > (prev.inputWatermark ?? 0)) return true;
	if (next.appliedInputIds && prev.appliedInputIds) {
		const seen = new Set(prev.appliedInputIds);
		if (next.appliedInputIds.some((id) => !seen.has(id))) return true;
	}
	for (const [id, value] of Object.entries(next.requirementVerifications ?? {})) {
		if (prev.requirementVerifications?.[id] !== value) return true;
	}
	for (const [id, value] of Object.entries(next.evidence ?? {})) {
		if (prev.evidence?.[id] !== value) return true;
	}
	for (const [id, value] of Object.entries(next.nodeStatuses ?? {})) {
		// Only an existing node changing status counts; adding a node
		// (synonym or otherwise) does not.
		if (prev.nodeStatuses?.[id] !== undefined && prev.nodeStatuses[id] !== value) return true;
	}
	return false;
}

export type CycleEventKind = "owner_input" | "goal_change" | "reopen" | "judge_result" | "report" | "reconcile" | "wake";

/**
 * A cycle starts only on a real owner input or a valid goal change.
 * Reopen, rejudgement, restore and counter-evidence never start a new
 * cycle and never reset budget.
 */
export function nextCycleOnEvent(prev: AutoAdvanceCycle | undefined, kind: CycleEventKind, eventId?: string): AutoAdvanceCycle {
	if (kind !== "owner_input" && kind !== "goal_change") return prev as AutoAdvanceCycle;
	return {
		cycleId: eventId ?? `${kind}:${prev?.cycleId ?? "root"}:next`,
		startedBy: kind,
		maxAutoWakes: prev?.maxAutoWakes ?? DEFAULT_CYCLE_BUDGETS.maxAutoWakes,
		maxJudgeRetries: prev?.maxJudgeRetries ?? DEFAULT_CYCLE_BUDGETS.maxJudgeRetries,
		noProgressLimit: prev?.noProgressLimit ?? DEFAULT_CYCLE_BUDGETS.noProgressLimit,
		maxJudgeCalls: prev?.maxJudgeCalls ?? DEFAULT_CYCLE_BUDGETS.maxJudgeCalls,
		maxRejudge: prev?.maxRejudge ?? DEFAULT_CYCLE_BUDGETS.maxRejudge,
		maxAutoActions: prev?.maxAutoActions ?? DEFAULT_CYCLE_BUDGETS.maxAutoActions,
		noProgress: 0,
		wakesSent: 0,
		judgeRetries: 0,
		judgeCalls: 0,
		rejudgeCalls: 0,
		autoActions: 0,
		actionsSent: [],
	};
}

// ---------------------------------------------------------------------------
// 9. Judgement obligations (5.1, A.3)
// ---------------------------------------------------------------------------

export type JudgementKind = "ledger" | "plan" | "triage" | "acceptance" | "stop" | "thread" | "owner_need";

export type JudgementDependency =
	| {
			kind: "draft";
			sessionId: string;
			branchId: string;
			draftId: string;
			draftVersion: number;
			controlVersion: number;
			inputWatermark: number;
	  }
	| {
			kind: "committed";
			sessionId: string;
			branchId: string;
			goalId: string;
			goalVersion: number;
			businessVersion?: number;
			nodeVersion?: number;
			planVersion?: number;
			requirementVersion?: number;
			evidenceVersion?: number;
			threadVersion?: number;
			controlVersion: number;
			completionVersion?: number;
			inputWatermark: number;
	  };

export interface JudgementObligation {
	id: string;
	kind: JudgementKind;
	subjectId: string;
	reportId?: string;
	reportVersion?: number;
	judgementId: string;
	dependencies: JudgementDependency;
	status: "pending" | "running" | "done" | "stale" | "failed" | "timeout";
	attempts: number;
}

/** Current authority values the dependency is checked against. */
export interface ObligationStateView {
	sessionId: string;
	branchId: string;
	draftId?: string;
	draftVersion?: number;
	controlVersion: number;
	inputWatermark: number;
	goalId?: string;
	goalVersion?: number;
	businessVersion?: number;
	nodeVersion?: number;
	planVersion?: number;
	requirementVersion?: number;
	evidenceVersion?: number;
	threadVersion?: number;
	completionVersion?: number;
	reports?: Record<string, number>;
}

const COMMITTED_REQUIRED: Record<JudgementKind, (keyof Extract<JudgementDependency, { kind: "committed" }>)[]> = {
	ledger: ["goalVersion", "requirementVersion", "threadVersion"],
	plan: ["goalVersion", "planVersion"],
	triage: ["goalVersion", "requirementVersion"],
	acceptance: ["goalVersion", "requirementVersion", "evidenceVersion", "threadVersion"],
	stop: ["goalVersion", "requirementVersion", "evidenceVersion", "threadVersion", "completionVersion"],
	thread: ["goalVersion", "threadVersion"],
	owner_need: ["goalVersion", "requirementVersion", "evidenceVersion", "threadVersion"],
};

/**
 * Atomic freshness check (A.3). Only the versions the judgement bound
 * are compared, so an unrelated change (node B completing) does not
 * stale judgement A. A committed dependency must bind its kind's
 * required versions; a missing bound version is stale, not fresh.
 */
export function obligationFresh(obligation: JudgementObligation, state: ObligationStateView): boolean {
	const dep = obligation.dependencies;
	if (dep.sessionId !== state.sessionId || dep.branchId !== state.branchId) return false;
	if (dep.kind === "draft") {
		return (
			dep.draftId === state.draftId &&
			dep.draftVersion === state.draftVersion &&
			dep.controlVersion === state.controlVersion &&
			dep.inputWatermark === state.inputWatermark
		);
	}
	for (const field of COMMITTED_REQUIRED[obligation.kind]) {
		if (dep[field] === undefined) return false;
	}
	if (dep.goalId !== state.goalId || dep.goalVersion !== state.goalVersion) return false;
	if (dep.controlVersion !== state.controlVersion || dep.inputWatermark !== state.inputWatermark) return false;
	for (const field of ["businessVersion", "nodeVersion", "planVersion", "requirementVersion", "evidenceVersion", "threadVersion", "completionVersion"] as const) {
		if (dep[field] !== undefined && dep[field] !== state[field]) return false;
	}
	if (obligation.reportId !== undefined || obligation.reportVersion !== undefined) {
		if (obligation.reportId === undefined || obligation.reportVersion === undefined) return false;
		if (state.reports?.[obligation.reportId] !== obligation.reportVersion) return false;
	}
	return true;
}

export function findingKey(question: string, subject: string): string {
	return `${subject}\0${question.trim().replace(/\s+/g, " ")}`;
}

export interface FindingRecord {
	judgementId: string;
	question: string;
	subject: string;
	status: "provisional" | "final";
	value: string;
}

export type FindingOperation = "add" | "replace" | "revoke";

/** Partial and final share one judgementId and are keyed by
 *  (judgementId, findingKey); operations are add/replace/revoke,
 *  never append-only. */
export function mergeFinding(
	findings: Record<string, FindingRecord>,
	input: { judgementId: string; question: string; subject: string; operation: FindingOperation; status: "provisional" | "final"; value?: string },
): Record<string, FindingRecord> {
	const key = findingKey(input.question, input.subject);
	const next = { ...findings };
	if (input.operation === "revoke") {
		delete next[key];
		return next;
	}
	if (input.operation === "add" && key in next) return next;
	next[key] = { judgementId: input.judgementId, question: input.question, subject: input.subject, status: input.status, value: input.value ?? "" };
	return next;
}

// ---------------------------------------------------------------------------
// 10. Reports (8.1, A.6)
// ---------------------------------------------------------------------------

export interface SmartTodoReportRecord {
	reportId: string;
	nodeId: string;
	dispatchId?: string;
	attemptId?: string;
	sourceAgentId?: string;
	rawText?: string;
	summary?: unknown;
	fullAvailable: boolean;
	previewOnly: boolean;
	unavailable?: string;
	version: number;
	createdAt: string;
}

// ---------------------------------------------------------------------------
// 11. Execution gate (2A.5, A.7)
// ---------------------------------------------------------------------------

export interface ExecutionAllowedState {
	committedGoalId?: string;
	initialized?: boolean;
	confirmed?: boolean;
	activeDraft?: SmartTodoGoalDraft | null;
	draftStatus?: GoalDraftStatus | null;
	control: SmartTodoControl;
	disabled?: boolean;
	userDisabled?: boolean;
	phase?: string;
}

/**
 * True only with a committed (confirmed + initialized) goal, no active
 * onboarding draft, a matching target goal, active control, not
 * disabled, and no draft phase.
 */
export function executionAllowed(state: ExecutionAllowedState, targetGoalId?: string): boolean {
	if (!state.initialized || !state.confirmed || !state.committedGoalId) return false;
	if (targetGoalId !== undefined && targetGoalId !== state.committedGoalId) return false;
	if (state.disabled || state.userDisabled) return false;
	if (state.control.mode !== "active") return false;
	const draftStatus = state.activeDraft?.status ?? state.draftStatus ?? null;
	if (draftStatus && ONBOARDING_PHASES.has(draftStatus)) return false;
	if (state.phase && ONBOARDING_PHASES.has(state.phase as GoalDraftStatus)) return false;
	return true;
}

// ---------------------------------------------------------------------------
// 12. Transition table (5.3, A.4)
// ---------------------------------------------------------------------------

export interface TransitionRow {
	from: string;
	event: string;
	action: string;
	to: string;
}

/** Data form of the 5.3 state-transition table plus A.4 supplemental
 *  rows, so tests can assert coverage of onboarding, completion,
 *  control, blocked and quiescent transitions. */
export const TRANSITION_TABLE: readonly TransitionRow[] = [
	{ from: "no_goal", event: "owner_goal_start", action: "goal_start creates GoalDraft; no init", to: "draft_grounding" },
	{ from: "draft_grounding", event: "grounding_complete", action: "goal_ground/goal_plan", to: "draft_planning" },
	{ from: "draft_grounding", event: "real_blocking_question", action: "goal_ask_owner", to: "draft_clarifying" },
	{ from: "draft_grounding", event: "plan_complete", action: "enter review or explicit skip to propose", to: "draft_review" },
	{ from: "draft_clarifying", event: "owner_answers_all", action: "goal_answer with owner evidence", to: "draft_planning" },
	{ from: "draft_clarifying", event: "owner_answers_partly", action: "stay waiting", to: "draft_clarifying" },
	{ from: "draft_clarifying", event: "question_timeout", action: "do not assume answer", to: "draft_blocked" },
	{ from: "draft_planning", event: "draft_complete", action: "review if enabled", to: "draft_review" },
	{ from: "draft_planning", event: "draft_complete", action: "explicit skip review then goal_propose", to: "draft_publishing" },
	{ from: "draft_review", event: "review_passed", action: "goal_propose bound to draftVersion", to: "draft_publishing" },
	{ from: "draft_review", event: "review_changes_requested", action: "revise draft", to: "draft_planning" },
	{ from: "draft_review", event: "review_failed_exhausted", action: "bounded retries exhausted", to: "draft_blocked" },
	{ from: "draft_publishing", event: "proposal_delivered", action: "persist proposalId/seq/deliveryState", to: "draft_proposed" },
	{ from: "draft_publishing", event: "delivery_failed_or_indeterminate", action: "retry by proposalId; confirmation refused", to: "draft_publishing" },
	{ from: "draft_proposed", event: "owner_confirms_current", action: "goal_confirm -> atomic init", to: "goal_confirmed" },
	{ from: "draft_proposed", event: "owner_requests_change", action: "goal_revise, new draftVersion", to: "draft_grounding" },
	{ from: "draft_proposed", event: "owner_cancels", action: "cancel; old goal stays paused", to: "no_goal" },
	{ from: "draft_blocked", event: "owner_answers_or_retries", action: "resume draft work", to: "draft_clarifying" },
	{ from: "draft_blocked", event: "owner_answers_or_retries", action: "resume draft work", to: "draft_planning" },
	{ from: "draft_*", event: "agent_confirm_without_owner", action: "reject, blocked audit, no state change", to: "draft_*" },
	{ from: "draft_*", event: "owner_pause", action: "record exact draft phase", to: "paused_by_owner" },
	{ from: "draft_*", event: "owner_cancel", action: "cancel draft, no init", to: "draft_cancelled" },
	{ from: "draft_*", event: "restart", action: "restore persisted draft phase idempotently", to: "draft_*" },
	{ from: "uninitialized", event: "confirmed_draft_submitted", action: "request ledger", to: "waiting_judge" },
	{ from: "planning", event: "plan_review_pending", action: "wait for plan verdict", to: "waiting_judge" },
	{ from: "executing", event: "open_work_no_block", action: "continue / dispatch", to: "executing" },
	{ from: "executing", event: "report_arrived", action: "queue acceptance/triage", to: "waiting_judge" },
	{ from: "waiting_judge", event: "judgement_running", action: "wait, no duplicate wake", to: "waiting_judge" },
	{ from: "waiting_judge", event: "judgement_done_with_change", action: "reconcile", to: "executing" },
	{ from: "waiting_judge", event: "judgement_timeout_or_failed", action: "release in-flight, retry/rejudge", to: "waiting_judge" },
	{ from: "waiting_judge", event: "success_no_business_change", action: "record no-progress; requeue if obligations remain", to: "waiting_judge" },
	{ from: "waiting_judge", event: "stale_cancelled_skipped", action: "release in-flight, requeue if obligation remains", to: "waiting_judge" },
	{ from: "waiting_report", event: "dispatch_running", action: "wait for result", to: "waiting_report" },
	{ from: "waiting_report", event: "report_arrived", action: "queue acceptance", to: "waiting_judge" },
	{ from: "waiting_report", event: "dispatch_lost_or_failed", action: "record lost/failed, redispatch or block per scope", to: "blocked" },
	{ from: "waiting_owner", event: "thread_waiting_owner", action: "wait for owner, no repeated question", to: "waiting_owner" },
	{ from: "waiting_owner", event: "owner_replies", action: "queue thread judge", to: "waiting_judge" },
	{ from: "waiting_agent", event: "agent_explains", action: "queue thread judge", to: "waiting_judge" },
	{ from: "waiting_agent", event: "explanation_complete", action: "resolve without node", to: "executing" },
	{ from: "waiting_agent", event: "explanation_failed_exhausted", action: "bounded retries exhausted", to: "blocked" },
	{ from: "executing", event: "workClear_and_satisfied", action: "send one complete request", to: "summary_pending" },
	{ from: "verifying", event: "workClear_and_satisfied", action: "send one complete request", to: "summary_pending" },
	{ from: "summary_pending", event: "ack_received", action: "record summaryMessageId", to: "completed" },
	{ from: "summary_pending", event: "no_ack_below_max", action: "bounded retry", to: "summary_pending" },
	{ from: "summary_pending", event: "retries_exhausted", action: "mark summaryFailed", to: "summary_failed" },
	{ from: "summary_failed", event: "manual_resend", action: "resend, no business dispatch", to: "summary_pending" },
	{ from: "completed", event: "ordinary_followup", action: "answer, do not restart goal", to: "completed" },
	{ from: "completed", event: "new_goal_or_authorization", action: "goal_start only", to: "draft_grounding" },
	{ from: "completed", event: "new_counter_evidence", action: "reopen conclusion; execution per scope", to: "verifying" },
	{ from: "any", event: "owner_stop_or_pause", action: "stop automatic continuation", to: "paused_by_owner" },
	{ from: "paused_by_owner", event: "explicit_resume", action: "executionAllowed check", to: "executing" },
	{ from: "paused_by_owner", event: "explicit_resume_no_committed_goal", action: "resume onboarding phase", to: "draft_*" },
	{ from: "any", event: "scope_ambiguous_input", action: "confirm scope before widening", to: "scope_uncertain" },
	{ from: "scope_uncertain", event: "owner_clarifies_scope", action: "record allowed/forbidden", to: "executing" },
	{ from: "any", event: "no_progress_or_budget_exhausted", action: "stop automatic advance", to: "quiescent" },
	{ from: "quiescent", event: "real_new_input", action: "executionAllowed check; new cycle if allowed", to: "executing" },
	{ from: "blocked", event: "new_owner_input_or_evidence", action: "re-evaluate if scope allows", to: "waiting_judge" },
	{ from: "blocked", event: "new_owner_input_or_evidence", action: "scope does not allow", to: "paused_by_owner" },
	{ from: "any", event: "start_or_native_continuation", action: "executionAllowed check; keep draft phase if blocked", to: "draft_*" },
	{ from: "any", event: "btw_promote_or_mainline_replace", action: "new GoalDraft; old goal paused", to: "draft_grounding" },
	{ from: "any", event: "owner_withdraws_input", action: "recompute from remaining inputs; budget not rolled back", to: "any" },
	{ from: "executing", event: "waiting_owner_coexists_with_independent_work", action: "advance independent work only", to: "executing" },
];
