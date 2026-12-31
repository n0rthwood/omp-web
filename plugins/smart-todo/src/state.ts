// Smart TODO v2 state (#209): pure reducer + validator + renderers.
//
// Contract: no I/O, no SDK imports. Every entry point works on a deep clone
// and never mutates its input. `mutate` throws on any invalid operation, so a
// rejected op leaves `prev` untouched. `applyVerdict` applies a judge output
// PER ITEM: an invalid item is skipped and named in `dropped`, the rest lands.

import { isTiming, type JudgeTiming } from "./timing";
import {
	advanceSummaryState,
	bumpVersion,
	canTransitionDraft,
	decisionOpen,
	decisionResolved,
	emptyVersions,
	executionAllowed as protocolExecutionAllowed,
	goalVerification as protocolGoalVerification,
	intentKeyFor,
	nextCycleOnEvent,
	obligationFresh,
	ownerConfirmationValid,
	type AutoAdvanceCycle,
	type GoalDraftStatus,
	type JudgementObligation,
	type OwnerAuthorization,
	type OwnerEvent,
	type RequirementKind,
	type RequirementVerification,
	type RequirementWaiver,
	type SmartTodoCompletion,
	type SmartTodoControl,
	type SmartTodoGoalConfirmation,
	type SmartTodoGoalDraft,
	type SmartTodoInputEvent,
	type SmartTodoOwnerDecision as ProtocolOwnerDecision,
	type SmartTodoReportRecord,
	type SmartTodoThreadMessage as ProtocolThreadMessage,
	type SmartTodoVersions,
	type SmartTodoVision,
} from "./protocol";
export type {
	AutoAdvanceCycle, GoalDraftStatus, JudgementObligation, OwnerAuthorization, OwnerEvent,
	RequirementKind, RequirementVerification, RequirementWaiver, SmartTodoCompletion, SmartTodoControl,
	SmartTodoGoalDraft, SmartTodoInputEvent, SmartTodoReportRecord, SmartTodoVersions, SmartTodoVision,
} from "./protocol";

export type SmartTodoStatus = "candidate" | "proposed" | "pending" | "in_progress" | "blocked" | "completed" | "dropped";
export type SmartTodoKind = "goal" | "subgoal" | "task";
export type SmartTodoOrigin = "user" | "agent" | "judge" | "report";
export type SmartTodoPriority = "now" | "next" | "later";
export type SmartTodoVerdictKind = "ledger" | "triage" | "acceptance" | "stop" | "plan";

export interface SmartTodoReport {
	result: string;
	evidence: string;
	method: string;
	caveats: string[];
	discoveries: string[];
	ref?: string; // toolCallId
	agentId?: string;
	/** Only the head of the report was delivered (a preview, or cut): sections
	 *  may be missing. No candidates are harvested and no judge accepts on it
	 *  until the full report is filed with `report`. */
	incomplete?: boolean;
	/** The subagent failed or was cancelled: this is the record of that, not a
	 *  result. Nothing is harvested from it and no judge accepts on it. */
	failed?: boolean;
	/** Reducer bounds clipped the raw report: this record is a preview, not
	 *  the full text. The raw text must be retained by the caller store;
	 *  `unavailable` states why the full text is not in this projection. */
	truncated?: boolean;
	unavailable?: string;
}

export interface SmartTodoNode {
	id: string; // plugin-allocated: t0 root, children t1, t1.2, t1.2.1
	parentId: string | null;
	title: string; // <= 100 chars (native root objective may be longer), stored raw
	kind: SmartTodoKind;
	/** candidate = discovered, not judged; proposed = judge says required.
	 *  Both are OPEN for every gate and cannot start before `decide` accepts. */
	status: SmartTodoStatus;
	origin: SmartTodoOrigin;
	purpose?: string; // required for subgoal and for judge/report origin
	acceptance?: string;
	/** Why this node sits at the root (required for root plan items). */
	whyHere?: string;
	/** Node ids this node depends on (resolved; may name earlier batch refs). */
	dependsOn?: string[];
	/** A scout (read-only) report claimed execution: not verified. */
	unverified?: boolean;
	/** Dispatch lifecycle, distinct from `status` (claimed ≠ running). */
	dispatch?: { state: "running" | "awaiting_report" | "done" | "lost"; agent?: string };
	serves?: string[]; // requirement ids
	evidence?: string;
	rationale?: string; // why it was blocked / dropped / rejected
	ownerCheck?: boolean;
	report?: SmartTodoReport;
	sourceNodeId?: string;
	verdictId?: string;
	priority?: SmartTodoPriority;
	/** Closed leaf children compacted away under size pressure (review#1).
	 *  `last` is the highest child ordinal ever issued, so ids are never reused. */
	archived?: { completed: number; dropped: number; last?: number };
	createdSeq: number;
	updatedSeq: number;
	completedSeq?: number;
}

export interface SmartTodoRequirement {
	id: string; // R1, R2 … never reused, never deleted
	text: string;
	quote: string; // verbatim excerpt of the owner's words
	source: { kind: "goal" | "owner_message" | "document"; ref?: string; seq: number };
	origin: "owner" | "judge" | "agent";
	status: "open" | "met" | "waived";
	evidence?: string;
	nodes?: string[];
	ownerCheck?: boolean;
	kind?: RequirementKind;
	waiver?: RequirementWaiver;
	/** Subject revision: bumped whenever the requirement's text or
	 *  quote is restated. Waivers bind to it and are cleared on change. */
	subjectRevision?: number;
}

export interface SmartTodoVerdict {
	id: string; // v1 …
	kind: SmartTodoVerdictKind;
	subject?: string;
	conclusion: string;
	reasoning: string;
	quotes: string[];
	seq: number;
	model?: string;
	/**
	 * A decomposed judgement (stop, acceptance): what each focused question
	 * found. `question` is its key (R3, M2, OWN1), `subject` a requirement id
	 * or the audit's name, `finding` a requirement status / audit finding /
	 * agent|owner / failed|timeout|pending. Bounded (`MAX_VERDICT_FINDINGS`).
	 */
	findings?: SmartTodoFinding[];
	/** Wall-clock of the judgement that produced this verdict (ms). */
	wallMs?: number;
	/** Model calls behind this verdict (decomposed judgements: all questions). */
	calls?: number;
	/** Peak calls in flight for a decomposed judgement. */
	parallel?: number;
	/** True when recorded from a partial (budget-cut) judgement. */
	partial?: boolean;
	/** Report captured → verdict landed (ms), for async verdicts. */
	lagMs?: number;
	/** Language the free text of this verdict follows. */
	language?: string;
}

export interface ProvisionalFinding {
	judgementId: string;
	kind: "acceptance" | "stop";
	subject?: string;
	type: "gap" | "decision";
	/** Identity within the judgement: gap `from` or normalized title;
	 *  decision question + binding. */
	key: string;
	raw: Record<string, unknown>;
	verdictId: string;
}

export interface SmartTodoFinding {
	question: string;
	subject: string;
	finding: string;
	reasoning: string;
	/** The question type that produced this finding. */
	type?: "scope" | "requirement" | "audit" | "owner_need";
	/** Wall-clock of the single call behind this finding (ms). */
	ms?: number;
	/** Audit applicability: the audit did or did not apply to this delivery. */
	applicability?: "applies" | "not_applicable";
}

export const MAX_VERDICT_FINDINGS = 64;
const MAX_FINDING_REASONING_CHARS = 400;

function parseFindings(raw: unknown): SmartTodoFinding[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: SmartTodoFinding[] = [];
	for (const item of raw) {
		if (out.length >= MAX_VERDICT_FINDINGS) break;
		if (typeof item !== "object" || item === null) continue;
		const f = item as Record<string, unknown>;
		if (typeof f.question !== "string" || typeof f.finding !== "string" || !f.question.trim() || !f.finding.trim()) continue;
		out.push({
			question: clip(f.question, 40), 		subject: clip(typeof f.subject === "string" ? f.subject : "", 80),
		finding: clip(f.finding, 24), reasoning: clip(typeof f.reasoning === "string" ? f.reasoning : "", MAX_FINDING_REASONING_CHARS),
		...(typeof f.type === "string" && ["scope", "requirement", "audit", "owner_need"].includes(f.type) ? { type: f.type as SmartTodoFinding["type"] } : {}),
		...(typeof f.ms === "number" && Number.isFinite(f.ms) && f.ms >= 0 ? { ms: Math.round(f.ms) } : {}),
		...(f.applicability === "applies" || f.applicability === "not_applicable" ? { applicability: f.applicability } : {}),
		});
	}
	return out.length > 0 ? out : undefined;
}

function validFindings(raw: unknown): boolean {
	if (raw === undefined) return true;
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_VERDICT_FINDINGS) return false;
	return raw.every((f) => {
		if (typeof f !== "object" || f === null) return false;
		const finding = f as SmartTodoFinding;
		return typeof finding.question === "string" && [...finding.question].length <= 40 &&
			typeof finding.subject === "string" && [...finding.subject].length <= 80 &&
			typeof finding.finding === "string" && [...finding.finding].length <= 24 &&
			typeof finding.reasoning === "string" && [...finding.reasoning].length <= MAX_FINDING_REASONING_CHARS &&
			(finding.type === undefined || ["scope", "requirement", "audit", "owner_need"].includes(finding.type as string)) &&
			(finding.ms === undefined || (typeof finding.ms === "number" && finding.ms >= 0)) &&
			(finding.applicability === undefined || finding.applicability === "applies" || finding.applicability === "not_applicable");
	});
}

/**
 * Protocol owner decision (6.1). `answer` is a legacy mirror of the last
 * owner thread message, kept for consumers that predate the thread model;
 * `status`/`resolution` are authoritative.
 */
/** Thread message recorded by the state reducer: the protocol shape plus
 *  the owner-input provenance the answer op commits (A.5). `evidence`
 *  carries the inputEventId when one is supplied (falling back to the
 *  ownerMessageId), so a re-delivered input is recognisable from the
 *  thread alone; the dedicated fields keep each identity explicit. */
export type SmartTodoThreadEntry = ProtocolThreadMessage & {
	messageId?: string;
	inputEventId?: string;
	sourceOwnerMessageId?: string;
	ownerMessageId?: string;
	source?: string;
	via?: string;
	expectedThreadSeq?: number;
	truncated?: boolean;
	fullTextRef?: string;
};

export type SmartTodoOwnerDecision = Omit<ProtocolOwnerDecision, "thread"> & {
	answer?: string;
	thread: SmartTodoThreadEntry[];
};

/** A side-track (BTW) question: off the mainline, never in the task tree. */
export interface SmartTodoBtw {
	id: string; // b1, b2 … never reused
	question: string;
	answer?: string;
	status: "open" | "answered" | "promoted" | "superseded";
	createdSeq: number;
	updatedSeq: number;
	/** The demoted mainline entry that exists because `promotedFrom` was promoted. */
	promotedFrom?: string;
	model?: string;
}

export interface SmartTodoAuditEvent {
	seq: number;
	kind: "promote";
	/** The BTW entry promoted, and the mainline texts before / after. */
	fromBtw: string;
	from: string;
	to: string;
}

export interface SmartTodoState {
	version: 3;
	versions: SmartTodoVersions;
	vision?: SmartTodoVision;
	verifications: RequirementVerification[];
	authorizations: OwnerAuthorization[];
	control: SmartTodoControl;
	onboarding: SmartTodoGoalDraft | null;
	completion: SmartTodoCompletion;
	cycle: AutoAdvanceCycle | null;
	obligations: JudgementObligation[];
	/** #219-2: persisted acceptance-dispatch markers. One entry per
	 *  in-flight acceptance judgement run: the run that is executing (or
	 *  awaiting settlement of) the acceptance judgement for `nodeId`.
	 *  The reconcile auto-close scan treats a marked subtree as busy work
	 *  (like a live obligation), and a rebuild re-dispatches every marker
	 *  left by a previous process. Optional-tolerant: snapshots written
	 *  before this field normalize to an empty list. Internal-only: the
	 *  `acceptance` ops are driven exclusively through `mutateInternal`
	 *  by the host/judge pipeline, never by the agent tool path. */
	acceptanceRuns?: { runId: string; nodeId: string }[];
	inputs: SmartTodoInputEvent[];
	reports: SmartTodoReportRecord[];
	goalId?: string;
	sessionId?: string;
	branchId?: string;
	/** Explicit legacy/migration flag: a host-confirmed native goal or a
	 *  migrated v2 state whose confirmation predates onboarding. New
	 *  plugin goals must set it via onboarding confirm, never by node
	 *  presence alone (2A.4). */
	legacyConfirmed?: boolean;
	/** True for a state migrated from a v2 snapshot: v2 carried no
	 *  branch/goal scope, so scope validation tolerates the canonical
	 *  migration identity instead of rejecting every scoped answer
	 *  (BLOCKER 19). Cleared on the first onboarding-confirmed init. */
	migratedFromV2?: boolean;
	/** Set by btw_promote: direction changed without goal replacement.
	 *  Execution stays gated until onboarding confirms the new goal. */
	goalChangePending?: boolean;
	/** Exactly one mainline: the current direction of work. The task tree and
	 *  the goal stay as they are; promotion only moves this pointer and
	 *  demotes the previous mainline into `btw`. */
	mainline: { text: string; seq: number; btwId?: string };
	btw: SmartTodoBtw[];
	audit: SmartTodoAuditEvent[];
	goal: {
		source: "native" | "plugin";
		nativeGoalId?: string;
		text: string;
		requestExcerpt?: string;
	};
	goalHistory: { text: string; seq: number; origin: "user" | "agent" }[];
	nodes: SmartTodoNode[];
	focus: string | null;
	requirements: SmartTodoRequirement[];
	verdicts: SmartTodoVerdict[]; // newest MAX_VERDICTS
	decisions: SmartTodoOwnerDecision[];
	/** Provisional (incomplete) judgement findings, kept separate from
	 *  authoritative nodes/decisions. Keyed by judgement identity so a
	 *  final result can reconcile additions/replacements/revocations. */
	provisionalFindings?: ProvisionalFinding[];
	seq: number;
	revision: number;
	pendingContext: boolean;
	/** Language the owner's messages use; judge free text follows it. */
	language?: string;
	/**
	 * Judge usage. `timing` (optional, bounded) is the response-time account:
	 * total model time, the time the main agent was actually blocked, per
	 * question type and per model histograms, the async lag and the wall-clock
	 * of decomposed judgements (see `timing.ts`).
	 */
	spend: { calls: number; inputTokens: number; outputTokens: number; timing?: JudgeTiming };
	disabled?: boolean;
}

export interface Limits {
	/** Cap on OPEN nodes (candidate, proposed, pending, in_progress, blocked),
	 *  the root included. Completed and dropped nodes do not count: closing or
	 *  rejecting work frees room. Closed leaves are archived into a per-parent
	 *  counter when the snapshot grows large (see `archiveClosed`). */
	maxNodes: number;
	maxDepth: number;
}

export interface SmartTodoOpenWork {
	nodes: string[];
	undecided: string[];
	requirements: string[];
	decisions: string[];
}

export const MAX_STATE_BYTES = 49152; // 48 KiB hard cap on serialized state
export const MAX_RECAP_BYTES = 3072; // 3 KiB model-facing recap
export const DEFAULT_LIMITS: Limits = { maxNodes: 64, maxDepth: 5 };
export const MAX_TITLE_CHARS = 100;
export const MAX_PURPOSE_CHARS = 300;
export const MAX_ACCEPTANCE_CHARS = 300;
export const MAX_EVIDENCE_CHARS = 400;
export const MAX_RATIONALE_CHARS = 400;
export const MAX_WHY_HERE_CHARS = 300;
export const MAX_REPORT_FIELD_CHARS = 600;
export const MAX_REPORT_ITEMS = 8;
export const MAX_REPORT_ITEM_CHARS = 240;
export const MAX_REQUIREMENT_TEXT_CHARS = 300;
export const MAX_REQUIREMENT_QUOTE_CHARS = 400;
export const MAX_REQUIREMENTS = 48;
export const MAX_VERDICTS = 12;
export const MAX_VERDICT_REASONING_CHARS = 1500;
export const MAX_VERDICT_CONCLUSION_CHARS = 300;
export const MAX_VERDICT_QUOTES = 6;
export const MAX_DECISIONS = 32;
export const MAX_BTW = 32;
export const MAX_BTW_QUESTION_CHARS = 400;
export const MAX_BTW_ANSWER_CHARS = 1000;
export const MAX_MAINLINE_CHARS = 400;
export const MAX_AUDIT = 32;
export const MAX_DECISION_QUESTION_CHARS = 300;
export const MAX_DECISION_WHY_CHARS = 400;
export const MAX_DECISION_OPTIONS = 6;
export const MAX_DECISION_OPTION_CHARS = 160;
/** Owner answers are authoritative input: never clip them to the old
 *  600-char tool bound. Thread text is stored untruncated up to this
 *  documented limit, matching the answer API. */
export const MAX_OWNER_ANSWER_CHARS = 10000;
export const MAX_DECISION_ANSWER_CHARS = MAX_OWNER_ANSWER_CHARS;
export const MAX_REF_CHARS = 200;
export const MAX_EXCERPT_CHARS = 1000;
export const TRUNCATION_MARKER = "…[cut]";
/** Ops `mutate` accepts only with origin "user" (slash command). */
export const USER_ONLY_OPS: readonly string[] = ["answer", "req_waive", "req_edit", "btw_promote", "waive"];
const REQUIREMENT_KINDS: readonly string[] = ["deliverable", "test_conclusion", "product_property", "method_compliance", "authorization", "subjective"];
const VERIFICATION_STATUSES: readonly string[] = ["unverified", "verified", "failed", "waived", "inconclusive"];
const VERIFIED_BY: readonly string[] = ["judge", "owner", "evidence"];
const EVIDENCE_REF_KINDS: readonly string[] = ["report", "verdict", "owner_message", "artifact"];
const CONTROL_MODES: readonly string[] = ["active", "paused_by_owner", "scope_uncertain", "completed"];
const SUMMARY_STATES: readonly string[] = ["none", "requested", "waiting_ack", "acked", "failed"];
const JUDGEMENT_KINDS: readonly string[] = ["ledger", "plan", "triage", "acceptance", "stop", "thread", "owner_need"];
const OBLIGATION_STATUSES: readonly string[] = ["pending", "running", "done", "stale", "failed", "timeout"];
const DRAFT_STATUSES: readonly string[] = ["draft_grounding", "draft_clarifying", "draft_planning", "draft_review", "draft_publishing", "draft_proposed", "draft_confirmed", "draft_blocked", "draft_cancelled"];
const RESOLUTION_TYPES: readonly string[] = ["objective_evidence", "explicit_authorization", "owner_action", "subjective_judgement"];
const MAX_AUTHORIZATIONS = 32;
const MAX_OBLIGATIONS = 64;
const MAX_INPUTS = 256;
/** Bound on live acceptance-dispatch markers (#219-2): one per in-flight
 *  acceptance judgement run; a runaway marker list is a bug, not work. */
const MAX_ACCEPTANCE_RUNS = 64;
/** Live `inputs` projection byte budget (UTF-8): sized so the count
 *  ceiling (256 short inputs ≈ 25 KiB) dominates for short inputs,
 *  while a few long (e.g. Chinese, up to 12 KiB each) inputs retire
 *  by bytes long before they can exhaust the 48 KiB state. Full texts
 *  stay in the durable store/journal archive. */
export const MAX_INPUT_PROJECTION_BYTES = 28672;
const MAX_REPORT_RECORDS = 128;
const MAX_VERIFICATIONS = 48;

const HARD_MAX_NODES = 256;
/** Archive closed leaves once the snapshot passes this size … */
const ARCHIVE_AT_BYTES = Math.floor(MAX_STATE_BYTES * 0.8);
/** … down to this size. */
const ARCHIVE_TO_BYTES = Math.floor(MAX_STATE_BYTES * 0.6);
/** The newest closed nodes are never archived. */
const ARCHIVE_KEEP_RECENT = 12;
/** Room kept under HARD_MAX_NODES for one operation's new nodes. */
const ARCHIVE_NODE_MARGIN = 24;
const STATUSES: readonly string[] = ["candidate", "proposed", "pending", "in_progress", "blocked", "completed", "dropped"];
const KINDS: readonly string[] = ["goal", "subgoal", "task"];
const PRIORITIES: readonly string[] = ["now", "next", "later"];
const ORIGINS: readonly string[] = ["user", "agent", "judge", "report"];
const VERDICT_KINDS: readonly string[] = ["ledger", "triage", "acceptance", "stop", "plan"];
const SOURCE_KINDS: readonly string[] = ["goal", "owner_message", "document"];
const REQ_ORIGINS: readonly string[] = ["owner", "judge", "agent"];
const REQ_STATUSES: readonly string[] = ["open", "met", "waived"];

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
function fail(message: string): never {
	throw new Error(`smart_todo: ${message}`);
}
function reason(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).replace(/^smart_todo: /, "");
}
function checkLimits(limits: Limits): void {
	if (!isPlainObject(limits) || !Number.isInteger(limits.maxNodes) || limits.maxNodes < 1 || !Number.isInteger(limits.maxDepth) || limits.maxDepth < 0) {
		fail("invalid limits (maxNodes and maxDepth must be non-negative integers, maxNodes >= 1)");
	}
}
/** Detect the owner's language from free text: Arabic script, CJK, or Latin. */
export function detectLanguage(text: string): string | undefined {
	if (typeof text !== "string" || !text.trim()) return undefined;
	if (/[\u0600-\u06FF\u0750-\u077F]/u.test(text)) return "ar";
	if (/[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/u.test(text)) return "zh";
	if (/[A-Za-z]/u.test(text)) return "en";
	return undefined;
}

function isTerminal(status: SmartTodoStatus): boolean {
	return status === "completed" || status === "dropped";
}
function isOpen(status: SmartTodoStatus): boolean {
	return !isTerminal(status);
}
function isUndecided(status: SmartTodoStatus): boolean {
	return status === "candidate" || status === "proposed";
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
function openCount(state: SmartTodoState): number {
	let count = 0;
	for (const node of state.nodes) if (isOpen(node.status)) count += 1;
	return count;
}
function nextChildId(state: SmartTodoState, parentId: string): string {
	// Ids are never recycled: closed nodes stay in the snapshot, and archived
	// ones leave their highest ordinal on the parent.
	const prefix = parentId === "t0" ? "t" : `${parentId}.`;
	let max = findNode(state, parentId)?.archived?.last ?? 0;
	for (const child of state.nodes) {
		if (child.parentId === parentId) max = Math.max(max, Number(child.id.slice(prefix.length)));
	}
	return `${prefix}${max + 1}`;
}
/** Requirements and decisions are never deleted and the verdict ring always
 *  keeps its newest entry, so max+1 never reuses an id. */
function nextSerialId(prefix: string, items: readonly { id: string }[]): string {
	let max = 0;
	for (const item of items) max = Math.max(max, Number(item.id.slice(prefix.length)));
	return `${prefix}${max + 1}`;
}
function normalizeKey(text: string): string {
	return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}
/** `normalizeKey` without punctuation: "Run on the Jetson." equals "run on the jetson". */
function looseKey(text: string): string {
	return normalizeKey(text).replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/gu, " ").trim();
}
/** Bound free text: over-long values are cut and marked, never rejected. */
function clip(value: string, maxChars: number): string {
	const trimmed = value.trim();
	const points = [...trimmed];
	if (points.length <= maxChars) return trimmed;
	return points.slice(0, maxChars - charLen(TRUNCATION_MARKER)).join("").trimEnd() + TRUNCATION_MARKER;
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
/** Judge/report text: absent or blank counts as missing, long text is clipped. */
function lenientString(value: unknown, label: string, maxChars: number, required: true): string;
function lenientString(value: unknown, label: string, maxChars: number, required: false): string | undefined;
function lenientString(value: unknown, label: string, maxChars: number, required: boolean): string | undefined {
	if (value === undefined || value === null || (typeof value === "string" && value.trim().length === 0)) {
		if (required) fail(`${label} is required`);
		return undefined;
	}
	if (typeof value !== "string") fail(`${label} must be a string`);
	return clip(value, maxChars);
}
function checkPriority(value: unknown): SmartTodoPriority | undefined {
	if (value === undefined) return undefined;
	if (!PRIORITIES.includes(value as string)) fail("priority must be one of now, next, later");
	return value as SmartTodoPriority;
}
function checkKind(value: unknown): SmartTodoKind {
	if (value === undefined) return "task";
	if (value !== "subgoal" && value !== "task") fail("kind must be subgoal or task");
	return value;
}
function rejectUnknown(params: Record<string, unknown>, allowed: readonly string[]): void {
	for (const key of Object.keys(params)) {
		if (!allowed.includes(key)) fail(`unknown field: ${key}`);
	}
}
/** Canonical authorization target forms for one binding: a grant may name
 *  the requirement/node bare (`R1`, `t2`), prefixed (`requirement:R1`,
 *  `node:t2`) or by decision id — all denote the same target. Free text
 *  (requirement prose, action words) never matches. */
export function canonicalTargetsFor(binding: { requirementId?: string; nodeId?: string; decisionId?: string }): string[] {
	return [
		...(binding.decisionId ? [binding.decisionId] : []),
		...(binding.requirementId ? [binding.requirementId, `requirement:${binding.requirementId}`] : []),
		...(binding.nodeId ? [binding.nodeId, `node:${binding.nodeId}`] : []),
	];
}
/** One canonical target matcher for grant creation, verification,
 *  req_met/done and resolution: `authTarget` names the binding when it is
 *  one of its canonical forms, or when a supplied `candidate` target
 *  (judge-supplied, in any canonical form) denotes the same binding. */
export function authorizationTargetMatches(authTarget: string, binding: { requirementId?: string; nodeId?: string; decisionId?: string }, candidate?: string): boolean {
	const canonical = new Set(canonicalTargetsFor(binding));
	if (canonical.has(authTarget)) return true;
	if (candidate !== undefined && candidate !== "" && canonical.has(candidate) && canonical.has(authTarget)) return true;
	return false;
}
/** Per-requirement waiver version: waivers sequence independently per
 *  requirement (first waiver = 1), so waiving R2 never invalidates R1's
 *  waiver. The global requirementVersion is untouched by waives. */
export function nextWaiverVersion(previous: RequirementWaiver | undefined): number {
	return (previous?.version ?? 0) + 1;
}
/** Stamp a waiver with the requirement's current subject revision. */
export function waiverFor(requirement: SmartTodoRequirement, sourceOwnerMessageId: string, action: string, scope: string[]): RequirementWaiver {
	return { sourceOwnerMessageId, action, scope, version: nextWaiverVersion(requirement.waiver), subjectRevision: requirement.subjectRevision ?? 1 };
}
/** Restating a requirement invalidates any waiver granted for the old
 *  subject: bump the subject revision, drop the waiver, reopen the
 *  requirement and remove its waived verification record. */
export function clearWaiverOnSubjectChange(next: SmartTodoState, requirement: SmartTodoRequirement): void {
	requirement.subjectRevision = (requirement.subjectRevision ?? 1) + 1;
	if (requirement.waiver !== undefined || requirement.status === "waived") {
		delete requirement.waiver;
		if (requirement.status === "waived") requirement.status = "open";
		next.verifications = next.verifications.filter((v) => !(v.requirementId === requirement.id && v.status === "waived"));
	}
}
function freshCompletion(): SmartTodoCompletion {
	return { summaryState: "none", completionVersion: 0, attempts: 0, acknowledged: false, summaryFailed: false };
}
function freshControl(seq: number, reason = "initialized"): SmartTodoControl {
	return { mode: "active", setBy: "system", inputId: "", seq, reason, allowedActions: [], forbiddenActions: [] };
}
function emptyState(): SmartTodoState {
	return {
		version: 3,
		versions: emptyVersions(),
		verifications: [],
		authorizations: [],
		control: freshControl(0),
		onboarding: null,
		completion: freshCompletion(),
		cycle: null,
		obligations: [],
		acceptanceRuns: [],
		inputs: [],
		reports: [],
		mainline: { text: "", seq: 0 },
		btw: [],
		audit: [],
		goal: { source: "plugin", text: "" },
		goalHistory: [],
		nodes: [],
		focus: null,
		requirements: [],
		verdicts: [],
		decisions: [],
		provisionalFindings: [],
		seq: 0,
		revision: 0,
		pendingContext: false,
		spend: { calls: 0, inputTokens: 0, outputTokens: 0 },
	};
}
function makeRoot(text: string, origin: SmartTodoOrigin, seq: number, status: SmartTodoStatus): SmartTodoNode {
	return { id: "t0", parentId: null, title: text, kind: "goal", status, origin, createdSeq: seq, updatedSeq: seq };
}
/** Light redaction for excerpts stored in state; callers should already sanitize. */
function redactExcerpt(text: string): string {
	return text
		.replace(/(api[_-]?key|token|password|secret|passwd)\s*[:=]\s*\S+/gi, "$1=[redacted]")
		.replace(/\bBearer\s+\S+/g, "Bearer [redacted]")
		.replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,})\b/g, "[redacted]")
		.slice(0, MAX_EXCERPT_CHARS);
}
function truncateToBytes(text: string, maxBytes: number): string {
	if (byteLen(text) <= maxBytes) return text;
	const bytes = encoder.encode(text);
	let end = maxBytes;
	while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
	return new TextDecoder().decode(bytes.slice(0, end));
}

/** Compact closed LEAF nodes into `archived` counters on their parent, oldest
 *  first, until the snapshot is back under the targets. Never archives the
 *  root, the newest ARCHIVE_KEEP_RECENT closed nodes, or a node referenced by
 *  a requirement's `nodes`, an owner decision, a kept verdict or another
 *  node's `sourceNodeId`. A parent whose children are all archived becomes a
 *  leaf and can follow; its counters roll up. */
function archiveClosed(state: SmartTodoState, maxTotal: number): void {
	let bytes = stateBytes(state);
	if (bytes <= ARCHIVE_AT_BYTES && state.nodes.length <= maxTotal) return;
	const closed = state.nodes.filter((n) => n.id !== "t0" && isTerminal(n.status)).sort((a, b) => b.updatedSeq - a.updatedSeq);
	const keep = new Set<string>(closed.slice(0, ARCHIVE_KEEP_RECENT).map((n) => n.id));
	for (const r of state.requirements) for (const id of r.nodes ?? []) keep.add(id);
	for (const d of state.decisions) if (d.nodeId) keep.add(d.nodeId);
	for (const v of state.verdicts.slice(-MAX_VERDICTS)) if (v.subject) keep.add(v.subject);
	const done = () => bytes <= ARCHIVE_TO_BYTES && state.nodes.length <= maxTotal;
	for (let pass = 0; pass < 8 && !done(); pass += 1) {
		const parents = new Set<string>();
		const sources = new Set<string>();
		for (const n of state.nodes) {
			if (n.parentId) parents.add(n.parentId);
			if (n.sourceNodeId) sources.add(n.sourceNodeId);
		}
		const gone = new Set<string>();
		const oldest = state.nodes
			.filter((n) => n.id !== "t0" && isTerminal(n.status) && !keep.has(n.id) && !parents.has(n.id) && !sources.has(n.id))
			.sort((a, b) => a.updatedSeq - b.updatedSeq);
		for (const node of oldest) {
			if (done()) break;
			const parent = findNode(state, node.parentId as string);
			if (!parent) continue;
			const sum = parent.archived ?? { completed: 0, dropped: 0 };
			const own = node.archived ?? { completed: 0, dropped: 0 };
			const before = byteLen(JSON.stringify(parent));
			parent.archived = {
				completed: sum.completed + own.completed + (node.status === "completed" ? 1 : 0),
				dropped: sum.dropped + own.dropped + (node.status === "dropped" ? 1 : 0),
				last: Math.max(sum.last ?? 0, Number(node.id.slice(node.id.lastIndexOf(".") + 1).replace(/^t/, ""))),
			};
			bytes += byteLen(JSON.stringify(parent)) - before - byteLen(JSON.stringify(node)) - 1;
			gone.add(node.id);
		}
		if (gone.size === 0) break;
		state.nodes = state.nodes.filter((n) => !gone.has(n.id));
		bytes = stateBytes(state);
	}
}

/** Archive closed leaves first; verdicts are the next expendable content:
 *  trim the oldest, keep the newest (it anchors the id sequence), then give up. */
/** Retire oldest non-queued input projections until the live projection
 *  fits both the count and the encoded-byte budget. Queued inputs are
 *  never retired (they still fence automatic work); a single oversized
 *  projection is kept — its 4000-char clip already bounds it. */
function retireInputProjections(state: SmartTodoState, atCeiling = false): void {
	while ((atCeiling ? state.inputs.length >= MAX_INPUTS : state.inputs.length > MAX_INPUTS) || (state.inputs.length > 1 && byteLen(JSON.stringify(state.inputs)) > MAX_INPUT_PROJECTION_BYTES)) {
		const retireIndex = state.inputs.findIndex((e) => e.state !== "queued");
		if (retireIndex < 0) {
			if (state.inputs.length >= MAX_INPUTS) fail(`too many inputs (max ${MAX_INPUTS})`);
			break;
		}
		state.inputs.splice(retireIndex, 1);
	}
}

/** Shrink the oldest decision thread/answer mirrors against the
 *  remaining overall budget. Authoritative text stays in the durable
 *  input record; the mirror keeps only a reference + truncated flag.
 *  Review6 #15: clip() counts Unicode code points, so the >1200 trigger
 *  must use the same metric — a UTF-16 `.length` check re-triggers
 *  forever on surrogate-heavy text (700 emoji = 1400 units, 700 code
 *  points) that clip leaves untouched. Progress is only claimed when
 *  the serialized state actually got smaller, so ensureFits can never
 *  spin on a no-op clip (e.g. a cut whose marker costs more bytes than
 *  the removed text saved). */
function shrinkDecisionProjections(state: SmartTodoState): boolean {
	const before = stateBytes(state);
	for (const d of state.decisions) {
		for (const m of d.thread) {
			if (m.role === "owner" && charLen(m.text) > 1200) {
				const ref = m.inputEventId ?? m.evidence;
				m.text = clip(m.text, 1200);
				m.truncated = true;
				if (ref) m.fullTextRef = ref;
				if (stateBytes(state) < before) return true;
			}
		}
		if (typeof d.answer === "string" && charLen(d.answer) > 1200) {
			d.answer = clip(d.answer, 1200);
			if (stateBytes(state) < before) return true;
		}
	}
	return false;
}
function ensureFits(state: SmartTodoState, limits?: Limits): void {
	retireInputProjections(state);
	if (state.verdicts.length > MAX_VERDICTS) state.verdicts = state.verdicts.slice(-MAX_VERDICTS);
	// Per-question findings are for the newest judgements only: older verdicts keep their conclusion and reasoning.
	let detailed = 0;
	for (let i = state.verdicts.length - 1; i >= 0; i--) {
		if (state.verdicts[i].findings && ++detailed > 2) delete state.verdicts[i].findings;
	}
	archiveClosed(state, Math.min(HARD_MAX_NODES - ARCHIVE_NODE_MARGIN, 4 * (limits?.maxNodes ?? DEFAULT_LIMITS.maxNodes)));
	if (state.nodes.length > HARD_MAX_NODES) fail(`map is full (${state.nodes.length} nodes): close or reject finished and undecided work`);
	// Combined budget: inputs are capped independently, but thread
	// mirrors + answer duplicates draw from the same 48 KiB total.
	// Retire inputs, then shrink decision mirrors, then verdicts —
	// never reject a transaction whose authoritative text is archived.
	while (stateBytes(state) > MAX_STATE_BYTES) {
		// Review6 #15: every iteration must actually reduce the serialized
		// size; the guard turns any future non-shrinking step into a clear
		// error instead of a hang.
		const bytesBefore = stateBytes(state);
		const before = state.inputs.length;
		retireInputProjections(state);
		if (state.inputs.length >= before) {
			if (!shrinkDecisionProjections(state)) {
				if (state.verdicts.length <= 1) fail(`map is full (state would exceed ${MAX_STATE_BYTES} bytes): drop finished branches or shorten text`);
				state.verdicts.shift();
			}
		}
		if (stateBytes(state) >= bytesBefore) fail(`map is full (state would exceed ${MAX_STATE_BYTES} bytes): drop finished branches or shorten text`);
	}
}
/** Re-establish derived invariants, bump seq/revision, enforce the byte cap. */
/** A node blocked on an owner decision is unblocked once the owner answers it.
 *  The placeholder answer written by closeUnanswered is not an owner answer. */
function unblockAnsweredOwnerNodes(state: SmartTodoState): boolean {
	let changed = false;
	for (const node of state.nodes) {
		if (node.status !== "blocked") continue;
		const decisions = state.decisions.filter((d) => d.nodeId === node.id);
		if (decisions.length === 0) continue;
		// Resolved by a real owner/judge resolution; placeholder "(no answer: …)"
		// records from cancelled asks never unblock.
		if (!decisions.every((d) => decisionResolved(d) && !(d.resolution?.text ?? "").startsWith("(no answer:"))) continue;
		node.status = "pending";
		delete node.rationale;
		node.updatedSeq = state.seq + 1;
		changed = true;
	}
	return changed;
}

/** Repair a restored snapshot whose owner decision was answered before the
 *  unblock rule existed (or by a ledger judge). Returns undefined when clean. */
export function reconcileOwnerBlocks(prev: SmartTodoState, limits?: Limits): SmartTodoState | undefined {
	const next = clone(prev);
	if (!unblockAnsweredOwnerNodes(next)) return undefined;
	return commit(next, limits);
}

/** Owner-check gate shared by explicit `done`, acceptance and reconcile:
 *  a resolved owner_action/subjective decision satisfies it; an
 *  explicit_authorization needs an active non-judge grant; objective
 *  evidence (agent work) never does. */
function ownerCheckSatisfied(state: SmartTodoState, node: SmartTodoNode): boolean {
	return state.decisions.some((d) => d.nodeId === node.id && decisionResolved(d) && d.resolutionType !== "objective_evidence"
		&& (d.resolutionType !== "explicit_authorization" || state.authorizations.some((a) => a.status === "active" && a.source !== "judge"
			&& (a.target === node.id || a.target === `node:${node.id}` || a.target === d.id))));
}

/** A closed ancestor reopening means the evidence basis it was closed
 *  on is stale: bump `evidenceVersion` (verified records bound to the
 *  old version stop counting), clear any acked completion and reopen a
 *  completed control. Root t0 itself is never reopened by this path. */
function invalidateForReopen(next: SmartTodoState, seq: number): void {
	if (next.completion.summaryState !== "none") {
		next.completion = advanceSummaryState(next.completion, { type: "completion_invalidated" });
		next.versions = bumpVersion(next.versions, "completionVersion");
	}
	next.versions = bumpVersion(next.versions, "evidenceVersion");
	if (next.control.mode === "completed") {
		next.control = { mode: "active", setBy: "system", inputId: next.control.inputId, seq, reason: "reopened by new work under a closed node", allowedActions: [], forbiddenActions: [] };
		next.versions = bumpVersion(next.versions, "controlVersion");
	}
}

/** Reopen `startId` (when `includeStart`) and every terminal ancestor,
 *  excluding the root t0 (gated by goal verification + acked summary).
 *  Returns true when at least one node was reopened. */
function reopenChain(next: SmartTodoState, startId: string, seq: number, includeStart = true): boolean {
	let changed = false;
	let cursor: string | null = includeStart ? startId : findNode(next, startId)?.parentId ?? null;
	while (cursor && cursor !== "t0") {
		const node = findNode(next, cursor);
		if (!node) break;
		if (isTerminal(node.status)) {
			node.status = "pending";
			delete node.completedSeq;
			node.updatedSeq = seq;
			changed = true;
		}
		cursor = node.parentId;
	}
	return changed;
}

/** Deterministic reconcile (R3/R4/R5), run on every committed state
 *  change. Phase 1 (R5): any open node under a terminal ancestor
 *  reopens the ancestor chain (root excluded) and invalidates stale
 *  verification/completion. Phase 2 (R4): a decided, non-root node
 *  whose children are all terminal and which has no open/pending
 *  obligation or owner decision on itself or its descendants
 *  auto-closes as `completed` with derived evidence,
 *  deepest first so closure cascades up the chain. The root t0 is
 *  never auto-closed. Returns true when the draft changed. */
function applyReconcile(next: SmartTodoState, seq: number): boolean {
	let changed = false;
	let invalidated = false;
	for (let pass = 0; pass <= next.nodes.length; pass++) {
		let passChanged = false;
		for (const node of [...next.nodes]) {
			if (!isOpen(node.status) || !node.parentId) continue;
			if (reopenChain(next, node.id, seq, false)) {
				if (!invalidated) { invalidateForReopen(next, seq); invalidated = true; }
				passChanged = true;
			}
		}
		const ordered = [...next.nodes]
			.filter((n) => n.id !== "t0" && (n.status === "pending" || n.status === "in_progress" || n.status === "blocked"))
			.sort((a, b) => depthOf(b.id) - depthOf(a.id));
		for (const node of ordered) {
			const kids = childrenOf(next, node.id);
			if (kids.length === 0 || !kids.every((k) => isTerminal(k.status))) continue;
			const subtree = new Set([node.id, ...descendantsOf(next, node.id).map((d) => d.id)]);
			if (next.decisions.some((d) => decisionOpen(d) && d.nodeId !== undefined && subtree.has(d.nodeId))) continue;
			if (next.obligations.some((o) => (o.status === "pending" || o.status === "running") && subtree.has(o.subjectId))) continue;
			// #219-2: a live acceptance-dispatch marker inside the subtree
			// is in-flight judgement work, exactly like a live obligation:
			// the auto-close scan must not close the node out from under
			// the run that is judging it.
			if ((next.acceptanceRuns ?? []).some((r) => subtree.has(r.nodeId))) continue;
			if (node.ownerCheck && !ownerCheckSatisfied(next, node)) continue;
			node.status = "completed";
			node.completedSeq = seq;
			node.updatedSeq = seq;
			node.evidence = clip(`all children closed: ${kids.map((k) => `${k.id} (${k.status})`).join(", ")}`, MAX_EVIDENCE_CHARS);
			passChanged = true;
		}
		if (!passChanged) break;
		changed = true;
	}
	return changed;
}

/** Re-run the deterministic node-state reconcile on a restored
 *  snapshot. Returns undefined when the snapshot is already consistent. */
export function reconcileNodeStates(prev: SmartTodoState, limits?: Limits): SmartTodoState | undefined {
	const next = clone(prev);
	if (!applyReconcile(next, next.seq + 1)) return undefined;
	return commit(next, limits);
}

/** Persist a state through commit + reconcile. Exported so async paths
 *  (thread-judge resolution, obligation settlement in index.ts) can run the
 *  same R4 reconcile as the sync reducers instead of raw save(). */
export function commitReconciled(next: SmartTodoState, limits?: Limits): SmartTodoState {
	return commit(next, limits);
}
function commit(next: SmartTodoState, limits?: Limits): SmartTodoState {
	unblockAnsweredOwnerNodes(next);
	// R4/R5: every state-mutating event re-validates node statuses
	// deterministically, independent of any model `done` call.
	applyReconcile(next, next.seq + 1);
	// Business change: seq/revision (below) and the protocol business version.
	next.versions = bumpVersion(next.versions, "businessVersion");
	if (next.focus) {
		const focus = findNode(next, next.focus);
		if (!focus || isTerminal(focus.status)) next.focus = null;
	}
	// A requirement cannot stay `met` while a node that delivered it is open.
	for (const requirement of next.requirements) {
		if (requirement.status !== "met" || !requirement.nodes) continue;
		if (requirement.nodes.some((id) => isOpen(findNode(next, id)?.status ?? "dropped"))) requirement.status = "open";
	}
	next.seq += 1;
	next.revision += 1;
	next.pendingContext = true;
	ensureFits(next, limits);
	return next;
}
/** Equality on the change-bearing slices, ignoring counters and timestamps. */
function sameContent(a: SmartTodoState, b: SmartTodoState): boolean {
	const pick = (s: SmartTodoState) => JSON.stringify({
		mainline: s.mainline, btw: s.btw, audit: s.audit,
		goal: s.goal, goalHistory: s.goalHistory, nodes: s.nodes, focus: s.focus,
		requirements: s.requirements, verdicts: s.verdicts, decisions: s.decisions, provisionalFindings: s.provisionalFindings ?? [], disabled: s.disabled ?? false,
		vision: s.vision, verifications: s.verifications, authorizations: s.authorizations,
		control: s.control, onboarding: s.onboarding, completion: s.completion,
		cycle: s.cycle, obligations: s.obligations, acceptanceRuns: s.acceptanceRuns, inputs: s.inputs, reports: s.reports, goalId: s.goalId,
	}, (key, value) => (key === "updatedSeq" ? undefined : value));
	return pick(a) === pick(b);
}
function settle(prev: SmartTodoState, next: SmartTodoState): SmartTodoState {
	return sameContent(prev, next) ? prev : commit(next);
}

// ---------------------------------------------------------------------------
// Node construction
// ---------------------------------------------------------------------------

interface NodeSpec {
	title: string;
	kind: SmartTodoKind;
	ref?: string;
	parentId?: string;
	purpose?: string;
	acceptance?: string;
	whyHere?: string;
	dependsOn?: string[];
	serves?: string[];
	ownerCheck?: boolean;
	priority?: SmartTodoPriority;
}

function parseServes(state: SmartTodoState, raw: unknown, notes?: string[]): string[] | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string")) fail("serves must be an array of requirement ids");
	const out: string[] = [];
	for (const id of raw as string[]) {
		if (out.includes(id)) continue;
		if (!state.requirements.some((r) => r.id === id)) {
			if (!notes) fail(`unknown requirement id: ${id}`);
			notes.push(`serves ${clip(id, 20)} is unknown (ignored)`);
			continue;
		}
		out.push(id);
	}
	return out.length > 0 ? out : undefined;
}

/** Strict for agent/user ops (reject over-long, unknown ids, unknown fields);
 *  lenient for judge output (`notes` given: clip, filter, ignore extras). */
function parseSpec(state: SmartTodoState, raw: unknown, context: string, opts: { notes?: string[]; requirePurpose?: boolean; allowed?: readonly string[] }): NodeSpec {
	if (!isPlainObject(raw)) fail(`${context} must be an object`);
	const lenient = opts.notes !== undefined;
	if (opts.allowed) rejectUnknown(raw, opts.allowed);
	const text = (value: unknown, label: string, max: number, required: boolean): string | undefined =>
		lenient
			? (required ? lenientString(value, `${context} ${label}`, max, true) : lenientString(value, `${context} ${label}`, max, false))
			: (required ? checkString(value, `${context} ${label}`, max, true) : checkString(value, `${context} ${label}`, max, false));
	const title = text(raw.title, "title", MAX_TITLE_CHARS, true) as string;
	const kind = checkKind(raw.kind);
	const purpose = text(raw.purpose, "purpose", MAX_PURPOSE_CHARS, false);
	if (purpose === undefined && (kind === "subgoal" || opts.requirePurpose)) {
		fail(`${context} purpose is required${kind === "subgoal" ? " for a subgoal" : ""}`);
	}
	const acceptance = text(raw.acceptance, "acceptance", MAX_ACCEPTANCE_CHARS, false);
	const whyHere = text(raw.whyHere, "whyHere", MAX_WHY_HERE_CHARS, false);
	let dependsOn: string[] | undefined;
	if (raw.dependsOn !== undefined && raw.dependsOn !== null) {
		if (!Array.isArray(raw.dependsOn) || raw.dependsOn.some((id) => typeof id !== "string" || id.trim() === "")) fail(`${context} dependsOn must be an array of node ids`);
		const seen = new Set<string>();
		dependsOn = (raw.dependsOn as string[]).map((id) => id.trim()).filter((id) => !seen.has(id) && seen.add(id));
		if (dependsOn.length === 0) dependsOn = undefined;
	}
	let ref: string | undefined;
	if (raw.ref !== undefined && raw.ref !== null) {
		if (!isNonEmptyString(raw.ref)) fail(`${context} ref must be a non-empty string`);
		if (/^t\d+(?:\.\d+)*$/.test(raw.ref)) fail(`${context} ref collides with reserved node ids`);
		ref = raw.ref;
	}
	let parentId: string | undefined;
	if (raw.parentId !== undefined && raw.parentId !== null) {
		if (!isNonEmptyString(raw.parentId)) fail(`${context} parentId must be a non-empty string`);
		parentId = raw.parentId;
	}
	if (raw.ownerCheck !== undefined && raw.ownerCheck !== null && typeof raw.ownerCheck !== "boolean") fail(`${context} ownerCheck must be a boolean`);
	const priority = lenient ? undefined : checkPriority(raw.priority);
	const serves = parseServes(state, raw.serves, opts.notes);
	return {
		title, kind,
		...(ref !== undefined && { ref }),
		...(parentId !== undefined && { parentId }),
		...(purpose !== undefined && { purpose }),
		...(acceptance !== undefined && { acceptance }),
		...(whyHere !== undefined && { whyHere }),
		...(dependsOn && { dependsOn }),
		...(serves && { serves }),
		...(raw.ownerCheck === true && { ownerCheck: true }),
		...(priority && { priority }),
	};
}

/** Why a node cannot be created under `parentId`, or undefined when it can. */
function parentError(state: SmartTodoState, parentId: string, limits: Limits, allowProposed = false): string | undefined {
	const parent = findNode(state, parentId);
	if (!parent) return `unknown parent ${clip(parentId, 40)}`;
	if (isTerminal(state.nodes[0].status)) return "the goal is closed";
	if (isTerminal(parent.status)) return `parent ${parentId} is ${parent.status} (reopen it first)`;
	if (parent.status === "candidate" || (parent.status === "proposed" && !allowProposed)) return `parent ${parentId} is ${parent.status} (decide it first)`;
	if (depthOf(parentId) >= limits.maxDepth) return `adding under ${parentId} would exceed maxDepth ${limits.maxDepth}`;
	return undefined;
}

function createNode(
	next: SmartTodoState, parentId: string, spec: NodeSpec, status: SmartTodoStatus, origin: SmartTodoOrigin, seq: number,
	extra: { sourceNodeId?: string; verdictId?: string } = {},
): SmartTodoNode {
	const node: SmartTodoNode = {
		id: nextChildId(next, parentId), parentId, title: spec.title, kind: spec.kind, status, origin,
		...(spec.purpose !== undefined && { purpose: spec.purpose }),
		...(spec.acceptance !== undefined && { acceptance: spec.acceptance }),
		...(spec.whyHere !== undefined && { whyHere: spec.whyHere }),
		...(spec.dependsOn && { dependsOn: spec.dependsOn }),
		...(spec.serves && { serves: spec.serves }),
		...(spec.ownerCheck && { ownerCheck: true }),
		...(extra.sourceNodeId !== undefined && { sourceNodeId: extra.sourceNodeId }),
		...(extra.verdictId !== undefined && { verdictId: extra.verdictId }),
		...(spec.priority && { priority: spec.priority }),
		createdSeq: seq, updatedSeq: seq,
	};
	next.nodes.push(node);
	return node;
}

/** `next` is a private draft. A bad reference discards the whole draft. */
function appendBatch(next: SmartTodoState, items: readonly NodeSpec[], origin: SmartTodoOrigin, limits: Limits, seq: number): void {
	if (openCount(next) + items.length > limits.maxNodes) fail(`batch would exceed maxNodes ${limits.maxNodes} open nodes (close, drop or reject open work to make room)`);
	const refs = new Map<string, string>();
	for (let index = 0; index < items.length; index++) {
		const input = items[index];
		if (input.ref && refs.has(input.ref)) fail(`duplicate ref: ${input.ref}`);
		const requested = input.parentId ?? "t0";
		const parentId = refs.get(requested) ?? requested;
		const parent = findNode(next, parentId);
		if (!parent) fail(`unknown parentId (must be an existing node or an earlier ref): ${requested}`);
		if (isTerminal(next.nodes[0].status)) fail("the goal is closed");
		if (isTerminal(parent.status)) {
			// R5: adding under a closed parent reopens the parent chain
			// (root excluded) instead of rejecting the new work.
			if (reopenChain(next, parentId, seq)) invalidateForReopen(next, seq);
		}
		// Review6 #17: the reopened chain faces the same admission limits as
		// an open parent — depth included — and the reopened ancestors count
		// toward the open-node cap (the batch pre-check above ran before the
		// reopen and could not see them).
		const error = parentError(next, parentId, limits);
		if (error) fail(error);
		if (openCount(next) >= limits.maxNodes) fail(`map is full (${limits.maxNodes} open nodes)`);
		// Root placement is required by the plan review, not the reducer:
		// root nodes without `whyHere` are flagged by `rootPlanGaps` and the
		// plan judge revises until they explain themselves.
		const resolved = input.dependsOn?.map((id) => refs.get(id) ?? id);
		let item = input;
		if (resolved) {
			for (const id of resolved) if (!findNode(next, id)) fail(`unknown dependsOn id: ${clip(id, 40)}`);
			item = { ...input, dependsOn: resolved };
		}
		const node = createNode(next, parentId, item, "pending", origin, seq);
		if (item.ref) refs.set(item.ref, node.id);
	}
}

/** Root nodes that have not explained why they sit at the root. The plan
 *  review judge revises until these are empty. */
export function rootPlanGaps(state: SmartTodoState): SmartTodoNode[] {
	return state.nodes.filter((n) => n.parentId === "t0" && n.id !== "t0" && n.whyHere === undefined);
}

/** Where follow-up work found on `nodeId` belongs: the source node itself
 *  first — tasks may own follow-ups — then its ancestors; closed or
 *  undecided levels bubble up. Undefined when the goal is closed. */
function followUpParent(state: SmartTodoState, nodeId: string, limits: Limits): string | undefined {
	const node = findNode(state, nodeId);
	if (!node) return undefined;
	let cursor: string | null = node.id;
	while (cursor !== null) {
		if (!parentError(state, cursor, limits)) return cursor;
		cursor = findNode(state, cursor)?.parentId ?? null;
	}
	return undefined;
}

/** R5 placement for follow-up work (harvested report candidates, verdict
 *  gaps): when the source is closed (completed/dropped), reopen the closed
 *  source chain (root excluded) and invalidate the stale verification /
 *  completion basis instead of silently bubbling past the closure — new
 *  work reopens its parent, mirroring an explicit add under a closed
 *  parent. A closed goal (terminal root) takes no new work: undefined
 *  without reopening. */
function followUpParentReopen(next: SmartTodoState, nodeId: string, limits: Limits, seq: number): string | undefined {
	if (isTerminal(next.nodes[0].status)) return undefined;
	if (reopenChain(next, nodeId, seq)) invalidateForReopen(next, seq);
	return followUpParent(next, nodeId, limits);
}

// ---------------------------------------------------------------------------
// isState
// ---------------------------------------------------------------------------

function counter(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function boundedString(value: unknown, maxChars: number, allowEmpty = false): value is string {
	return typeof value === "string" && (allowEmpty || value.length > 0) && charLen(value) <= maxChars;
}
function optionalString(value: unknown, maxChars: number): boolean {
	return value === undefined || boundedString(value, maxChars);
}
function stringList(value: unknown, maxItems: number, maxChars: number): value is string[] {
	return Array.isArray(value) && value.length <= maxItems && value.every((item) => boundedString(item, maxChars));
}
function serialIds(items: unknown[], pattern: RegExp): boolean {
	let last = 0;
	for (const item of items) {
		if (!isPlainObject(item) || typeof item.id !== "string" || !pattern.test(item.id)) return false;
		const n = Number(item.id.slice(1));
		if (n <= last) return false;
		last = n;
	}
	return true;
}
function isReport(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	return boundedString(value.result, MAX_REPORT_FIELD_CHARS, true) &&
		boundedString(value.evidence, MAX_REPORT_FIELD_CHARS, true) &&
		boundedString(value.method, MAX_REPORT_FIELD_CHARS, true) &&
		stringList(value.caveats, MAX_REPORT_ITEMS, MAX_REPORT_ITEM_CHARS) &&
		stringList(value.discoveries, MAX_REPORT_ITEMS, MAX_REPORT_ITEM_CHARS) &&
		optionalString(value.ref, MAX_REF_CHARS) && optionalString(value.agentId, MAX_REF_CHARS) &&
		(value.incomplete === undefined || typeof value.incomplete === "boolean") &&
		(value.failed === undefined || typeof value.failed === "boolean") &&
		(value.truncated === undefined || typeof value.truncated === "boolean") &&
		(value.unavailable === undefined || typeof value.unavailable === "string");
}

function isStateV2(data: unknown): data is Record<string, unknown> {
	if (!isPlainObject(data)) return false;
	if (data.version !== 2) return false;
	if (!isPlainObject(data.mainline) || typeof data.mainline.text !== "string" || charLen(data.mainline.text) > MAX_MAINLINE_CHARS || !counter(data.mainline.seq) ||
		(data.mainline.btwId !== undefined && (typeof data.mainline.btwId !== "string" || !/^b[1-9]\d*$/.test(data.mainline.btwId)))) return false;
	if (!Array.isArray(data.btw) || data.btw.length > MAX_BTW || !serialIds(data.btw, /^b[1-9]\d*$/)) return false;
	for (const raw of data.btw as Record<string, unknown>[]) {
		if (!boundedString(raw.question, MAX_BTW_QUESTION_CHARS) || !["open", "answered", "promoted", "superseded"].includes(raw.status as string)) return false;
		if (raw.answer !== undefined && !boundedString(raw.answer, MAX_BTW_ANSWER_CHARS)) return false;
		if (raw.promotedFrom !== undefined && (typeof raw.promotedFrom !== "string" || !/^b[1-9]\d*$/.test(raw.promotedFrom))) return false;
		if (raw.model !== undefined && !optionalString(raw.model, MAX_REF_CHARS)) return false;
		if (!counter(raw.createdSeq) || !counter(raw.updatedSeq)) return false;
	}
	if (!Array.isArray(data.audit) || data.audit.length > MAX_AUDIT) return false;
	for (const raw of data.audit as Record<string, unknown>[]) {
		if (!isPlainObject(raw) || raw.kind !== "promote" || !counter(raw.seq) || typeof raw.fromBtw !== "string" ||
			typeof raw.from !== "string" || typeof raw.to !== "string" || charLen(raw.from) > MAX_MAINLINE_CHARS || charLen(raw.to) > MAX_MAINLINE_CHARS) return false;
	}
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

	if (!Array.isArray(data.requirements) || data.requirements.length > MAX_REQUIREMENTS || !serialIds(data.requirements, /^R[1-9]\d*$/)) return false;
	const requirementIds = new Set<string>();
	for (const raw of data.requirements as Record<string, unknown>[]) {
		requirementIds.add(raw.id as string);
		if (!boundedString(raw.text, MAX_REQUIREMENT_TEXT_CHARS) || !boundedString(raw.quote, MAX_REQUIREMENT_QUOTE_CHARS)) return false;
		if (!isPlainObject(raw.source) || !SOURCE_KINDS.includes(raw.source.kind as string) || !counter(raw.source.seq) || !optionalString(raw.source.ref, MAX_REF_CHARS)) return false;
		if (!REQ_ORIGINS.includes(raw.origin as string) || !REQ_STATUSES.includes(raw.status as string)) return false;
		if (!optionalString(raw.evidence, MAX_EVIDENCE_CHARS)) return false;
		if (raw.nodes !== undefined && !stringList(raw.nodes, HARD_MAX_NODES, MAX_REF_CHARS)) return false;
		if (raw.ownerCheck !== undefined && typeof raw.ownerCheck !== "boolean") return false;
	}

	if (!Array.isArray(data.nodes) || data.nodes.length > HARD_MAX_NODES || data.nodes[0]?.id !== "t0") return false;
	const byId = new Map<string, Record<string, unknown>>();
	for (const raw of data.nodes) {
		if (!isPlainObject(raw)) return false;
		if (!isNonEmptyString(raw.id) || byId.has(raw.id)) return false;
		byId.set(raw.id, raw);
		if (raw.parentId !== null && typeof raw.parentId !== "string") return false;
		if (typeof raw.title !== "string" || raw.title.length === 0) return false;
		if (raw.id !== "t0" && charLen(raw.title) > MAX_TITLE_CHARS) return false;
		if (!KINDS.includes(raw.kind as string) || !STATUSES.includes(raw.status as string) || !ORIGINS.includes(raw.origin as string)) return false;
		if (raw.priority !== undefined && !PRIORITIES.includes(raw.priority as string)) return false;
		if (!optionalString(raw.purpose, MAX_PURPOSE_CHARS) || !optionalString(raw.acceptance, MAX_ACCEPTANCE_CHARS)) return false;
		if (!optionalString(raw.whyHere, MAX_WHY_HERE_CHARS)) return false;
		if (raw.dependsOn !== undefined && !stringList(raw.dependsOn, HARD_MAX_NODES, MAX_REF_CHARS)) return false;
		if (raw.unverified !== undefined && typeof raw.unverified !== "boolean") return false;
		if (raw.dispatch !== undefined && (!isPlainObject(raw.dispatch) || !["running", "awaiting_report", "done", "lost"].includes(raw.dispatch.state as string) ||
			(raw.dispatch.agent !== undefined && typeof raw.dispatch.agent !== "string"))) return false;
		if (!optionalString(raw.evidence, MAX_EVIDENCE_CHARS) || !optionalString(raw.rationale, MAX_RATIONALE_CHARS)) return false;
		if (raw.ownerCheck !== undefined && typeof raw.ownerCheck !== "boolean") return false;
		if (raw.serves !== undefined && (!stringList(raw.serves, MAX_REQUIREMENTS, 20) || raw.serves.some((id) => !requirementIds.has(id)))) return false;
		if (raw.report !== undefined && !isReport(raw.report)) return false;
		if (raw.verdictId !== undefined && (typeof raw.verdictId !== "string" || !/^v[1-9]\d*$/.test(raw.verdictId))) return false;
		if (!optionalString(raw.sourceNodeId, MAX_REF_CHARS)) return false;
		if (raw.dependsOn !== undefined && (raw.dependsOn as string[]).some((id) => !byId.has(id))) return false;
		if (!counter(raw.createdSeq) || !counter(raw.updatedSeq)) return false;
		if (raw.completedSeq !== undefined && !counter(raw.completedSeq)) return false;
		if (raw.archived !== undefined && (!isPlainObject(raw.archived) || !counter(raw.archived.completed) || !counter(raw.archived.dropped) ||
			(raw.archived.last !== undefined && !counter(raw.archived.last)))) return false;
		if (raw.id !== "t0" && raw.purpose === undefined && (raw.kind === "subgoal" || raw.origin === "judge" || raw.origin === "report")) return false;
	}
	const root = byId.get("t0");
	if (!root || root.parentId !== null || root.kind !== "goal" || root.title !== goal.text) return false;
	if (root.status === "candidate" || root.status === "proposed" || root.status === "blocked") return false;
	for (const raw of data.nodes as Record<string, unknown>[]) {
		if (raw.sourceNodeId !== undefined && !byId.has(raw.sourceNodeId as string)) return false;
		if (raw.id === "t0") continue;
		// Hierarchical ids: t1, t2 … under t0; deeper nodes append one segment.
		if (raw.kind === "goal" || !/^t[1-9]\d{0,2}(?:\.[1-9]\d{0,2}){0,7}$/.test(raw.id as string)) return false;
		const segments = (raw.id as string).split(".");
		const expectedParent = segments.length === 1 ? "t0" : segments.slice(0, -1).join(".");
		if (raw.parentId !== expectedParent || !byId.has(expectedParent)) return false;
	}
	if (data.focus !== null && (typeof data.focus !== "string" || !byId.has(data.focus))) return false;
	const openNode = (id: string) => {
		const status = byId.get(id)?.status;
		return status !== "completed" && status !== "dropped";
	};
	for (const raw of data.requirements as Record<string, unknown>[]) {
		const nodes = (raw.nodes ?? []) as string[];
		if (nodes.some((id) => !byId.has(id))) return false;
		if (raw.status === "met" && nodes.some(openNode)) return false;
	}

	if (!Array.isArray(data.verdicts) || data.verdicts.length > MAX_VERDICTS || !serialIds(data.verdicts, /^v[1-9]\d*$/)) return false;
	for (const raw of data.verdicts as Record<string, unknown>[]) {
		if (!VERDICT_KINDS.includes(raw.kind as string) || !optionalString(raw.subject, MAX_REF_CHARS) || !optionalString(raw.model, MAX_REF_CHARS)) return false;
		if (!boundedString(raw.conclusion, MAX_VERDICT_CONCLUSION_CHARS) || !boundedString(raw.reasoning, MAX_VERDICT_REASONING_CHARS, true)) return false;
		if (!stringList(raw.quotes, MAX_VERDICT_QUOTES, MAX_REQUIREMENT_QUOTE_CHARS) || !counter(raw.seq)) return false;
		if (!validFindings(raw.findings)) return false;
		for (const key of ["wallMs", "calls", "parallel", "lagMs"] as const) {
			if (raw[key] !== undefined && (typeof raw[key] !== "number" || !Number.isFinite(raw[key]) || (raw[key] as number) < 0)) return false;
		}
		if (raw.partial !== undefined && typeof raw.partial !== "boolean") return false;
		if (raw.language !== undefined && (typeof raw.language !== "string" || raw.language.length === 0 || raw.language.length > 20)) return false;
	}
	if (!Array.isArray(data.decisions) || data.decisions.length > MAX_DECISIONS || !serialIds(data.decisions, /^d[1-9]\d*$/)) return false;
	for (const raw of data.decisions as Record<string, unknown>[]) {
		if (!boundedString(raw.question, MAX_DECISION_QUESTION_CHARS) || !boundedString(raw.why, MAX_DECISION_WHY_CHARS)) return false;
		if (!stringList(raw.options, MAX_DECISION_OPTIONS, MAX_DECISION_OPTION_CHARS) || !optionalString(raw.recommendation, MAX_DECISION_QUESTION_CHARS)) return false;
		if (raw.nodeId !== undefined && (typeof raw.nodeId !== "string" || !byId.has(raw.nodeId))) return false;
		if (raw.status !== "open" && raw.status !== "answered") return false;
		if (raw.status === "answered" ? !boundedString(raw.answer, MAX_DECISION_ANSWER_CHARS) : raw.answer !== undefined) return false;
		if (!counter(raw.seq)) return false;
	}

	if (data.language !== undefined && (typeof data.language !== "string" || data.language.length === 0 || data.language.length > 20)) return false;
	if (!counter(data.seq) || !counter(data.revision)) return false;
	if (typeof data.pendingContext !== "boolean") return false;
	if (!isPlainObject(data.spend) || !counter(data.spend.calls) || !counter(data.spend.inputTokens) || !counter(data.spend.outputTokens)) return false;
	if (data.spend.timing !== undefined && !isTiming(data.spend.timing)) return false;
	if (data.disabled !== undefined && typeof data.disabled !== "boolean") return false;
	try {
		if (stateBytes(data as unknown as SmartTodoState) > MAX_STATE_BYTES) return false;
	} catch {
		return false;
	}
	return true;
}

// ---------------------------------------------------------------------------
// Protocol v3 validation, migration and normalization
// ---------------------------------------------------------------------------

const VERSION_KEYS = ["inputSeq", "inputWatermark", "businessVersion", "goalVersion", "requirementVersion", "evidenceVersion", "threadVersion", "controlVersion", "completionVersion", "projectionVersion", "goalDraftVersion"] as const;
function isVersions(value: unknown): value is SmartTodoVersions {
	return isPlainObject(value) && VERSION_KEYS.every((key) => counter(value[key]));
}
function isWaiverShape(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	return isNonEmptyString(value.sourceOwnerMessageId) && isNonEmptyString(value.action) && Array.isArray(value.scope) && value.scope.length > 0 && value.scope.every((s) => typeof s === "string") && counter(value.version) && (value.subjectRevision === undefined || counter(value.subjectRevision));
}
function isVerification(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	if (!/^R[1-9]\d*$/.test(value.requirementId as string) || !REQUIREMENT_KINDS.includes(value.kind as string) || !VERIFICATION_STATUSES.includes(value.status as string)) return false;
	if (!Array.isArray(value.evidenceRefs) || !Array.isArray(value.counterEvidenceRefs) || !VERIFIED_BY.includes(value.verifiedBy as string)) return false;
	if (value.evidenceRefs.some((r) => !isPlainObject(r) || !isNonEmptyString(r.id) || !EVIDENCE_REF_KINDS.includes(r.kind as string) || typeof r.locator !== "string")) return false;
	if (value.counterEvidenceRefs.some((r) => typeof r !== "string")) return false;
	if (typeof value.verifiedAt !== "string" || !counter(value.requirementVersion) || !counter(value.validForGoalVersion) || !counter(value.validForEvidenceVersion)) return false;
	if (value.note !== undefined && typeof value.note !== "string") return false;
	if (value.waiver !== undefined && !isWaiverShape(value.waiver)) return false;
	for (const key of ["issuedAt", "expiresAt", "endpoint", "profile", "availability"]) if (value[key] !== undefined && typeof value[key] !== "string") return false;
	return true;
}
function isV3Decision(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	if (!boundedString(value.question, MAX_DECISION_QUESTION_CHARS) || !boundedString(value.why, MAX_DECISION_WHY_CHARS)) return false;
	if (!stringList(value.options, MAX_DECISION_OPTIONS, MAX_DECISION_OPTION_CHARS) || !optionalString(value.recommendation, MAX_DECISION_QUESTION_CHARS)) return false;
	if (!isNonEmptyString(value.intentKey) || (value.whoMustAct !== "agent" && value.whoMustAct !== "owner") || !RESOLUTION_TYPES.includes(value.resolutionType as string)) return false;
	if (!["waiting_owner", "waiting_agent", "resolved"].includes(value.status as string) || !Array.isArray(value.thread)) return false;
	for (const message of value.thread) {
		if (!isPlainObject(message) || !counter(message.seq) || !["judge", "owner", "agent"].includes(message.role as string) || typeof message.text !== "string" || typeof message.createdAt !== "string") return false;
		if (message.evidence !== undefined && typeof message.evidence !== "string") return false;
	}
	if (value.resolution !== undefined && (!isPlainObject(value.resolution) || (value.resolution.by !== "owner" && value.resolution.by !== "judge") || typeof value.resolution.text !== "string" || typeof value.resolution.reasoning !== "string" || !counter(value.resolution.seq))) return false;
	if (value.status === "resolved" && !value.resolution) return false;
	if (value.status !== "resolved" && value.resolution !== undefined) return false;
	if (value.answer !== undefined && !boundedString(value.answer, MAX_DECISION_ANSWER_CHARS)) return false;
	if (value.requirementId !== undefined && !/^R[1-9]\d*$/.test(value.requirementId as string)) return false;
	if (value.sourceVerdictId !== undefined && !/^v[1-9]\d*$/.test(value.sourceVerdictId as string)) return false;
	if (!counter(value.seq)) return false;
	return true;
}
function isDraftShape(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	if (!isNonEmptyString(value.draftId) || !counter(value.draftVersion) || !isNonEmptyString(value.goalText) || !DRAFT_STATUSES.includes(value.status as string)) return false;
	if (!isPlainObject(value.grounding) || !Array.isArray(value.grounding.facts) || !Array.isArray(value.grounding.assumptions) || !Array.isArray(value.grounding.unresolved)) return false;
	if (!isPlainObject(value.vision) || typeof value.vision.original !== "string" || !Array.isArray(value.vision.successCriteria) || !Array.isArray(value.vision.constraints) || !Array.isArray(value.vision.nonGoals)) return false;
	if (!isPlainObject(value.plan) || !Array.isArray(value.plan.phases) || !Array.isArray(value.plan.requirements) || !Array.isArray(value.plan.risks)) return false;
	if (!Array.isArray(value.ownerQuestions) || typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return false;
	if (value.proposal !== undefined && (!isPlainObject(value.proposal) || !isNonEmptyString(value.proposal.proposalId) || !["pending", "delivered", "failed", "indeterminate"].includes(value.proposal.deliveryState as string))) return false;
	if (value.confirmation !== undefined && (!isPlainObject(value.confirmation) || !isNonEmptyString(value.confirmation.confirmationId))) return false;
	return true;
}

function isStateV3(data: unknown): data is SmartTodoState {
	if (!isPlainObject(data) || data.version !== 3) return false;
	if (!isVersions(data.versions)) return false;
	if (data.vision !== undefined && (!isPlainObject(data.vision) || typeof data.vision.original !== "string" || !Array.isArray(data.vision.successCriteria) || !Array.isArray(data.vision.constraints) || !Array.isArray(data.vision.ownerMessages) || !counter(data.vision.updatedSeq))) return false;
	if (!Array.isArray(data.verifications) || data.verifications.length > MAX_VERIFICATIONS || data.verifications.some((v) => !isVerification(v))) return false;
	if (!Array.isArray(data.authorizations) || data.authorizations.length > MAX_AUTHORIZATIONS || data.authorizations.some((a) => !isPlainObject(a) || !/^a[1-9]\d*$/.test(a.id as string) || !isNonEmptyString(a.ownerMessageId) || !isNonEmptyString(a.inputEventId) || !isNonEmptyString(a.action) || !isNonEmptyString(a.target) || !Array.isArray(a.scope) || !counter(a.grantedAtSeq) || !counter(a.version) || !["active", "revoked", "expired"].includes(a.status as string))) return false;
	if (!isPlainObject(data.control) || !CONTROL_MODES.includes(data.control.mode as string) || (data.control.setBy !== "owner" && data.control.setBy !== "system") || typeof data.control.inputId !== "string" || !counter(data.control.seq) || typeof data.control.reason !== "string" || !Array.isArray(data.control.allowedActions) || !Array.isArray(data.control.forbiddenActions)) return false;
	if (data.onboarding !== null && !isDraftShape(data.onboarding)) return false;
	if (!isPlainObject(data.completion) || !SUMMARY_STATES.includes(data.completion.summaryState as string) || !counter(data.completion.completionVersion) || !counter(data.completion.attempts) || typeof data.completion.acknowledged !== "boolean" || typeof data.completion.summaryFailed !== "boolean") return false;
	// Delta findings 2+4 (#218): optional-tolerant — snapshots written
	// before the deferred-resend intent existed stay valid (absent = no
	// intent); a present field must be the boolean marker the runtime
	// writes.
	if (data.completion.deferredResend !== undefined && typeof data.completion.deferredResend !== "boolean") return false;
	const cycle = data.cycle;
	if (cycle !== null && (!isPlainObject(cycle) || !isNonEmptyString(cycle.cycleId) || !["owner_input", "goal_change", "reopen"].includes(cycle.startedBy as string) || !Array.isArray(cycle.actionsSent)
		|| ["maxAutoWakes", "maxJudgeRetries", "noProgressLimit", "maxJudgeCalls", "maxRejudge", "maxAutoActions", "noProgress", "wakesSent", "judgeRetries", "judgeCalls", "rejudgeCalls", "autoActions"].some((key) => cycle[key] !== undefined && !counter(cycle[key])))) return false;
	if (!Array.isArray(data.obligations) || data.obligations.length > MAX_OBLIGATIONS || data.obligations.some((o) => !isPlainObject(o) || !JUDGEMENT_KINDS.includes(o.kind as string) || !isNonEmptyString(o.subjectId) || !isNonEmptyString(o.judgementId) || !isPlainObject(o.dependencies) || !OBLIGATION_STATUSES.includes(o.status as string) || !counter(o.attempts))) return false;
	// #219-2: optional-tolerant — snapshots written before acceptanceRuns
	// existed stay valid; a present field must be a bounded marker list.
	if (data.acceptanceRuns !== undefined && (!Array.isArray(data.acceptanceRuns) || data.acceptanceRuns.length > MAX_ACCEPTANCE_RUNS || data.acceptanceRuns.some((r) => !isPlainObject(r) || !isNonEmptyString(r.runId) || !isNonEmptyString(r.nodeId)))) return false;
	if (!Array.isArray(data.inputs) || data.inputs.length > MAX_INPUTS || data.inputs.some((e) => !isPlainObject(e) || !isNonEmptyString(e.eventId) || !counter(e.seq) || typeof e.text !== "string" || !["queued", "applied", "withdrawn"].includes(e.state as string) || typeof e.arrivedAt !== "string")) return false;
	if (!Array.isArray(data.reports) || data.reports.length > MAX_REPORT_RECORDS || data.reports.some((r) => !isPlainObject(r) || !isNonEmptyString(r.reportId) || !isNonEmptyString(r.nodeId) || typeof r.fullAvailable !== "boolean" || typeof r.previewOnly !== "boolean" || !counter(r.version) || typeof r.createdAt !== "string")) return false;
	if (!Array.isArray(data.decisions) || data.decisions.length > MAX_DECISIONS || !serialIds(data.decisions, /^d[1-9]\d*$/)) return false;
	if (data.decisions.some((d) => !isV3Decision(d))) return false;
	if (data.provisionalFindings !== undefined && (!Array.isArray(data.provisionalFindings) || data.provisionalFindings.length > 64 || data.provisionalFindings.some((f) => !isPlainObject(f) || !isNonEmptyString(f.judgementId) || (f.kind !== "acceptance" && f.kind !== "stop") || (f.type !== "gap" && f.type !== "decision") || !isNonEmptyString(f.key) || !isPlainObject(f.raw) || !isNonEmptyString(f.verdictId)))) return false;
	if (data.goalId !== undefined && !isNonEmptyString(data.goalId)) return false;
	if (data.sessionId !== undefined && typeof data.sessionId !== "string") return false;
	if (data.branchId !== undefined && typeof data.branchId !== "string") return false;
	// Core validation: project v3 decisions back to the v2 shape and reuse it.
	const legacy = {
		...data, version: 2,
		decisions: (data.decisions as Record<string, unknown>[]).map((d) => ({
			...d, status: d.status === "resolved" ? "answered" : "open",
			...(d.status === "resolved" ? { answer: (d.resolution as Record<string, unknown>)?.text ?? d.answer ?? "ok" } : {}),
			answer: d.status === "resolved" ? ((d.resolution as Record<string, unknown>)?.text ?? d.answer ?? "ok") : undefined,
		})),
	};
	if (!isStateV2(legacy)) return false;
	try {
		if (stateBytes(data as unknown as SmartTodoState) > MAX_STATE_BYTES) return false;
	} catch {
		return false;
	}
	return true;
}

export function isState(data: unknown): data is SmartTodoState {
	return isStateV3(data) || isStateV2(data);
}

/** Pure v2 -> v3 migration. `met` requirements become explicit `unverified`
 *  claims (never silently verified); `open` decisions become
 *  `waiting_owner`; `answered` become `resolved` by the owner. */
export function migrateStateV2toV3(data: unknown): SmartTodoState {
	if (!isStateV2(data)) fail("snapshot is not a well-formed version 2 state");
	const legacy = clone(data) as unknown as Record<string, unknown> & { version: number; seq: number; revision: number; goal: Record<string, unknown>; requirements: Record<string, unknown>[]; decisions: Record<string, unknown>[]; nodes: unknown[] };
	const versions: SmartTodoVersions = {
		...emptyVersions(),
		inputSeq: legacy.seq, inputWatermark: legacy.seq, businessVersion: legacy.revision,
		goalVersion: (legacy.goalHistory as unknown[])?.length ? (legacy.goalHistory as unknown[]).length : legacy.nodes.length ? 1 : 0,
		requirementVersion: legacy.requirements.length,
		evidenceVersion: (legacy.nodes as Record<string, unknown>[]).filter((n) => n.evidence || n.report).length,
		threadVersion: legacy.decisions.length, controlVersion: 1, projectionVersion: legacy.revision,
	};
	const verifications: RequirementVerification[] = legacy.requirements.flatMap((r): RequirementVerification[] => {
		if (r.status === "met") return [{
			requirementId: r.id as string, requirementVersion: versions.requirementVersion, kind: (r.ownerCheck ? "authorization" : "deliverable") as RequirementKind,
			status: "unverified" as const, evidenceRefs: [], counterEvidenceRefs: [], verifiedBy: "evidence" as const, verifiedAt: "",
			validForGoalVersion: versions.goalVersion, validForEvidenceVersion: versions.evidenceVersion,
			note: "migrated from a v2 met claim: unverified",
		}];
		if (r.status === "waived") {
			const waiver: RequirementWaiver = { sourceOwnerMessageId: "v2-migration", action: "waive", scope: [r.id as string], version: 1, subjectRevision: 1 };
			return [{
				requirementId: r.id as string, requirementVersion: 1, kind: "deliverable" as RequirementKind,
				status: "waived" as const, evidenceRefs: [], counterEvidenceRefs: [], verifiedBy: "owner" as const, verifiedAt: "", waiver,
				validForGoalVersion: versions.goalVersion, validForEvidenceVersion: versions.evidenceVersion,
			}];
		}
		return [];
	});
	const decisions: SmartTodoOwnerDecision[] = legacy.decisions.map((d) => {
		const base = {
			id: d.id as string, intentKey: intentKeyFor({ nodeId: d.nodeId as string | undefined, kind: "decision" }),
			question: d.question as string, why: d.why as string, options: d.options as string[],
			...(d.recommendation !== undefined && { recommendation: d.recommendation as string }),
			...(d.nodeId !== undefined && { nodeId: d.nodeId as string }),
			whoMustAct: "owner" as const, resolutionType: "explicit_authorization" as const, seq: d.seq as number,
		};
		if (d.status === "answered") {
			const answer = d.answer as string;
			return { ...base, status: "resolved" as const, thread: [{ seq: d.seq as number, role: "owner" as const, text: answer, createdAt: "" }], resolution: { by: "owner" as const, text: answer, reasoning: answer, seq: d.seq as number }, answer };
		}
		return { ...base, status: "waiting_owner" as const, thread: [] };
	});
	// Canonical migrated scope: v2 carried no branch/goal identity, so
	// derive stable, deterministic ones (never a placeholder): the
	// branch from the legacy session id, the goal from the native id
	// when one exists, else from the session/goal text. Migration is a
	// pure function of the legacy snapshot, so the same snapshot always
	// yields the same scope and scoped answers round-trip.
	const sessionKey = typeof legacy.sessionId === "string" && legacy.sessionId ? legacy.sessionId : undefined;
	const goalSeed = `${sessionKey ?? ""}\0${typeof legacy.goal.text === "string" ? legacy.goal.text : ""}\0${legacy.seq}`;
	let seedHash = 0x811c9dc5;
	for (let i = 0; i < goalSeed.length; i++) { seedHash ^= goalSeed.charCodeAt(i); seedHash = Math.imul(seedHash, 0x01000193) >>> 0; }
	const seedSuffix = seedHash.toString(36);
	const migrated = {
		...legacy, version: 3 as const, migratedFromV2: true as const, versions, verifications, authorizations: [],
		branchId: sessionKey ?? `migrated-branch-${seedSuffix}`,
		vision: typeof legacy.goal.text === "string" && legacy.goal.text ? { original: legacy.goal.text, successCriteria: legacy.requirements.map((r) => r.text as string), constraints: [] as string[], ownerMessages: [] as never[], updatedSeq: legacy.seq } : undefined,
		control: freshControl(legacy.seq, "migrated from v2"), onboarding: null, legacyConfirmed: true,
		completion: freshCompletion(), cycle: null, obligations: [], inputs: [], reports: [],
		goalId: typeof (legacy.goal as Record<string, unknown>).nativeGoalId === "string" && (legacy.goal as Record<string, unknown>).nativeGoalId
			? (legacy.goal as Record<string, unknown>).nativeGoalId as string
			: `migrated-goal-${sessionKey ?? seedSuffix}`,
		decisions,
	};
	return migrated as unknown as SmartTodoState;
}

/** Accept a v3 snapshot as-is, or validate and migrate a v2 snapshot.
 *  Returns undefined for anything else (including v1). */
export function normalizeState(data: unknown): SmartTodoState | undefined {
	if (isStateV3(data)) {
		// #219-2: a pre-marker snapshot loads as-is; consumers read the
		// optional field with an empty-list default. Normalize a missing
		// field to [] only when the snapshot is otherwise accepted, so
		// the in-memory state always carries the marker list.
		if (data.acceptanceRuns === undefined) return { ...(data as unknown as SmartTodoState), acceptanceRuns: [] };
		return data;
	}
	if (isStateV2(data)) return migrateStateV2toV3(data);
	return undefined;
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

/** Mirror the native goal onto the root. A new native goal starts a fresh map
 *  with an EMPTY ledger: the ledger judge extracts the requirements. */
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
	// The authoritative objective lives in native Goal; keep a bounded projection.
	const objective = truncateToBytes(goal.objective, 1024);
	// A different native goal id (or a plugin root being replaced by a native
	// goal) must not inherit stale branches, requirements or decisions.
	if (prev === undefined || prev.goal.source !== "native" || prev.goal.nativeGoalId !== goal.id) {
		const state = emptyState();
		const seq = prev ? prev.seq + 1 : 1;
		state.seq = seq;
		state.revision = prev ? prev.revision + 1 : 1;
		state.versions = { ...emptyVersions(), inputSeq: seq, inputWatermark: seq, businessVersion: 1, goalVersion: 1, projectionVersion: state.revision };
		state.vision = { original: objective, successCriteria: [], constraints: [], ownerMessages: [], updatedSeq: seq };
		state.control = freshControl(seq, "native goal");
		state.goalId = goal.id;
		// Host-confirmed native goal: explicit legacy confirmation flag,
		// not node presence (2A.4).
		state.legacyConfirmed = true;
		state.mainline = { text: clip(objective, MAX_MAINLINE_CHARS), seq };
		state.goal = { source: "native", nativeGoalId: goal.id, text: objective };
		state.goalHistory = [...(prev?.goalHistory.slice(-2) ?? []), { text: objective, seq, origin: "user" as const }];
		if (prev) state.spend = { ...prev.spend };
		state.nodes = [makeRoot(objective, "user", seq, targetStatus)];
		if (targetStatus === "completed") state.nodes[0].completedSeq = seq;
		state.pendingContext = true;
		ensureFits(state);
		return state;
	}
	const root = prev.nodes[0];
	const changed = prev.goal.text !== objective || root.title !== objective || root.status !== targetStatus;
	if (!changed) return prev;
	const next = clone(prev);
	const seq = next.seq + 1;
	next.goal = { ...next.goal, text: objective };
	if (prev.goal.text !== objective) {
		next.goalHistory = [...next.goalHistory.slice(-2), { text: objective, seq, origin: "user" }];
		// A promoted mainline is its own direction; only a mainline that was
		// still tracking the goal follows a renamed objective.
		if (next.mainline.text === prev.goal.text) next.mainline = { text: objective, seq };
	}
	next.legacyConfirmed = true;
	next.goalChangePending = false;
	const nextRoot = next.nodes[0];
	nextRoot.title = objective;
	nextRoot.status = targetStatus;
	nextRoot.updatedSeq = seq;
	if (targetStatus === "completed") nextRoot.completedSeq = seq;
	else delete nextRoot.completedSeq;
	return commit(next);
}

/** Book judge usage. Not a content change: no revision bump, no recap. */
export function chargeSpend(prev: SmartTodoState, usage: { inputTokens?: number; outputTokens?: number }): SmartTodoState {
	const next = clone(prev);
	const add = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
	next.spend = {
		...(next.spend.timing ? { timing: next.spend.timing } : {}),
		calls: next.spend.calls + 1,
		inputTokens: Math.min(Number.MAX_SAFE_INTEGER, next.spend.inputTokens + add(usage?.inputTokens)),
		outputTokens: Math.min(Number.MAX_SAFE_INTEGER, next.spend.outputTokens + add(usage?.outputTokens)),
	};
	return next;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export function openWork(state: SmartTodoState): SmartTodoOpenWork {
	return {
		nodes: state.nodes.filter((n) => n.id !== "t0" && (n.status === "pending" || n.status === "in_progress" || n.status === "blocked")).map((n) => n.id),
		undecided: state.nodes.filter((n) => isUndecided(n.status)).map((n) => n.id),
		requirements: state.requirements.filter((r) => r.status === "open").map((r) => r.id),
		decisions: state.decisions.filter(decisionOpen).map((d) => d.id),
	};
}

/** Strict goal verification over the state's ledger (A.2). `met` claims
 *  without a *current* `verified` record count as unverified claims.
 *  Expiry is judged against `now` (never Date.now); under a paused,
 *  scope-uncertain or completed control an expired temporary deliverable
 *  is recorded only, never auto-reopened (A.2 / 4.6). Timeout and
 *  in-progress checks default to obligations bound to a requirement id,
 *  unless the caller supplies the ids explicitly. */
export function goalVerificationForState(state: SmartTodoState, opts: {
	now?: string;
	checkedRequirementIds?: string[];
	timeoutRequirementIds?: string[];
	inProgressRequirementIds?: string[];
} = {}) {
	const requirementIds = new Set(state.requirements.map((r) => r.id));
	const fromObligations = (statuses: readonly string[]) => state.obligations
		.filter((o) => statuses.includes(o.status) && requirementIds.has(o.subjectId))
		.map((o) => o.subjectId);
	const unverifiedClaims = state.requirements.filter(
		(r) => r.status === "met" && !state.verifications.some((v) =>
			v.requirementId === r.id && v.status === "verified"
			&& v.validForGoalVersion === state.versions.goalVersion
			&& v.validForEvidenceVersion === state.versions.evidenceVersion
			&& v.requirementVersion === state.versions.requirementVersion),
	).length;
	return protocolGoalVerification({
		requirements: state.requirements.map((r) => ({ requirementId: r.id, kind: r.kind ?? "deliverable", requirementVersion: state.versions.requirementVersion, subjectRevision: r.subjectRevision ?? 1, ...(r.waiver ? { waiver: r.waiver } : {}) })),
		verifications: state.verifications,
		goalVersion: state.versions.goalVersion,
		evidenceVersion: state.versions.evidenceVersion,
		unverifiedClaims,
		...(opts.now !== undefined && { now: opts.now }),
		...(opts.checkedRequirementIds !== undefined && { checkedRequirementIds: opts.checkedRequirementIds }),
		timeoutRequirementIds: opts.timeoutRequirementIds ?? fromObligations(["timeout"]),
		inProgressRequirementIds: opts.inProgressRequirementIds ?? fromObligations(["pending", "running"]),
		expiredScope: state.control.mode === "paused_by_owner" || state.control.mode === "scope_uncertain"
			? "paused" : state.control.mode === "completed" ? "forbidden" : "active",
	});
}

export interface StateUnhandledReport {
	nodeId: string;
	reportId?: string;
	reason: string;
}

/** Stored reports not yet processed (4.2). Local mirror of
 *  completion.ts `unhandledReports` — state.ts must not import
 *  completion.ts (completion imports state), so the structural check
 *  lives here and both gates share this implementation's semantics:
 *  incomplete/failed reports, reports on open nodes, reports arriving
 *  after the node closed (updatedSeq > completedSeq), and `state.reports`
 *  records whose node is open or missing. */
export function stateUnhandledReports(state: SmartTodoState): StateUnhandledReport[] {
	const OPEN = ["candidate", "proposed", "pending", "in_progress", "blocked"] as const;
	const out: StateUnhandledReport[] = [];
	const seen = new Set<string>();
	for (const n of state.nodes ?? []) {
		if (n.id === "t0" || !n.report) continue;
		if (n.report.incomplete || n.report.failed) {
			seen.add(n.id);
			out.push({ nodeId: n.id, reason: `unhandled ${n.report.failed ? "failed" : "incomplete"} report for node ${n.id}: it was never accepted in full` });
		} else if ((OPEN as readonly string[]).includes(n.status)) {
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
		if (!node || (OPEN as readonly string[]).includes(node.status)) {
			seen.add(record.nodeId);
			out.push({ nodeId: record.nodeId, reportId: record.reportId, reason: node ? `unhandled report ${record.reportId} for node ${node.id}: node is ${node.status}` : `unhandled report ${record.reportId} for unknown node ${record.nodeId}` });
		}
	}
	return out;
}

/** Work-clear for the completion gate (4.2): no open mainline work, no open
 *  owner threads, no pending/running judgement obligations, no unhandled
 *  reports. t0 is excluded. */
function workClear(state: SmartTodoState): boolean {
	if (state.nodes.some((n) => n.id !== "t0" && isOpen(n.status))) return false;
	if (state.decisions.some(decisionOpen)) return false;
	if (state.obligations.some((o) => o.status === "pending" || o.status === "running")) return false;
	if (stateUnhandledReports(state).length > 0) return false;
	return true;
}

/** Protocol execution gate over this state's committed goal (2A.5).
 *  `confirmed` requires a confirmed onboarding record or the explicit
 *  legacy flag (host-confirmed native goal / v2 migration) — never mere
 *  node presence. A BTW promotion sets goalChangePending until onboarding
 *  confirms the replacement goal. */
/** Explicit legacy committed-goal predicate: a genuine v2 snapshot
 *  migrated to v3 carries a committed tree (nodes), no onboarding
 *  draft, and the migration marker. Such goals were already
 *  owner-committed before onboarding existed, so they may execute
 *  without a draft confirmation that can never be produced. */
export function isLegacyCommittedMigration(state: SmartTodoState): boolean {
	return state.migratedFromV2 === true && state.onboarding === null && state.nodes.length > 0 && state.legacyConfirmed === true;
}
export function stateExecutionAllowed(state: SmartTodoState, targetGoalId?: string): boolean {
	if (state.goalChangePending) return false;
	return protocolExecutionAllowed({
		committedGoalId: state.goalId ?? state.goal.nativeGoalId,
		initialized: state.nodes.length > 0,
		confirmed: state.onboarding?.status === "draft_confirmed" || state.legacyConfirmed === true || isLegacyCommittedMigration(state),
		activeDraft: state.onboarding,
		control: state.control,
		disabled: state.disabled,
		userDisabled: state.disabled,
	}, targetGoalId);
}

/** What still stands between the map and goal completion, by id. Empty = the
 *  goal may complete. Text is escaped and bounded (it reaches the model). */
export function completionBlockers(state: SmartTodoState): string[] {
	const out: string[] = [];
	for (const r of state.requirements) {
		if (r.status === "open") out.push(`requirement ${r.id} is not met: ${brief(r.text, 160)}${r.ownerCheck ? " (needs the owner's check)" : ""}`);
	}
	for (const n of state.nodes) {
		if (isUndecided(n.status)) out.push(`node ${n.id} is ${n.status} and undecided (accept or reject it with decide): ${brief(n.title, 160)}`);
	}
	for (const n of state.nodes) {
		if (n.id !== "t0" && isOpen(n.status) && !isUndecided(n.status)) out.push(`node ${n.id} is ${n.status}: ${brief(n.title, 160)}`);
	}
	for (const d of state.decisions) {
		if (decisionOpen(d)) out.push(`owner decision ${d.id} is unanswered: ${brief(d.question, 160)}`);
	}
	for (const report of stateUnhandledReports(state)) {
		out.push(`unhandled report for node ${report.nodeId}${report.reportId ? ` (${report.reportId})` : ""}: ${brief(report.reason, 240)}`);
	}
	// A bare `met` claim without a current verified record blocks
	// completion (A.2): claim status alone is not verification.
	for (const r of state.requirements) {
		if (r.status !== "met") continue;
		const current = state.verifications.find((v) => v.requirementId === r.id && v.status === "verified"
			&& v.validForGoalVersion === state.versions.goalVersion
			&& v.validForEvidenceVersion === state.versions.evidenceVersion
			&& v.requirementVersion === state.versions.requirementVersion);
		if (!current) out.push(`requirement ${r.id} is claimed met but has no current verified record`);
	}
	return out;
}

/** Root → node, inclusive. Empty for an unknown id. */
export function lineage(state: SmartTodoState, nodeId: string): SmartTodoNode[] {
	const out: SmartTodoNode[] = [];
	let cursor = findNode(state, nodeId);
	while (cursor) {
		out.unshift(cursor);
		cursor = cursor.parentId ? findNode(state, cursor.parentId) : undefined;
	}
	return out;
}

// ---------------------------------------------------------------------------
// mutate
// ---------------------------------------------------------------------------

const NODE_FIELDS = ["title", "kind", "purpose", "acceptance", "whyHere", "dependsOn", "serves", "parentId", "ownerCheck", "priority"] as const;

/** Internal state-machine ops: only trusted callers (host/index, judge
 *  pipeline, owner slash) may drive them. The public agent tool path
 *  (`mutate(..., "agent")`) must never synthesize host acks, cycles,
 *  authorizations, owner events or onboarding transitions. Use
 *  `mutateInternal` for trusted events. */
export const INTERNAL_OPS: readonly string[] = ["init", "completion", "cycle", "verification", "authorization", "resolve", "input", "control", "onboarding", "obligation", "acceptance"];

export function mutate(
	prev: SmartTodoState | undefined,
	params: unknown,
	limits: Limits,
	origin: "agent" | "user",
	requestExcerpt?: string,
): SmartTodoState {
	return runMutate(prev, params, limits, origin, false, requestExcerpt);
}

/** Trusted reducer entry for internal events (host acks, judge results,
 *  onboarding transitions, owner slash commands). Never callable with
 *  agent origin. Public agent work uses `mutate(..., "agent")`. */
export function mutateInternal(
	prev: SmartTodoState | undefined,
	params: unknown,
	limits: Limits,
	origin: "user" | "system" | "judge",
	requestExcerpt?: string,
): SmartTodoState {
	if (origin !== "user" && origin !== "system" && origin !== "judge") fail("trusted origin must be user, system or judge");
	// Node/goal-history origins use the agent enum; trusted host/judge
	// events attribute their content to the agent, not a new origin.
	return runMutate(prev, params, limits, origin === "user" ? "user" : "agent", true, requestExcerpt);
}

function runMutate(
	prev: SmartTodoState | undefined,
	params: unknown,
	limits: Limits,
	origin: "agent" | "user" | "system" | "judge",
	trusted: boolean,
	requestExcerpt?: string,
): SmartTodoState {
	checkLimits(limits);
	if (origin !== "agent" && origin !== "user" && origin !== "system" && origin !== "judge") fail("origin must be agent or user");
	// Node/goal-history origins use the agent enum (see mutateInternal);
	// system/judge events attribute their content to the agent.
	const nodeOrigin: "agent" | "user" = origin === "user" ? "user" : "agent";
	if (!isPlainObject(params) || !isNonEmptyString(params.op)) fail("params.op must be a non-empty string");
	const op = params.op;
	if (prev === undefined && op === "view") fail("no Smart TODO state to view");
	if (prev === undefined && op !== "init") fail(`cannot ${op} before init`);
	if (!trusted && INTERNAL_OPS.includes(op)) {
		fail(`${op} is an internal state-machine op: the agent cannot drive it directly (host/judge/owner events only)`);
	}
	if (USER_ONLY_OPS.includes(op) && origin !== "user") {
		fail(`${op} is the owner's call: the agent cannot ${op === "answer" ? "answer an owner decision" : "waive or edit a requirement"}`);
	}
	const state = prev as SmartTodoState;

	switch (op) {
		case "view":
			rejectUnknown(params, ["op"]);
			return state;
		case "init":
			return mutateInit(prev, params, limits, nodeOrigin, requestExcerpt);
		case "add": {
			const item = parseSpec(state, params, "add", { allowed: ["op", ...NODE_FIELDS] });
			const next = clone(state);
			appendBatch(next, [item], nodeOrigin, limits, next.seq + 1);
			return commit(next, limits);
		}
		case "done":
		case "drop":
		case "block":
		case "start":
		case "reopen":
		case "focus":
		case "note":
			return mutateNodeOp(state, params, op, nodeOrigin, limits);
		case "report": {
			rejectUnknown(params, ["op", "id", "result", "evidence", "method", "caveats", "discoveries"]);
			const node = requireNode(state, params.id);
			if (isUndecided(node.status)) fail(`cannot report on ${node.id}: it is ${node.status}, decide it first`);
			for (const field of ["result", "evidence", "method"] as const) {
				if (!isNonEmptyString(params[field])) fail(`report ${field} is required`);
			}
			return storeReport(state, node.id, normalizeReport(params), limits).state;
		}
		case "decide":
			return mutateDecide(state, params);
		case "req_add":
		case "req_met":
		case "req_waive":
		case "req_edit":
			return mutateRequirement(state, params, op, nodeOrigin);
		case "verification":
			return mutateVerification(state, params);
		case "waive":
			return mutateWaive(state, params);
		case "authorization":
			return mutateAuthorization(state, params, nodeOrigin);
		case "control":
			return mutateControl(state, params, nodeOrigin);
		case "input":
			return mutateInput(state, params);
		case "completion":
			return mutateCompletion(state, params);
		case "cycle":
			return mutateCycle(state, params);
		case "obligation":
			return mutateObligation(state, params);
		case "acceptance":
			return mutateAcceptance(state, params);
		case "onboarding":
			return mutateOnboarding(state, params, limits);
		case "resolve":
			return mutateResolve(state, params, origin);
		case "owner": {
			rejectUnknown(params, ["op", "question", "why", "options", "recommendation", "nodeId", "whoMustAct", "resolutionType"]);
			const question = checkString(params.question, "question", MAX_DECISION_QUESTION_CHARS, true);
			const why = checkString(params.why, "why", MAX_DECISION_WHY_CHARS, true);
			const recommendation = checkString(params.recommendation, "recommendation", MAX_DECISION_QUESTION_CHARS, false);
			const options = parseOptions(params.options, false);
			const nodeId = params.nodeId === undefined ? undefined : requireNode(state, params.nodeId).id;
			// Re-asking an open question is a no-op, not a second decision.
			if (duplicateDecision(state, question, nodeId !== undefined ? { nodeId } : undefined)) return state;
			if (state.decisions.length >= MAX_DECISIONS) fail(`too many owner decisions (max ${MAX_DECISIONS})`);
			const classification = parseDecisionClassification(params, question, why);
			const next = clone(state);
			pushDecision(next, { question, why, options, recommendation, nodeId, ...classification }, next.seq + 1);
			return commit(next);
		}
		case "answer": {
			rejectUnknown(params, ["op", "id", "answer", "ownerMessageId", "inputEventId", "expectedThreadSeq", "source", "deferResolution", "branchId", "goalId"]);
			const id = checkString(params.id, "id", MAX_REF_CHARS, true);
		// Atomic scope (A.5), fail closed: a committed state that carries
		// branch/goal identity requires the answer to carry the same
		// identity; an answer carrying scope against a state that lacks
		// it is rejected too (missing identity is never a wildcard).
		// Migrated v2 states are the one exception: v2 carried no
		// scope, so the canonical migration identity must not reject
		// every answer (BLOCKER 19). Scope is still checked when BOTH
		// sides name a non-migration identity.
		if (!state.migratedFromV2) {
			if (params.branchId !== undefined && state.branchId === undefined) fail(`answer branchId ${String(params.branchId)} has no matching current branch: state carries no branch identity`);
			if (params.goalId !== undefined && state.goalId === undefined) fail(`answer goalId ${String(params.goalId)} has no matching current goal: state carries no goal identity`);
			if (state.branchId !== undefined && params.branchId === undefined) fail("answer branchId is required: current state is branch-scoped");
			// goalId is auto-assigned on every init, so it only becomes a
			// required scope marker once the state is branch-scoped
			// (onboarding-confirmed identity).
			if (state.branchId !== undefined && state.goalId !== undefined && params.goalId === undefined) fail("answer goalId is required: current state is goal-scoped");
			if (params.branchId !== undefined && state.branchId !== undefined && params.branchId !== state.branchId) fail(`answer branchId ${String(params.branchId)} does not match current branch ${state.branchId}`);
			if (params.goalId !== undefined && state.goalId !== undefined && params.goalId !== state.goalId) fail(`answer goalId ${String(params.goalId)} does not match current goal ${state.goalId}`);
		} else {
			// Migrated states now carry a canonical goalId/branchId, so a
			// supplied scope must match them exactly; only a MISSING
			// scope is tolerated (legacy clients that never knew it).
			if (params.branchId !== undefined && state.branchId !== undefined && params.branchId !== state.branchId) fail(`answer branchId ${String(params.branchId)} does not match current branch ${state.branchId}`);
			if (params.goalId !== undefined && state.goalId !== undefined && params.goalId !== state.goalId) fail(`answer goalId ${String(params.goalId)} does not match current goal ${state.goalId}`);
		}
			const answer = checkString(params.answer, "answer", MAX_OWNER_ANSWER_CHARS, true);
			const inputEventId = checkString(params.inputEventId, "inputEventId", 200, false);
			const ownerMessageId = checkString(params.ownerMessageId, "ownerMessageId", 200, false);
			const source = checkString(params.source, "source", 200, false);
			if (params.expectedThreadSeq !== undefined
				&& (typeof params.expectedThreadSeq !== "number" || !Number.isInteger(params.expectedThreadSeq) || params.expectedThreadSeq < 0)) {
				fail("expectedThreadSeq must be a non-negative integer");
			}
			const expectedThreadSeq = params.expectedThreadSeq as number | undefined;
			const decision = state.decisions.find((d) => d.id === id);
			if (!decision) fail(`unknown owner decision id: ${id}`);
			// Idempotency first (A.5, route pre-check order): a thread
			// message already committed for this inputEventId is the
			// answer, whatever the decision has since become. Return the
			// input state untouched — no duplicate message, no version
			// bump — so re-delivery is a no-op, not a second answer.
			if (inputEventId !== undefined && decision.thread.some((m) => m.evidence === inputEventId || m.inputEventId === inputEventId)) {
				return state;
			}
			if (!decisionOpen(decision)) fail(`owner decision ${id} is already answered`);
			if (decision.status !== "waiting_owner") fail(`owner decision ${id} is waiting on the agent, not the owner`);
			// Atomic conflict check against the thread this answer was
			// written against: last committed thread seq, 0 when empty.
			// A mismatch leaves the input state untouched (the route maps
			// this rejection to 409).
			const currentThreadSeq = decision.thread.reduce((max, m) => Math.max(max, m.seq), 0);
			if (expectedThreadSeq !== undefined && expectedThreadSeq !== currentThreadSeq) {
				fail(`stale expectedThreadSeq for ${id}: expected ${currentThreadSeq}`);
			}
		const next = clone(state);
		const target = next.decisions.find((d) => d.id === id) as SmartTodoOwnerDecision;
		const seq = next.seq + 1;
		// Bounded working projection (BLOCKER 21): the live state is
		// hard-capped at 48 KiB, so a 10k Chinese answer stored twice
		// (thread + mirror) would overflow it. The thread/answer hold a
		// 4000-char projection and the full authoritative text stays in
		// the durable owner-input record (journal OWNER_INPUT entry /
		// store owner_message), referenced by fullTextRef.
		const projected = answer.length > 4000 ? clip(answer, 4000) : answer;
		target.thread = [...target.thread, {
			seq, role: "owner" as const, text: projected,
			messageId: `${id}:${seq}`,
			...(inputEventId !== undefined ? { evidence: inputEventId, inputEventId } : ownerMessageId !== undefined ? { evidence: ownerMessageId } : {}),
			...(ownerMessageId !== undefined ? { sourceOwnerMessageId: ownerMessageId, ownerMessageId } : {}),
			...(source !== undefined ? { source, via: source } : {}),
			...(expectedThreadSeq !== undefined ? { expectedThreadSeq } : {}),
			...(projected !== answer ? { truncated: true, fullTextRef: inputEventId ?? ownerMessageId } : {}),
			createdAt: "",
		}];
		target.answer = projected;
			if (params.deferResolution === true) {
				target.status = "waiting_agent";
			} else {
				target.status = "resolved";
				target.resolution = { by: "owner", text: answer, reasoning: answer, seq };
			}
			next.versions = bumpVersion(next.versions, "threadVersion");
			return commit(next);
		}
		case "btw_add": {
			rejectUnknown(params, ["op", "question"]);
			const question = checkString(params.question, "question", MAX_BTW_QUESTION_CHARS, true);
			const next = clone(state);
			const seq = next.seq + 1;
			if (next.btw.length >= MAX_BTW) {
				const dropIndex = next.btw.findIndex((entry) => entry.status === "superseded" || entry.status === "answered" || entry.status === "promoted");
				if (dropIndex < 0) fail(`too many BTW side-track entries (max ${MAX_BTW})`);
				next.btw.splice(dropIndex, 1);
			}
			next.btw.push({ id: nextSerialId("b", next.btw), question, status: "open", createdSeq: seq, updatedSeq: seq });
			return commit(next);
		}
		case "btw_answer": {
			rejectUnknown(params, ["op", "id", "answer", "model"]);
			const id = checkString(params.id, "id", MAX_REF_CHARS, true);
			const answer = checkString(params.answer, "answer", MAX_BTW_ANSWER_CHARS, true);
			const model = checkString(params.model, "model", MAX_REF_CHARS, false);
			const entry = state.btw.find((b) => b.id === id);
			if (!entry) fail(`unknown BTW id: ${id}`);
			if (entry.status !== "open") fail(`BTW ${id} is ${entry.status}, not open`);
			const next = clone(state);
			const target = next.btw.find((b) => b.id === id) as SmartTodoBtw;
			target.answer = answer;
			target.status = "answered";
			if (model) target.model = model;
			target.updatedSeq = next.seq + 1;
			return commit(next);
		}
		case "btw_promote": {
			rejectUnknown(params, ["op", "id"]);
			const id = checkString(params.id, "id", MAX_REF_CHARS, true);
			const entry = state.btw.find((b) => b.id === id);
			if (!entry) fail(`unknown BTW id: ${id}`);
			if (entry.status === "promoted") fail(`BTW ${id} is already the mainline`);
			if (entry.status === "superseded") fail(`BTW ${id} is superseded history, not a direction`);
			const next = clone(state);
			const seq = next.seq + 1;
			const target = next.btw.find((b) => b.id === id) as SmartTodoBtw;
			target.status = "promoted";
			target.updatedSeq = seq;
			const previous = next.mainline;
			// The old mainline becomes side-track history; the task tree and
			// the goal are untouched — only the direction pointer moves.
			if (previous.text && previous.text !== target.question) {
				if (next.btw.length >= MAX_BTW) {
					const dropIndex = next.btw.findIndex((b) => b.status === "superseded" || b.status === "answered");
					if (dropIndex >= 0) next.btw.splice(dropIndex, 1);
				}
				if (next.btw.length < MAX_BTW) {
					next.btw.push({ id: nextSerialId("b", next.btw), question: previous.text, status: "superseded", createdSeq: seq, updatedSeq: seq, promotedFrom: id });
				}
			}
			next.mainline = { text: clip(target.question, MAX_MAINLINE_CHARS), seq, btwId: id };
			// Promotion changes direction only; execution stays gated until
			// onboarding confirms the replacement goal (2A.5).
			next.goalChangePending = true;
			next.audit = [...next.audit, { seq, kind: "promote" as const, fromBtw: id, from: previous.text, to: target.question }].slice(-MAX_AUDIT);
			return commit(next);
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
	const goalText = params.goal !== undefined ? checkString(params.goal, "goal", 4000, true) : undefined;
	if (requestExcerpt !== undefined && typeof requestExcerpt !== "string") fail("requestExcerpt must be a string");
	const cleanExcerpt = requestExcerpt && requestExcerpt.trim().length > 0 ? redactExcerpt(requestExcerpt.trim()) : undefined;
	if (params.items !== undefined && !Array.isArray(params.items)) fail("items must be an array");
	const rawItems = (params.items ?? []) as unknown[];
	const parseItems = (state: SmartTodoState) => rawItems.map((raw) => parseSpec(state, raw, "init item", { allowed: ["ref", ...NODE_FIELDS] }));

	const root = prev?.nodes[0];
	// No state yet, or a terminated native goal being replaced by a plugin map.
	if (prev === undefined || (goalText !== undefined && prev.goal.source === "native" && isTerminal((root as SmartTodoNode).status))) {
		if (goalText === undefined) fail("init requires a goal when no state exists");
		const state = emptyState();
		const seq = prev ? prev.seq + 1 : 1;
		state.seq = seq;
		state.revision = prev ? prev.revision + 1 : 1;
		state.versions = { ...emptyVersions(), inputSeq: seq, inputWatermark: seq, businessVersion: 1, goalVersion: 1, projectionVersion: state.revision };
		state.vision = { original: goalText, successCriteria: [], constraints: [], ownerMessages: [], updatedSeq: seq };
		state.control = freshControl(seq, "init");
		state.goalId = prev?.goalId ?? `plugin-${seq}`;
		state.legacyConfirmed = true;
		state.goalChangePending = false;
		state.mainline = { text: clip(goalText, MAX_MAINLINE_CHARS), seq };
		state.goal = { source: "plugin", text: goalText, ...(cleanExcerpt ? { requestExcerpt: cleanExcerpt } : {}) };
		const language = detectLanguage(goalText) ?? detectLanguage(cleanExcerpt ?? "");
		if (language) state.language = language;
		state.goalHistory = [...(prev?.goalHistory ?? []), { text: goalText, seq, origin }].slice(-20);
		if (prev) state.spend = { ...prev.spend };
		state.nodes = [makeRoot(goalText, origin, seq, "in_progress")];
		const items = parseItems(state);
		if (items.length > 0) appendBatch(state, items, origin, limits, seq);
		state.pendingContext = true;
		ensureFits(state, limits);
		return state;
	}

	if (goalText !== undefined && prev.goal.source === "native" && goalText !== prev.goal.text) {
		fail("cannot overwrite a native goal with init; change it with the native goal control");
	}
	const items = parseItems(prev);
	const next = clone(prev);
	const seq = next.seq + 1;
	if (goalText !== undefined && goalText !== prev.goal.text) {
		next.goal = { ...next.goal, text: goalText };
		next.goalHistory = [...next.goalHistory, { text: goalText, seq, origin }].slice(-20);
		next.nodes[0].title = goalText;
		next.nodes[0].updatedSeq = seq;
		if (next.mainline.text === prev.goal.text) next.mainline = { text: clip(goalText, MAX_MAINLINE_CHARS), seq };
	}
	if (cleanExcerpt !== undefined) next.goal = { ...next.goal, requestExcerpt: cleanExcerpt };
	next.legacyConfirmed = true;
	next.goalChangePending = false;
	if (items.length > 0) appendBatch(next, items, origin, limits, seq);
	return settle(prev, next);
}

function requireNode(state: SmartTodoState, id: unknown): SmartTodoNode {
	const nodeId = checkString(id, "id", MAX_REF_CHARS, true);
	const node = findNode(state, nodeId);
	if (!node) fail(`unknown node id: ${nodeId}`);
	return node;
}

function mutateNodeOp(prev: SmartTodoState, params: Record<string, unknown>, op: string, origin: "agent" | "user", limits: Limits): SmartTodoState {
	const fields: Record<string, string[]> = {
		done: ["evidence", "ownerEnded", "ownerEventId"], drop: ["rationale", "evidence"], block: ["rationale"],
		start: [], reopen: [], focus: [], note: ["text"],
	};
	rejectUnknown(params, ["op", "id", "priority", ...fields[op]]);
	const node = requireNode(prev, params.id);
	if (node.id === "t0" && op !== "note" && op !== "focus" && prev.goal.source === "native") {
		fail("the native root is read-only: use `goal` complete or the goal control");
	}
	if (node.id !== "t0" && isTerminal(prev.nodes[0].status)) fail("the goal is closed");
	const undecided = (verb: string) => {
		if (isUndecided(node.status)) fail(`cannot ${verb} ${node.id}: it is ${node.status} — accept or reject it with decide first`);
	};
	const priority = checkPriority(params.priority);
	const next = clone(prev);
	const seq = next.seq + 1;
	const target = findNode(next, node.id) as SmartTodoNode;
	target.updatedSeq = seq;
	if (priority) target.priority = priority;

	switch (op) {
		case "focus": {
			if (isTerminal(node.status)) fail(`cannot focus ${node.id}: node is ${node.status}`);
			undecided("focus");
			next.focus = node.id;
			break;
		}
		case "start": {
			if (node.id === "t0") fail("cannot start the root: it follows the native/plugin goal");
			if (isTerminal(node.status)) fail(`cannot start ${node.id}: node is ${node.status} (reopen it first)`);
			undecided("start");
			target.status = "in_progress";
			break;
		}
		case "block": {
			// `start` refuses the root, so a blocked root could never resume.
			if (node.id === "t0") fail("cannot block the root: it follows the native/plugin goal");
			if (isTerminal(node.status)) fail(`cannot block ${node.id}: node is ${node.status}`);
			undecided("block");
			target.rationale = checkString(params.rationale, "rationale", MAX_RATIONALE_CHARS, true);
			target.status = "blocked";
			break;
		}
		case "done": {
			if (node.status === "dropped") fail(`cannot complete ${node.id}: node is dropped (reopen it first)`);
			undecided("complete");
			if (node.status === "completed") {
				// Idempotent: refresh evidence only, never move
				// updatedSeq past completedSeq (a late-report flag).
				target.updatedSeq = node.updatedSeq;
				if (params.evidence !== undefined) target.evidence = checkString(params.evidence, "evidence", MAX_EVIDENCE_CHARS, true);
				break;
			}
			// A level is never closed on "the task finished": say what proves it.
			target.evidence = checkString(params.evidence, "evidence", MAX_EVIDENCE_CHARS, true);
			const openDescendants = descendantsOf(prev, node.id).filter((d) => isOpen(d.status));
			if (openDescendants.length > 0) {
				fail(`cannot complete ${node.id}: open descendants ${openDescendants.map((d) => `${d.id} (${d.status})`).join(", ")}`);
			}
			if (node.ownerCheck && origin === "agent" && !prev.decisions.some((d) => d.nodeId === node.id && decisionResolved(d) && d.resolutionType !== "objective_evidence" && (d.resolutionType !== "explicit_authorization" || prev.authorizations.some((a) => a.status === "active" && a.source !== "judge" && (a.target === node.id || a.target === `node:${node.id}` || a.target === d.id))))) {
				fail(`cannot complete ${node.id}: it needs the owner's check — prepare the material, file it with owner {nodeId: "${node.id}"} and wait for the answer`);
			}
			if (node.id === "t0") {
				const blockers = completionBlockers(prev);
				if (blockers.length > 0) fail(`cannot complete the goal: ${blockers.join("; ")}`);
				// Root close needs acknowledged completion, except the
				// authenticated owner-ended exception (A.1): only an
				// owner-origin call citing a recorded APPLIED owner input
				// event may use it. A bare agent-supplied ownerEnded flag
				// is never authority.
				if (prev.completion.summaryState !== "acked") {
					const ownerEventId = typeof params.ownerEventId === "string" ? params.ownerEventId.trim() : "";
					const recorded = ownerEventId ? prev.inputs.find((e) => e.eventId === ownerEventId && e.state === "applied") : undefined;
					if (params.ownerEnded !== true || origin !== "user" || !recorded) {
						fail("cannot complete the goal: summary is not acked (complete the summary flow first, or an owner must end the goal via a recorded owner input)");
					}
				}
			}
			target.status = "completed";
			target.completedSeq = seq;
			// Parents auto-close deterministically in commit's reconcile
			// scan (R4) when every child is terminal; an explicit `done`
			// on an already auto-closed node stays idempotent above.
			break;
		}
		case "drop": {
			// The root is not a public drop target: dropping it would close
			// the goal without completion authority. Native goals drop via
			// the goal control; plugin goals close via acked completion.
			if (node.id === "t0") fail("cannot drop the root: the goal closes only through acked completion or the native goal control");
			if (node.status === "completed") fail(`cannot drop ${node.id}: node is completed (reopen it first)`);
			if (params.evidence !== undefined) target.evidence = checkString(params.evidence, "evidence", MAX_EVIDENCE_CHARS, true);
			if (node.status === "dropped") {
				if (params.rationale !== undefined) target.rationale = checkString(params.rationale, "rationale", MAX_RATIONALE_CHARS, true);
				break;
			}
			target.rationale = checkString(params.rationale, "rationale", MAX_RATIONALE_CHARS, true);
			dropBranch(next, target, seq);
			break;
		}
		case "reopen": {
			if (!isTerminal(node.status)) break; // reopening an open node is a no-op
			// R5: reopen the node and its terminal ancestors (root
			// excluded) and invalidate verification/completion that
			// depended on the old closure. An explicit reopen of the
			// root itself still follows the old direct rule.
			if (node.id === "t0") {
				target.status = "in_progress";
				delete target.completedSeq;
				invalidateForReopen(next, seq);
				// Review6 #17: a reopened node counts as open work — the cap applies.
				if (openCount(next) > limits.maxNodes) fail(`map is full (${limits.maxNodes} open nodes)`);
			} else if (reopenChain(next, node.id, seq)) {
				invalidateForReopen(next, seq);
				if (openCount(next) > limits.maxNodes) fail(`map is full (${limits.maxNodes} open nodes)`);
			}
			break;
		}
		case "note": {
			target.evidence = checkString(params.text, "text", MAX_EVIDENCE_CHARS, true);
			break;
		}
		default:
			return fail(`unknown op: ${op}`);
	}
	return settle(prev, next);
}

function dropBranch(next: SmartTodoState, target: SmartTodoNode, seq: number): void {
	for (const node of [target, ...descendantsOf(next, target.id).filter((d) => isOpen(d.status))]) {
		node.status = "dropped";
		delete node.completedSeq;
		node.updatedSeq = seq;
	}
	// #219-1: a judgement obligation whose subject was dropped is dead work.
	// Terminalize the live records (pending/running) with the state-legal
	// terminal mapping — the reducer-side equivalent of index.ts
	// `terminalRecord` (triage/thread/owner_need → stale, everything else →
	// failed, attempts raised to the retry limit so a later refill pass
	// keeps the record terminal instead of requeueing it). Never `done`:
	// the judgement did not succeed, it lost its subject.
	const limit = 1 + (next.cycle?.maxJudgeRetries ?? 2);
	const droppedIds = new Set([target.id, ...descendantsOf(next, target.id).map((d) => d.id)]);
	for (const obligation of next.obligations) {
		if ((obligation.status !== "pending" && obligation.status !== "running") || !droppedIds.has(obligation.subjectId)) continue;
		obligation.status = obligation.kind === "triage" || obligation.kind === "thread" || obligation.kind === "owner_need" ? "stale" : "failed";
		(obligation as unknown as Record<string, unknown>).terminalReason = "subject_dropped";
		obligation.attempts = Math.max(obligation.attempts, limit);
	}
}

function mutateDecide(prev: SmartTodoState, params: Record<string, unknown>): SmartTodoState {
	rejectUnknown(params, ["op", "decisions"]);
	if (!Array.isArray(params.decisions) || params.decisions.length === 0) fail("decisions must be a non-empty array of {id, accept, reason?}");
	const seen = new Set<string>();
	const parsed = params.decisions.map((raw) => {
		if (!isPlainObject(raw)) fail("each decision must be an object {id, accept, reason?}");
		rejectUnknown(raw, ["id", "accept", "reason"]);
		const id = checkString(raw.id, "decision id", MAX_REF_CHARS, true);
		if (seen.has(id)) fail(`duplicate decision for ${id}`);
		seen.add(id);
		if (typeof raw.accept !== "boolean") fail(`decision ${id}: accept must be a boolean`);
		const why = checkString(raw.reason, `decision ${id} reason`, MAX_RATIONALE_CHARS, false);
		if (!raw.accept && why === undefined) fail(`decision ${id}: rejecting requires a reason`);
		return { id, accept: raw.accept, why };
	});
	const next = clone(prev);
	const seq = next.seq + 1;
	// Parents first, so a parent and its child can be accepted in one batch.
	for (const item of [...parsed].sort((a, b) => depthOf(a.id) - depthOf(b.id))) {
		const node = findNode(next, item.id);
		if (!node) fail(`unknown node id: ${item.id}`);
		if (!isUndecided(node.status)) fail(`cannot decide ${item.id}: node is ${node.status}, not candidate/proposed`);
		node.updatedSeq = seq;
		if (!item.accept) {
			node.rationale = item.why as string;
			dropBranch(next, node, seq);
			continue;
		}
		const parent = findNode(next, node.parentId as string) as SmartTodoNode;
		if (isUndecided(parent.status)) fail(`cannot accept ${item.id}: decide its parent ${parent.id} first`);
		if (isTerminal(parent.status)) fail(`cannot accept ${item.id}: parent ${parent.id} is ${parent.status} (reopen it first)`);
		node.status = "pending";
	}
	return commit(next);
}

function parseSource(raw: unknown): { kind: SmartTodoRequirement["source"]["kind"]; ref?: string } {
	const value = typeof raw === "string" ? { kind: raw } : raw;
	if (!isPlainObject(value) || !SOURCE_KINDS.includes(value.kind as string)) fail("source.kind must be one of goal, owner_message, document");
	const ref = checkString(value.ref, "source.ref", MAX_REF_CHARS, false);
	return { kind: value.kind as SmartTodoRequirement["source"]["kind"], ...(ref !== undefined && { ref }) };
}

function requireRequirement(state: SmartTodoState, id: unknown): SmartTodoRequirement {
	const requirementId = checkString(id, "id", MAX_REF_CHARS, true);
	const requirement = state.requirements.find((r) => r.id === requirementId);
	if (!requirement) fail(`unknown requirement id: ${requirementId}`);
	return requirement;
}

function mutateRequirement(prev: SmartTodoState, params: Record<string, unknown>, op: string, origin: "agent" | "user"): SmartTodoState {
	const next = clone(prev);
	const seq = next.seq + 1;
	switch (op) {
		case "req_add": {
			rejectUnknown(params, ["op", "text", "quote", "source", "ownerCheck"]);
			const text = checkString(params.text, "text", MAX_REQUIREMENT_TEXT_CHARS, true);
			const quote = checkString(params.quote, "quote (the owner's verbatim words)", MAX_REQUIREMENT_QUOTE_CHARS, true);
			const source = parseSource(params.source);
			if (params.ownerCheck !== undefined && typeof params.ownerCheck !== "boolean") fail("ownerCheck must be a boolean");
			const duplicate = prev.requirements.find((r) => normalizeKey(r.text) === normalizeKey(text));
			if (duplicate) fail(`requirement already recorded as ${duplicate.id}`);
			if (prev.requirements.length >= MAX_REQUIREMENTS) fail(`too many requirements (max ${MAX_REQUIREMENTS})`);
			next.requirements.push({
				id: nextSerialId("R", next.requirements), text, quote, source: { ...source, seq },
				origin: origin === "user" ? "owner" : "agent", status: "open", subjectRevision: 1,
				...(params.ownerCheck === true && { ownerCheck: true }),
			});
			next.versions = bumpVersion(next.versions, "requirementVersion");
			break;
		}
		case "req_met": {
			rejectUnknown(params, ["op", "id", "evidence", "nodes", "decisionId"]);
			const requirement = requireRequirement(next, params.id);
			if (requirement.status === "waived") fail(`requirement ${requirement.id} is waived`);
			const evidence = checkString(params.evidence, "evidence", MAX_EVIDENCE_CHARS, true);
			let nodes: string[] | undefined;
			if (params.nodes !== undefined) {
				if (!Array.isArray(params.nodes)) fail("nodes must be an array of node ids");
				nodes = [...new Set(params.nodes.map((id) => requireNode(prev, id).id))];
				const open = nodes.filter((id) => isOpen((findNode(prev, id) as SmartTodoNode).status));
				if (open.length > 0) fail(`requirement ${requirement.id} cannot be met while its nodes are open: ${open.join(", ")}`);
			}
			if (requirement.ownerCheck && origin === "agent") {
				// Only the owner can judge it: the agent must cite a resolved
				// decision whose resolutionType is owner-backed AND, for an
				// authorization decision, an active owner authorization
				// targeting exactly this requirement. Any resolved decision
				// (objective evidence, another requirement's grant, a refusal
				// recorded as resolved) never suffices.
				const decisionId = checkString(params.decisionId, "decisionId", MAX_REF_CHARS, false);
				const decision = decisionId === undefined ? undefined : prev.decisions.find((d) => d.id === decisionId);
				if (!decision || !decisionResolved(decision)) {
					fail(`requirement ${requirement.id} needs the owner's check: file it with owner, then pass the answered decisionId`);
				}
				if (decision.requirementId !== undefined && decision.requirementId !== requirement.id) {
					fail(`decision ${decision.id} is bound to requirement ${decision.requirementId}, not ${requirement.id}`);
				}
				if (decision.resolutionType === "objective_evidence") {
					fail(`requirement ${requirement.id} needs the owner's check: objective_evidence resolution ${decision.id} is not an owner check`);
				}
				if (decision.resolutionType === "explicit_authorization") {
					const grant = prev.authorizations.some((a) => a.status === "active" && a.source !== "judge" && authorizationTargetMatches(a.target, { requirementId: requirement.id, decisionId: decision.id }) && (a.action.trim() !== "" || a.scope.length > 0));
					if (!grant) {
						fail(`requirement ${requirement.id} needs the owner's check: decision ${decision.id} has no active owner authorization targeting ${requirement.id}`);
					}
				}
			}
			requirement.status = "met";
			requirement.evidence = evidence;
			if (nodes && nodes.length > 0) requirement.nodes = nodes;
			next.versions = bumpVersion(bumpVersion(next.versions, "requirementVersion"), "evidenceVersion");
			break;
		}
		case "req_waive": {
			rejectUnknown(params, ["op", "id", "reason", "ownerMessageId"]);
			const requirement = requireRequirement(next, params.id);
			const why = checkString(params.reason, "reason", MAX_EVIDENCE_CHARS, false);
			// Owner-only op; the call must cite the recorded owner input
			// (the slash path records first). No synthetic identity.
			const sourceOwnerMessageId = checkString(params.ownerMessageId, "ownerMessageId", 200, true);
			// Per-requirement waiver version; waiving never bumps the
			// global requirementVersion, so other requirements' records
			// and earlier waivers stay current.
			const waiver = waiverFor(requirement, sourceOwnerMessageId, "waive", [requirement.id]);
			requirement.status = "waived";
			requirement.waiver = waiver;
			if (why !== undefined) requirement.evidence = why;
			next.verifications = [...next.verifications.filter((v) => v.requirementId !== requirement.id), {
				requirementId: requirement.id, requirementVersion: waiver.version, kind: requirement.kind ?? "deliverable", status: "waived",
				evidenceRefs: [{ id: sourceOwnerMessageId, kind: "owner_message", locator: sourceOwnerMessageId }],
				counterEvidenceRefs: [], verifiedBy: "owner" as const, verifiedAt: "", waiver,
				validForGoalVersion: next.versions.goalVersion, validForEvidenceVersion: next.versions.evidenceVersion,
			}];
			break;
		}
		case "req_edit": {
			rejectUnknown(params, ["op", "id", "text", "quote"]);
			const requirement = requireRequirement(next, params.id);
			const text = checkString(params.text, "text", MAX_REQUIREMENT_TEXT_CHARS, false);
			const quote = checkString(params.quote, "quote", MAX_REQUIREMENT_QUOTE_CHARS, false);
			if (text === undefined && quote === undefined) fail("req_edit needs text and/or quote");
			if ((text !== undefined && text !== requirement.text) || (quote !== undefined && quote !== requirement.quote)) {
				clearWaiverOnSubjectChange(next, requirement);
			}
			if (text !== undefined) requirement.text = text;
			if (quote !== undefined) requirement.quote = quote;
			// The statement changed: earlier "met" evidence no longer proves it.
			if (text !== undefined && requirement.status === "met") requirement.status = "open";
			if (text !== undefined) next.versions = bumpVersion(next.versions, "requirementVersion");
			break;
		}
		default:
			return fail(`unknown op: ${op}`);
	}
	return settle(prev, next);
}

// ---------------------------------------------------------------------------
// Protocol v3 ops (verification / waive / authorization / control / input /
// completion / cycle / obligation / onboarding / resolve)
// ---------------------------------------------------------------------------

function stringArrayParam(params: Record<string, unknown>, key: string, max = 32): string[] {
	const raw = params[key];
	if (raw === undefined) return [];
	if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string" || item.trim() === "") || raw.length > max) fail(`${key} must be an array of non-empty strings`);
	return [...new Set(raw as string[])];
}

function parseEvidenceRefs(raw: unknown): RequirementVerification["evidenceRefs"] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) fail("evidenceRefs must be an array");
	return raw.map((item) => {
		if (!isPlainObject(item) || !isNonEmptyString(item.id) || !EVIDENCE_REF_KINDS.includes(item.kind as string) || typeof item.locator !== "string") {
			fail("evidenceRefs entries need id, kind (report|verdict|owner_message|artifact) and locator");
		}
		return { id: item.id as string, kind: item.kind as RequirementVerification["evidenceRefs"][number]["kind"], locator: item.locator as string };
	});
}

function parseWaiver(raw: unknown, requirement: SmartTodoRequirement): RequirementWaiver {
	if (!isPlainObject(raw)) fail("waiver must be an object");
	const waiver = {
		sourceOwnerMessageId: checkString(raw.sourceOwnerMessageId, "waiver.sourceOwnerMessageId", 200, true),
		action: checkString(raw.action, "waiver.action", 400, true),
		scope: stringArrayParam(raw as Record<string, unknown>, "scope"),
		version: counter(raw.version) ? raw.version as number : fail("waiver.version must be a non-negative integer"),
		subjectRevision: raw.subjectRevision === undefined ? (requirement.subjectRevision ?? 1) : counter(raw.subjectRevision) ? raw.subjectRevision as number : fail("waiver.subjectRevision must be a non-negative integer"),
	} as RequirementWaiver;
	if (waiver.scope.length === 0) fail("waiver.scope must be non-empty");
	if (!waiver.scope.includes(requirement.id)) fail("waiver.scope must include the requirement id");
	if (waiver.version !== nextWaiverVersion(requirement.waiver)) fail("waiver.version must be the requirement's next waiver version");
	if (waiver.subjectRevision !== (requirement.subjectRevision ?? 1)) fail("waiver.subjectRevision does not match the requirement's current subject");
	return waiver;
}

function mutateVerification(prev: SmartTodoState, params: Record<string, unknown>): SmartTodoState {
	rejectUnknown(params, ["op", "requirementId", "id", "kind", "status", "evidenceRefs", "counterEvidenceRefs", "verifiedBy", "verifiedAt", "validForGoalVersion", "validForEvidenceVersion", "requirementVersion", "note", "waiver", "issuedAt", "expiresAt", "endpoint", "profile", "availability", "method", "evidence", "source"]);
	const requirement = requireRequirement(prev, params.requirementId ?? params.id);
	const kind = REQUIREMENT_KINDS.includes(params.kind as string) ? params.kind as RequirementKind : fail("kind must be one of deliverable, test_conclusion, product_property, method_compliance, authorization, subjective");
	const status = VERIFICATION_STATUSES.includes(params.status as string) ? params.status as RequirementVerification["status"] : fail("status must be one of unverified, verified, failed, waived, inconclusive");
	const verifiedBy = VERIFIED_BY.includes(params.verifiedBy as string) ? params.verifiedBy as RequirementVerification["verifiedBy"]
		: VERIFIED_BY.includes(params.source as string) ? params.source as RequirementVerification["verifiedBy"]
		: fail("verifiedBy must be judge, owner or evidence (source alias accepted)");
	const verifiedAt = checkString(params.verifiedAt, "verifiedAt", 100, true);
	for (const key of ["validForGoalVersion", "validForEvidenceVersion", "requirementVersion"] as const) {
		if (!counter(params[key])) fail(`${key} must be a non-negative integer`);
	}
	if (params.validForGoalVersion !== prev.versions.goalVersion) fail("validForGoalVersion is stale");
	if (params.validForEvidenceVersion !== prev.versions.evidenceVersion) fail("validForEvidenceVersion is stale");
	if (params.requirementVersion !== prev.versions.requirementVersion) fail("requirementVersion is stale");
	let evidenceRefs = parseEvidenceRefs(params.evidenceRefs);
	if (evidenceRefs.length === 0 && isNonEmptyString(params.evidence)) evidenceRefs = [{ id: params.evidence as string, kind: "artifact", locator: params.evidence as string }];
	if (status === "verified" && evidenceRefs.length === 0) fail("verified verification requires evidenceRefs or evidence");
	const counterEvidenceRefs = stringArrayParam(params, "counterEvidenceRefs");
	const noteParts = [typeof params.note === "string" ? params.note : undefined, typeof params.method === "string" ? `method: ${params.method}` : undefined].filter(Boolean) as string[];
	const waiver = params.waiver !== undefined ? parseWaiver(params.waiver, requirement) : undefined;
	if (status === "waived" && (!waiver || verifiedBy !== "owner")) fail("waived verification requires verifiedBy owner and a waiver with an owner source");
	if (status === "verified" && (kind === "authorization" || kind === "subjective") && verifiedBy !== "owner") fail(`${kind} verification requires verifiedBy owner: a judge or evidence cannot substitute for the owner's behaviour or words`);
	const record: RequirementVerification = {
		requirementId: requirement.id, requirementVersion: waiver ? waiver.version : params.requirementVersion as number, kind, status,
		evidenceRefs, counterEvidenceRefs, verifiedBy, verifiedAt,
		validForGoalVersion: params.validForGoalVersion as number, validForEvidenceVersion: params.validForEvidenceVersion as number,
		...(noteParts.length ? { note: noteParts.join(" ") } : {}),
		...(waiver ? { waiver } : {}),
		...(isNonEmptyString(params.issuedAt) && { issuedAt: params.issuedAt as string }),
		...(isNonEmptyString(params.expiresAt) && { expiresAt: params.expiresAt as string }),
		...(isNonEmptyString(params.endpoint) && { endpoint: params.endpoint as string }),
		...(isNonEmptyString(params.profile) && { profile: params.profile as string }),
		...(isNonEmptyString(params.availability) && { availability: params.availability as string }),
	};
	const next = clone(prev);
	next.verifications = [...next.verifications.filter((v) => v.requirementId !== requirement.id), record];
	return commit(next);
}

function mutateWaive(prev: SmartTodoState, params: Record<string, unknown>): SmartTodoState {
	rejectUnknown(params, ["op", "id", "requirementId", "sourceOwnerMessageId", "action", "scope"]);
	const requirement = requireRequirement(prev, params.id ?? params.requirementId);
	const sourceOwnerMessageId = checkString(params.sourceOwnerMessageId, "sourceOwnerMessageId", 200, true);
	const action = checkString(params.action, "action", 400, true);
	const scope = stringArrayParam(params, "scope");
	if (scope.length === 0) fail("waive requires a non-empty scope");
	if (!scope.includes(requirement.id)) fail("waive scope must include the requirement id");
	const next = clone(prev);
	const waiver = waiverFor(requirement, sourceOwnerMessageId, action, scope);
	const target = next.requirements.find((r) => r.id === requirement.id) as SmartTodoRequirement;
	target.status = "waived";
	target.waiver = waiver;
	next.verifications = [...next.verifications.filter((v) => v.requirementId !== requirement.id), {
		requirementId: requirement.id, requirementVersion: waiver.version, kind: target.kind ?? "deliverable", status: "waived",
		evidenceRefs: [{ id: sourceOwnerMessageId, kind: "owner_message", locator: sourceOwnerMessageId }],
		counterEvidenceRefs: [], verifiedBy: "owner" as const, verifiedAt: "", waiver,
		validForGoalVersion: next.versions.goalVersion, validForEvidenceVersion: next.versions.evidenceVersion,
	}];
	return commit(next);
}

function mutateAuthorization(prev: SmartTodoState, params: Record<string, unknown>, origin: "agent" | "user"): SmartTodoState {
	rejectUnknown(params, ["op", "action", "id", "ownerMessageId", "inputEventId", "target", "scope", "revokedBy", "source"]);
	if (params.action === "revoke") {
		if (origin !== "user" && !isNonEmptyString(params.ownerMessageId)) fail("revoking an authorization requires the owner's call or an owner message id");
		const id = checkString(params.id, "id", 100, true);
		const auth = prev.authorizations.find((a) => a.id === id);
		if (!auth) fail(`unknown authorization id: ${id}`);
		if (auth.status !== "active") fail(`authorization ${id} is ${auth.status}`);
		const next = clone(prev);
		const target = next.authorizations.find((a) => a.id === id) as OwnerAuthorization;
		target.status = "revoked";
		if (isNonEmptyString(params.revokedBy)) target.revokedBy = params.revokedBy as string;
		return commit(next);
	}
		if (params.source === "judge") fail("a judge cannot be the source of an authorization");
		if (origin !== "user" && !isNonEmptyString(params.ownerMessageId)) fail("an authorization requires the owner's call or an owner message id");
		// Owner-origin event with exact action/target binding: when the
		// caller cites an inputEventId it must resolve to a recorded
		// APPLIED input; a non-owner origin needs that recorded event.
		const citedInput = checkString(params.inputEventId, "inputEventId", 200, false);
		const recordedInput = citedInput === undefined ? undefined : prev.inputs.find((e) => e.eventId === citedInput);
		if (recordedInput && recordedInput.state !== "applied") fail("authorization input event is not applied");
		if (origin !== "user" && !recordedInput) fail("authorization from a non-owner origin requires a recorded applied owner input event");
	if (prev.authorizations.length >= MAX_AUTHORIZATIONS) fail(`too many authorizations (max ${MAX_AUTHORIZATIONS})`);
	const authScope = stringArrayParam(params, "scope");
	if (authScope.length === 0) fail("authorization requires a non-empty scope bound to the action and target");
	const next = clone(prev);
	const seq = next.seq + 1;
	const record: OwnerAuthorization = {
		id: `a${prev.authorizations.reduce((max, a) => Math.max(max, Number(a.id.slice(1)) || 0), 0) + 1}`,
		ownerMessageId: checkString(params.ownerMessageId, "ownerMessageId", 200, true),
		inputEventId: checkString(params.inputEventId, "inputEventId", 200, true),
		action: checkString(params.action, "action", 400, true),
		target: checkString(params.target, "target", 200, true),
		scope: stringArrayParam(params, "scope"),
		grantedAtSeq: seq, version: 1, status: "active",
		...(params.source === "owner" ? { source: "owner" as const } : {}),
	};
	next.authorizations.push(record);
	return commit(next);
}

function mutateControl(prev: SmartTodoState, params: Record<string, unknown>, origin: "agent" | "user"): SmartTodoState {
	rejectUnknown(params, ["op", "mode", "reason", "inputId", "allowedActions", "forbiddenActions", "ownerMessageId"]);
	const mode = CONTROL_MODES.includes(params.mode as string) ? params.mode as SmartTodoControl["mode"] : fail("mode must be active, paused_by_owner, scope_uncertain or completed");
	if (origin !== "user" && !isNonEmptyString(params.ownerMessageId)) fail("control changes require the owner's call or an owner message id");
	const reason = checkString(params.reason, "reason", 400, true);
	const current = prev.control.mode;
	const legal: Record<string, string[]> = {
		active: ["paused_by_owner", "scope_uncertain", "completed"],
		paused_by_owner: ["active", "scope_uncertain"],
		scope_uncertain: ["active", "paused_by_owner"],
		completed: ["active"],
	};
	if (mode === current) fail(`control is already ${mode}`);
	if (mode === "completed" && prev.completion.summaryState !== "acked") fail("completed control requires an acked completion");
	if (!legal[current].includes(mode)) fail(`cannot move control from ${current} to ${mode}`);
	const next = clone(prev);
	next.versions = bumpVersion(next.versions, "controlVersion");
	next.control = {
		mode, setBy: origin === "user" ? "owner" : "system",
		inputId: isNonEmptyString(params.inputId) ? params.inputId as string : `control-${next.seq + 1}`,
		seq: next.seq + 1, reason,
		allowedActions: stringArrayParam(params, "allowedActions"),
		forbiddenActions: stringArrayParam(params, "forbiddenActions"),
	};
	return commit(next);
}

function mutateInput(prev: SmartTodoState, params: Record<string, unknown>): SmartTodoState {
	rejectUnknown(params, ["op", "action", "eventId", "text", "state", "messageId", "arrivedAt", "appliedAt"]);
	const action = params.action === undefined || params.action === "append" ? "append" : params.action === "withdraw" ? "withdraw" : params.action === "apply" ? "apply" : fail("input action must be append, withdraw or apply");
	const eventId = checkString(params.eventId, "eventId", 200, true);
	const next = clone(prev);
	if (action === "withdraw") {
		const target = next.inputs.find((e) => e.eventId === eventId);
		if (!target) fail(`unknown input event id: ${eventId}`);
		if (target.state === "withdrawn") return prev;
		target.state = "withdrawn";
		next.versions = { ...next.versions, inputWatermark: next.inputs.filter((e) => e.state === "applied").reduce((max, e) => Math.max(max, e.seq), 0) };
		return commit(next);
	}
	if (action === "apply") {
		const target = next.inputs.find((e) => e.eventId === eventId);
		if (!target) fail(`unknown input event id: ${eventId}`);
		if (target.state === "withdrawn") fail(`input event ${eventId} is withdrawn and cannot be applied`);
		if (target.state === "applied") return prev;
		target.state = "applied";
		target.appliedAt = isNonEmptyString(params.appliedAt) ? params.appliedAt as string : "";
		next.versions = { ...next.versions, inputWatermark: Math.max(next.versions.inputWatermark, target.seq) };
		if (next.cycle === undefined || next.cycle === null) next.cycle = nextCycleOnEvent(next.cycle ?? undefined, "owner_input", eventId);
		return commit(next);
	}
	if (next.inputs.some((e) => e.eventId === eventId)) fail(`duplicate input event id: ${eventId}`);
	// Retire oldest non-queued projections at the count OR byte ceiling
	// instead of rejecting new input: full texts stay in the durable
	// journal / store, only the bounded live projection ages out
	// (BLOCKER 21). Byte-bounding matters: a handful of long Chinese
	// inputs can exhaust the 48 KiB state well before MAX_INPUTS.
	retireInputProjections(next, true);
	const state = ["queued", "applied", "withdrawn"].includes(params.state as string) ? params.state as SmartTodoInputEvent["state"] : fail("state must be queued, applied or withdrawn");
	const seq = next.versions.inputSeq + 1;
	next.versions = { ...next.versions, inputSeq: seq, inputWatermark: state === "applied" ? seq : next.versions.inputWatermark };
	// Bounded working projection (BLOCKER 21): inputs longer than 4000
	// chars are accepted, but the live record keeps a 4000-char
	// projection with a fullTextRef; the full text is authoritative in
	// the durable owner-input journal entry / store record.
	const fullText = checkString(params.text, "text", 10000, true);
	next.inputs.push({
		eventId, seq, text: fullText.length > 4000 ? clip(fullText, 4000) : fullText, state,
		...(isNonEmptyString(params.messageId) && { messageId: params.messageId as string }),
		arrivedAt: checkString(params.arrivedAt, "arrivedAt", 100, false) ?? "",
		...(state === "applied" && { appliedAt: isNonEmptyString(params.appliedAt) ? params.appliedAt as string : "" }),
		...(fullText.length > 4000 ? { fullTextRef: eventId, truncated: true } : {}),
	} as SmartTodoInputEvent);
	// A real applied owner input opens a new auto-advance cycle (A.4).
	if (state === "applied") next.cycle = nextCycleOnEvent(next.cycle ?? undefined, "owner_input", eventId);
	return commit(next);
}

function mutateCompletion(prev: SmartTodoState, params: Record<string, unknown>): SmartTodoState {
	rejectUnknown(params, ["op", "action", "completionId", "attemptId", "runId", "summaryMessageId", "now", "inputWatermark"]);
	const action = checkString(params.action, "action", 40, true);
	const next = clone(prev);
	let event: Parameters<typeof advanceSummaryState>[1];
	if (action === "request") {
		if (!workClear(prev)) fail("completion request requires clear work (no open nodes, threads or obligations)");
		const gv = goalVerificationForState(prev);
		if (gv.state !== "satisfied") fail(`completion request requires satisfied goal verification (state: ${gv.state})`);
		next.versions = bumpVersion(next.versions, "completionVersion");
		event = { type: "ready", completionVersion: next.versions.completionVersion, completionId: `completion-${next.versions.completionVersion}`, now: isNonEmptyString(params.now) ? params.now as string : undefined, inputWatermark: next.versions.inputWatermark };
	} else if (action === "ack") {
		event = { type: "ack", completionId: checkString(params.completionId, "completionId", 100, true), attemptId: checkString(params.attemptId, "attemptId", 100, true), runId: checkString(params.runId, "runId", 100, false), summaryMessageId: checkString(params.summaryMessageId, "summaryMessageId", 100, true) };
	} else if (action === "host_accepted") {
		event = { type: "host_accepted", attemptId: checkString(params.attemptId, "attemptId", 100, true), runId: checkString(params.runId, "runId", 100, false), inputWatermark: counter(params.inputWatermark) ? params.inputWatermark as number : undefined };
	} else if (action === "host_rejected") {
		event = { type: "host_rejected" };
	} else if (action === "attempt_terminated" || action === "fail") {
		event = { type: "attempt_terminated" };
	} else if (action === "manual_resend") {
		event = { type: "manual_resend" };
	} else if (action === "reset" || action === "invalidate") {
		next.versions = bumpVersion(next.versions, "completionVersion");
		event = { type: "completion_invalidated" };
	} else {
		fail(`unknown completion action: ${action}`);
	}
	const advanced = advanceSummaryState(next.completion, event);
	if (advanced === next.completion) fail(`completion action ${action} is not allowed in summaryState ${next.completion.summaryState}`);
	next.completion = advanced;
	if (advanced.summaryState === "acked") {
		next.versions = bumpVersion(next.versions, "controlVersion");
		next.control = { mode: "completed", setBy: "system", inputId: next.control.inputId, seq: next.seq + 1, reason: "completion acked", allowedActions: [], forbiddenActions: [] };
	}
	return commit(next);
}

function mutateCycle(prev: SmartTodoState, params: Record<string, unknown>): SmartTodoState {
	rejectUnknown(params, ["op", "action", "startedBy", "cycleId", "eventId", "label", "maxAutoWakes", "maxJudgeRetries", "noProgressLimit", "maxJudgeCalls", "maxRejudge", "maxAutoActions"]);
	const action = checkString(params.action, "action", 40, true);
	const next = clone(prev);
	if (action === "start") {
		const startedBy = params.startedBy === "owner_input" || params.startedBy === "goal_change" ? params.startedBy : fail("cycle can start only from owner_input or goal_change");
		const eventId = isNonEmptyString(params.cycleId) ? params.cycleId as string : isNonEmptyString(params.eventId) ? params.eventId as string : undefined;
		if (eventId && next.cycle?.cycleId === eventId) return prev;
		// Only a fresh owner_input / goal_change opens a cycle (nextCycleOnEvent
		// carries the previous bounds forward, defaults for the new ones). The
		// budget fields below may set the new cycle's bounds only; they are
		// applied solely on "start", so counters can never be reset
		// internally by judge/rejudge/wake/no_progress actions.
		const cycle = nextCycleOnEvent(next.cycle ?? undefined, startedBy, eventId);
		for (const key of ["maxAutoWakes", "maxJudgeRetries", "noProgressLimit", "maxJudgeCalls", "maxRejudge", "maxAutoActions"] as const) {
			if (counter(params[key]) && (params[key] as number) > 0) cycle[key] = params[key] as number;
		}
		next.cycle = cycle;
		return commit(next);
	}
	const cycle = next.cycle;
	if (!cycle) fail("no auto-advance cycle is running");
	switch (action) {
		case "judge_call": cycle.judgeCalls += 1; break;
		case "rejudge": cycle.rejudgeCalls += 1; break;
		case "judge_retry": cycle.judgeRetries += 1; break;
		case "wake": cycle.wakesSent += 1; cycle.actionsSent.push(isNonEmptyString(params.label) ? params.label as string : "wake"); break;
		case "auto_action": cycle.autoActions += 1; cycle.actionsSent.push(checkString(params.label, "label", 200, true)); break;
		case "no_progress": cycle.noProgress += 1; break;
		case "progress": cycle.noProgress = 0; break;
		default: fail(`unknown cycle action: ${action}`);
	}
	return commit(next);
}

function obligationView(state: SmartTodoState, obligation?: JudgementObligation) {
	return {
		// Snapshots without session identity do not stale every obligation:
		// fall back to the obligation's own binding only for the identity check.
		sessionId: state.sessionId ?? obligation?.dependencies.sessionId ?? "", branchId: state.branchId ?? obligation?.dependencies.branchId ?? "",
		draftId: state.onboarding?.draftId, draftVersion: state.onboarding?.draftVersion,
		controlVersion: state.versions.controlVersion, inputWatermark: state.versions.inputWatermark,
		goalId: state.goalId, goalVersion: state.versions.goalVersion, businessVersion: state.versions.businessVersion,
		requirementVersion: state.versions.requirementVersion, evidenceVersion: state.versions.evidenceVersion,
		threadVersion: state.versions.threadVersion, completionVersion: state.versions.completionVersion,
		reports: Object.fromEntries(state.reports.map((r) => [r.reportId, r.version])),
	};
}

function parseDependencies(raw: unknown): JudgementObligation["dependencies"] {
	if (!isPlainObject(raw)) fail("dependencies must be an object");
	if (raw.kind === "draft") {
		return {
			kind: "draft", sessionId: checkString(raw.sessionId, "dependencies.sessionId", 200, true), branchId: checkString(raw.branchId, "dependencies.branchId", 200, true),
			draftId: checkString(raw.draftId, "dependencies.draftId", 200, true),
			draftVersion: counter(raw.draftVersion) ? raw.draftVersion as number : fail("dependencies.draftVersion must be a non-negative integer"),
			controlVersion: counter(raw.controlVersion) ? raw.controlVersion as number : fail("dependencies.controlVersion must be a non-negative integer"),
			inputWatermark: counter(raw.inputWatermark) ? raw.inputWatermark as number : fail("dependencies.inputWatermark must be a non-negative integer"),
		};
	}
	if (raw.kind !== "committed") fail("dependencies.kind must be draft or committed");
	const dep: Extract<JudgementObligation["dependencies"], { kind: "committed" }> = {
		kind: "committed", sessionId: checkString(raw.sessionId, "dependencies.sessionId", 200, true), branchId: checkString(raw.branchId, "dependencies.branchId", 200, true),
		goalId: checkString(raw.goalId, "dependencies.goalId", 200, true),
		goalVersion: counter(raw.goalVersion) ? raw.goalVersion as number : fail("dependencies.goalVersion must be a non-negative integer"),
		controlVersion: counter(raw.controlVersion) ? raw.controlVersion as number : fail("dependencies.controlVersion must be a non-negative integer"),
		inputWatermark: counter(raw.inputWatermark) ? raw.inputWatermark as number : fail("dependencies.inputWatermark must be a non-negative integer"),
	};
	for (const key of ["businessVersion", "nodeVersion", "planVersion", "requirementVersion", "evidenceVersion", "threadVersion", "completionVersion"] as const) {
		if (raw[key] !== undefined) dep[key] = counter(raw[key]) ? raw[key] as number : fail(`dependencies.${key} must be a non-negative integer`);
	}
	return dep;
}

function mutateObligation(prev: SmartTodoState, params: Record<string, unknown>): SmartTodoState {
	rejectUnknown(params, ["op", "action", "id", "kind", "subjectId", "reportId", "reportVersion", "judgementId", "dependencies", "subjectKey", "ownerInputEventId", "ownerMessageId", "candidates", "retryCount"]);
	const action = checkString(params.action, "action", 40, true);
	const next = clone(prev);
	if (action === "enqueue") {
		const kind = JUDGEMENT_KINDS.includes(params.kind as string) ? params.kind as JudgementObligation["kind"] : fail("kind must be one of ledger, plan, triage, acceptance, stop, thread, owner_need");
		// Retire terminal obligations to durable history (the journal retains
		// every transition) before refusing a new enqueue: done/stale/failed/
		// timeout records are audit history, not live work, and must never
		// permanently block fresh judgements at the cap.
		while (next.obligations.length >= MAX_OBLIGATIONS) {
			const terminalIndex = next.obligations.findIndex((o) => o.status === "done" || o.status === "stale" || o.status === "failed" || o.status === "timeout");
			if (terminalIndex === -1) fail(`too many judgement obligations (max ${MAX_OBLIGATIONS})`);
			next.obligations.splice(terminalIndex, 1);
		}
		const dependencies = parseDependencies(params.dependencies);
		if (dependencies.kind === "committed") {
			const required: Record<string, string[]> = {
				ledger: ["goalVersion", "requirementVersion", "threadVersion"], plan: ["goalVersion", "planVersion"],
				triage: ["goalVersion", "requirementVersion"], acceptance: ["goalVersion", "requirementVersion", "evidenceVersion", "threadVersion"],
				stop: ["goalVersion", "requirementVersion", "evidenceVersion", "threadVersion", "completionVersion"],
				thread: ["goalVersion", "threadVersion"], owner_need: ["goalVersion", "requirementVersion", "evidenceVersion", "threadVersion"],
			};
			for (const field of required[kind]) if ((dependencies as Record<string, unknown>)[field] === undefined) fail(`dependencies.${field} is required for ${kind}`);
		}
		next.obligations.push({
			id: `ob${prev.obligations.reduce((max, o) => Math.max(max, Number(o.id.slice(2)) || 0), 0) + 1}`,
			kind, subjectId: checkString(params.subjectId, "subjectId", 200, true),
			...(isNonEmptyString(params.reportId) && { reportId: params.reportId as string }),
			...(counter(params.reportVersion) && { reportVersion: params.reportVersion as number }),
			judgementId: checkString(params.judgementId, "judgementId", 200, true),
			dependencies, status: "pending", attempts: 0,
			// Durable subject identity for recovery dispatch (F3): which
			// owner input / report version / candidate list this record
			// was created for, so a rebuild replays the exact subject
			// instead of reconstructing it from general history.
			...(isNonEmptyString(params.subjectKey) && { subjectKey: params.subjectKey as string }),
			...(isNonEmptyString(params.ownerInputEventId) && { ownerInputEventId: params.ownerInputEventId as string }),
			...(isNonEmptyString(params.ownerMessageId) && { ownerMessageId: params.ownerMessageId as string }),
			...(Array.isArray(params.candidates) && params.candidates.length > 0 && params.candidates.every((c: unknown) => isNonEmptyString(c)) && { candidates: [...params.candidates] as string[] }),
			...(counter(params.retryCount) && { retryCount: params.retryCount as number }),
		} as JudgementObligation);
		return commit(next);
	}
	const id = checkString(params.id, "id", 100, true);
	const target = next.obligations.find((o) => o.id === id);
	if (!target) fail(`unknown judgement obligation id: ${id}`);
	if (action === "start") {
		if (target.status !== "pending") fail(`obligation ${id} is ${target.status}, not pending`);
		if (!obligationFresh(target, obligationView(next, target))) fail(`obligation ${id} is stale`);
		target.status = "running";
		target.attempts += 1;
	} else if (action === "finish") {
		if (target.status !== "running") fail(`obligation ${id} is ${target.status}, not running`);
		if (!obligationFresh(target, obligationView(next, target))) fail(`obligation ${id} is stale`);
		target.status = "done";
	} else if (action === "stale") {
		if (target.status !== "pending" && target.status !== "running") fail(`obligation ${id} is ${target.status}`);
		target.status = "stale";
	} else if (action === "timeout" || action === "fail") {
		if (target.status !== "running") fail(`obligation ${id} is ${target.status}, not running`);
		target.status = action === "timeout" ? "timeout" : "failed";
		target.attempts += 1;
	} else {
		fail(`unknown obligation action: ${action}`);
	}
	return commit(next);
}

/** #219-2: persisted acceptance-dispatch markers. `acceptance_start`
 *  records that an acceptance judgement for `nodeId` is running in
 *  dispatch `runId`; `acceptance_end` removes the marker when the run
 *  settles (or is cancelled without settling). Internal-only like the
 *  other state-machine ops: never callable from the agent tool path. */
function mutateAcceptance(prev: SmartTodoState, params: Record<string, unknown>): SmartTodoState {
	rejectUnknown(params, ["op", "action", "runId", "nodeId"]);
	const action = checkString(params.action, "action", 40, true);
	const next = clone(prev);
	const runs = next.acceptanceRuns ? [...next.acceptanceRuns] : [];
	if (action === "start") {
		const runId = checkString(params.runId, "runId", 200, true);
		const nodeId = checkString(params.nodeId, "nodeId", MAX_REF_CHARS, true);
		if (!findNode(prev, nodeId)) fail(`unknown node id: ${nodeId}`);
		const existing = runs.find((r) => r.runId === runId);
		// Per-runId accounting: one run id binds at most one node (a
		// re-start of the same run id rebinds it in place); several run
		// ids may cover the same node across re-dispatches.
		if (existing) {
			existing.nodeId = nodeId;
		} else {
			runs.push({ runId, nodeId });
		}
		next.acceptanceRuns = runs;
		return commit(next);
	}
	if (action === "end") {
		const runId = checkString(params.runId, "runId", 200, true);
		const kept = runs.filter((r) => r.runId !== runId);
		if (kept.length === runs.length) fail(`unknown acceptance run id: ${runId}`);
		next.acceptanceRuns = kept;
		return commit(next);
	}
	return fail(`unknown acceptance action: ${action}`);
}

function parseGoalDraft(raw: unknown): SmartTodoGoalDraft {
	if (!isPlainObject(raw)) fail("onboarding draft must be an object");
	if (!isNonEmptyString(raw.draftId) || !counter(raw.draftVersion) || !isNonEmptyString(raw.goalText)) fail("draft needs draftId, draftVersion and goalText");
	if (!DRAFT_STATUSES.includes(raw.status as string)) fail(`draft status must be one of ${DRAFT_STATUSES.join(", ")}`);
	if (!isPlainObject(raw.grounding) || !Array.isArray(raw.grounding.facts) || !Array.isArray(raw.grounding.assumptions) || !Array.isArray(raw.grounding.unresolved)) fail("draft.grounding needs facts, assumptions and unresolved arrays");
	if (!isPlainObject(raw.vision) || typeof raw.vision.original !== "string" || !Array.isArray(raw.vision.successCriteria) || !Array.isArray(raw.vision.constraints) || !Array.isArray(raw.vision.nonGoals)) fail("draft.vision needs original, successCriteria, constraints and nonGoals");
	if (!isPlainObject(raw.plan) || !Array.isArray(raw.plan.phases) || !Array.isArray(raw.plan.requirements) || !Array.isArray(raw.plan.risks)) fail("draft.plan needs phases, requirements and risks arrays");
	for (const phase of raw.plan.phases) {
		if (!isPlainObject(phase) || !isNonEmptyString(phase.title) || !isNonEmptyString(phase.purpose) || !isNonEmptyString(phase.acceptance)) fail("each draft plan phase needs title, purpose and acceptance");
	}
	if (!Array.isArray(raw.ownerQuestions) || typeof raw.createdAt !== "string" || typeof raw.updatedAt !== "string") fail("draft needs ownerQuestions, createdAt and updatedAt");
	if (raw.baseGoalId !== undefined && typeof raw.baseGoalId !== "string") fail("draft.baseGoalId must be a string");
	if (raw.proposal !== undefined && (!isPlainObject(raw.proposal) || !isNonEmptyString(raw.proposal.proposalId) || !["pending", "delivered", "failed", "indeterminate"].includes(raw.proposal.deliveryState as string))) fail("draft.proposal is malformed");
	if (raw.confirmation !== undefined && (!isPlainObject(raw.confirmation) || !isNonEmptyString(raw.confirmation.confirmationId))) fail("draft.confirmation is malformed");
	if (raw.review !== undefined && (!isPlainObject(raw.review) || !["passed", "changes_requested", "failed"].includes(raw.review.status as string))) fail("draft.review is malformed");
	return clone(raw) as unknown as SmartTodoGoalDraft;
}

function mutateOnboarding(prev: SmartTodoState, params: Record<string, unknown>, limits: Limits): SmartTodoState {
	rejectUnknown(params, ["op", "action", "draft", "status", "confirmation", "ownerEvent", "updatedAt", "nativeGoalId"]);
	const action = checkString(params.action, "action", 40, true);
	const next = clone(prev);
	if (action === "attach") {
		const draft = parseGoalDraft(params.draft);
		// Updating the SAME attached draft (ground/plan/cancel sync, BLOCKER 18)
		// replaces it in place; a different active draft still blocks.
		if (next.onboarding && next.onboarding.draftId !== draft.draftId && !["draft_cancelled", "draft_confirmed"].includes(next.onboarding.status)) fail("an onboarding draft is already active");
		next.onboarding = draft;
		next.versions = { ...next.versions, goalDraftVersion: Math.max(next.versions.goalDraftVersion, draft.draftVersion) };
		if (next.nodes.length > 0 && next.control.mode === "active") {
			next.control = { ...next.control, mode: "paused_by_owner", seq: next.seq + 1, reason: "new goal draft attached; previous goal paused" };
		}
		return commit(next);
	}
	const draft = next.onboarding;
	if (!draft) fail("no onboarding draft is attached");
	if (action === "transition" || action === "cancel") {
		const target = action === "cancel" ? "draft_cancelled" : checkString(params.status, "status", 40, true) as GoalDraftStatus;
		if (!DRAFT_STATUSES.includes(target)) fail(`unknown draft status: ${target}`);
		if (target === "draft_confirmed") fail("draft_confirmed is only reached through the confirm op (atomic init)");
		if (!canTransitionDraft(draft.status, target)) fail(`cannot move draft from ${draft.status} to ${target}`);
		if (target === "draft_proposed" && draft.proposal?.deliveryState !== "delivered") fail("draft_proposed requires a delivered proposal");
		draft.status = target;
		if (isNonEmptyString(params.updatedAt)) draft.updatedAt = params.updatedAt as string;
		return commit(next);
	}
	if (action === "confirm") {
		if (draft.status !== "draft_proposed" || !draft.proposal) fail("confirm requires a draft_proposed draft with a proposal");
		if (!isPlainObject(params.confirmation) || !isPlainObject(params.ownerEvent)) fail("confirm requires confirmation and ownerEvent");
		const confirmation = clone(params.confirmation) as unknown as SmartTodoGoalConfirmation;
		const ownerEvent = clone(params.ownerEvent) as unknown as OwnerEvent;
		if (!ownerConfirmationValid(draft.proposal, confirmation, ownerEvent)) fail("owner confirmation does not match the current delivered proposal");
		// ownerConfirmationValid binds the confirmation, not the event identity:
		// a malformed or cross-session/branch ownerEvent must never confirm.
		if (!counter(ownerEvent.seq) || ownerEvent.state !== "applied"
			|| (ownerEvent.sessionId !== undefined && ownerEvent.sessionId !== draft.proposal.sessionId)
			|| (ownerEvent.branchId !== undefined && ownerEvent.branchId !== draft.proposal.branchId)
			|| (ownerEvent.kind !== undefined && ownerEvent.kind !== "message" && ownerEvent.kind !== "ui")) {
			fail("owner confirmation does not match the current delivered proposal");
		}
		// The confirmation must resolve to an actually recorded APPLIED
		// owner-origin input event (absent/unknown/withdrawn never confirm).
		const recorded = next.inputs.find((e) => e.eventId === confirmation.inputEventId);
		if (!recorded || recorded.state !== "applied") fail("confirmation input event is not recorded as applied");
		if (ownerEvent.inputEventId !== recorded.eventId) fail("confirmation input event does not match the recorded owner input");
		// Atomic init: new goal/t0/requirements/tree in one reducer step.
		const seq = next.seq + 1;
		const goalText = draft.vision.original || draft.goalText;
		// Native provenance is trusted, never derived from the caller
		// supplied draftId: the plugin passes the native goal id it
		// recorded from the real goal runtime, and it commits only when
		// it matches the draft's baseGoalId set at adoption.
		const nativeGoalId = isNonEmptyString(params.nativeGoalId) && draft.baseGoalId === params.nativeGoalId
			? params.nativeGoalId : undefined;
		next.goal = nativeGoalId ? { source: "native", nativeGoalId, text: goalText } : { source: "plugin", text: goalText };
		// Top-level session/branch identity for the confirmed goal
		// (BLOCKER 19): answers and judgments scope against these,
		// never against the goal text alone.
		if (isNonEmptyString(confirmation.sessionId)) next.sessionId = confirmation.sessionId;
		else if (isNonEmptyString(ownerEvent.sessionId)) next.sessionId = ownerEvent.sessionId;
		if (isNonEmptyString(confirmation.branchId)) next.branchId = confirmation.branchId;
		else if (isNonEmptyString(ownerEvent.branchId)) next.branchId = ownerEvent.branchId;
		else if (draft.proposal?.branchId) next.branchId = draft.proposal.branchId;
		// Never silently lose the goal being replaced: record it in history
		// first when it is not already there, then record the new goal.
		const history = [...next.goalHistory];
		const priorText = prev.goal.text?.trim();
		if (priorText && priorText !== goalText && !history.some((entry) => entry.text === priorText)) {
			history.push({ text: priorText, seq: prev.seq, origin: "user" });
		}
		history.push({ text: goalText, seq, origin: "user" });
		next.goalHistory = history.slice(-20);
		// The new goal gets its own identity: never reuse the replaced goal's
		// id (or the draft's base goal) even if a draftId is reused.
		const takenGoalIds = new Set([prev.goalId, draft.baseGoalId].filter((id): id is string => typeof id === "string" && id.length > 0));
		if (nativeGoalId) {
			next.goalId = nativeGoalId;
		} else {
		let newGoalId = `goal-${draft.draftId}`;
		if (takenGoalIds.has(newGoalId)) newGoalId = `goal-${draft.draftId}-v${draft.draftVersion}`;
		for (let n = 2; takenGoalIds.has(newGoalId); n += 1) newGoalId = `goal-${draft.draftId}-v${draft.draftVersion}-${n}`;
		next.goalId = newGoalId;
		}
		next.mainline = { text: clip(goalText, MAX_MAINLINE_CHARS), seq };
		next.nodes = [makeRoot(goalText, "user", seq, "in_progress")];
		next.requirements = draft.plan.requirements.map((r, i) => ({
			id: `R${i + 1}`, text: checkString(r.text, "plan requirement text", MAX_REQUIREMENT_TEXT_CHARS, true),
			quote: checkString(r.quote ?? goalText, "plan requirement quote", MAX_REQUIREMENT_QUOTE_CHARS, true),
			source: { kind: "goal" as const, seq }, origin: "owner" as const, status: "open" as const, subjectRevision: 1,
			...(REQUIREMENT_KINDS.includes(r.kind ?? "") && { kind: r.kind as RequirementKind }),
		}));
		next.verdicts = [];
		next.decisions = [];
		next.focus = null;
		next.verifications = [];
		next.authorizations = [];
		next.cycle = null;
		next.obligations = [];
		next.completion = freshCompletion();
		next.control = freshControl(seq, "goal confirmed");
		next.vision = { original: draft.vision.original, successCriteria: [...draft.vision.successCriteria], constraints: [...draft.vision.constraints], ownerMessages: [], updatedSeq: seq };
		next.onboarding = { ...draft, status: "draft_confirmed", confirmation };
		// Replacement init clears every migration exception: the new
		// goal carries real branch/goal identities and strict scope
		// rules apply from here on.
		delete next.migratedFromV2;
		next.legacyConfirmed = true;
		next.goalChangePending = false;
		next.versions = { ...next.versions, goalVersion: next.versions.goalVersion + 1, requirementVersion: next.versions.requirementVersion + 1, goalDraftVersion: draft.draftVersion };
		for (const phase of draft.plan.phases) {
			const parent = createNode(next, "t0", { title: clip(phase.title, MAX_TITLE_CHARS), kind: "subgoal", purpose: clip(phase.purpose, MAX_PURPOSE_CHARS), acceptance: clip(phase.acceptance, MAX_ACCEPTANCE_CHARS) }, "pending", "user", seq);
			for (const task of phase.tasks ?? []) createNode(next, parent.id, { title: clip(task, MAX_TITLE_CHARS), kind: "task" }, "pending", "user", seq);
		}
		next.pendingContext = true;
		ensureFits(next, limits);
		return commit(next);
	}
	return fail(`unknown onboarding action: ${action}`);
}

function mutateResolve(prev: SmartTodoState, params: Record<string, unknown>, origin: "agent" | "user" | "system" | "judge"): SmartTodoState {
	rejectUnknown(params, ["op", "id", "text", "reasoning", "resolutionType", "by", "evidence", "authorizationId", "action", "target", "sourceOwnerMessageId"]);
	const id = checkString(params.id, "id", MAX_REF_CHARS, true);
	const decision = prev.decisions.find((d) => d.id === id);
	if (!decision) fail(`unknown owner decision id: ${id}`);
	if (decision.status !== "waiting_agent") fail(`owner decision ${id} is ${decision.status}, not waiting_agent`);
	const by = params.by === "owner" || params.by === "judge" ? params.by : origin === "user" ? "owner" : "judge";
	if (by === "owner" && origin !== "user") fail("only the owner can resolve a decision as the owner");
	if (isNonEmptyString(params.resolutionType) && !RESOLUTION_TYPES.includes(params.resolutionType as string)) fail("resolutionType is invalid");
	if (isNonEmptyString(params.resolutionType) && params.resolutionType !== decision.resolutionType) fail(`resolutionType ${String(params.resolutionType)} does not match decision ${id} (${decision.resolutionType})`);
	// Judge resolution needs type-specific backing: objective evidence,
	// an active authorization bound to the exact action AND target, or a
	// real owner thread message for owner_action/subjective. Evidence
	// alone never substitutes for an authorization.
	if (by === "judge") {
		const evidence = isNonEmptyString(params.evidence) ? params.evidence as string : undefined;
		const authId = isNonEmptyString(params.authorizationId) ? params.authorizationId as string : undefined;
		const binding = { requirementId: decision.requirementId, nodeId: decision.nodeId, decisionId: decision.id };
		const targetOk = (a: OwnerAuthorization) => (decision.requirementId || decision.nodeId || isNonEmptyString(params.target)) ? authorizationTargetMatches(a.target, binding, isNonEmptyString(params.target) ? params.target as string : undefined) : true;
		const authOk = authId !== undefined && isNonEmptyString(params.action)
			&& prev.authorizations.some((a) => a.id === authId && a.status === "active" && a.source !== "judge" && (a.action === params.action || a.scope.includes(params.action as string)) && targetOk(a));
		if (decision.resolutionType === "explicit_authorization") {
			if (!authOk) fail("judge explicit_authorization resolution requires an active authorization bound to the exact action and target");
		} else if (decision.resolutionType === "objective_evidence") {
			if (!evidence) fail("judge objective_evidence resolution requires backing evidence");
		} else if (!decision.thread.some((m) => m.role === "owner")) {
			fail(`judge ${decision.resolutionType} resolution requires a real owner thread message`);
		}
	}
	const next = clone(prev);
	const target = next.decisions.find((d) => d.id === id) as SmartTodoOwnerDecision;
	const seq = next.seq + 1;
	target.status = "resolved";
	target.resolution = { by, text: checkString(params.text, "text", 1000, true), reasoning: checkString(params.reasoning, "reasoning", 1000, true), seq };
	next.versions = bumpVersion(next.versions, "threadVersion");
	return commit(next);
}

// ---------------------------------------------------------------------------
// Owner decisions
// ---------------------------------------------------------------------------

function parseOptions(raw: unknown, lenient: boolean): string[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) fail("options must be an array of strings");
	const out: string[] = [];
	for (const option of raw) {
		if (lenient) {
			if (typeof option === "string" && option.trim().length > 0 && out.length < MAX_DECISION_OPTIONS) out.push(clip(option, MAX_DECISION_OPTION_CHARS));
		} else {
			out.push(checkString(option, "option", MAX_DECISION_OPTION_CHARS, true));
		}
	}
	if (out.length > MAX_DECISION_OPTIONS) fail(`at most ${MAX_DECISION_OPTIONS} options`);
	return out;
}
function duplicateDecision(state: SmartTodoState, question: string, binding?: { requirementId?: string; nodeId?: string }): SmartTodoOwnerDecision | undefined {
	// Mixed verdicts preserve source identity: a bound decision dedupes by
	// intentKey (requirement/node), never by question text alone — two
	// distinct requirements asked in similar words stay distinct, and the
	// same binding re-asked in different words is one thread.
	const key = normalizeKey(question);
	const hasBinding = (d: SmartTodoOwnerDecision) => d.requirementId !== undefined || d.nodeId !== undefined;
	const bindingMatches = (d: SmartTodoOwnerDecision) => !!binding && (binding.requirementId !== undefined || binding.nodeId !== undefined) && d.requirementId === binding.requirementId && d.nodeId === binding.nodeId;
	// IntentKey match first; question text matches only when the two
	// bindings do not conflict (a different requirement/node asked in
	// identical words is a different decision).
	return state.decisions.find((d) => decisionOpen(d) && (bindingMatches(d) || (normalizeKey(d.question) === key && !(hasBinding(d) && binding && (binding.requirementId !== undefined || binding.nodeId !== undefined) && !bindingMatches(d)))));
}
/** Classify a decision's actor + resolution from its question when the
 *  producer does not supply validated fields. Only a genuine approval
 *  gate is explicit_authorization; taste is subjective; measurable
 *  questions are agent-resolvable on evidence; everything else is an
 *  owner choice that needs no authorization record. Never defaults
 *  every decision to owner-driven explicit authorization. */
export function classifyDecision(question: string, why?: string): { whoMustAct: "agent" | "owner"; resolutionType: SmartTodoOwnerDecision["resolutionType"] } {
	const t = `${question ?? ""} ${why ?? ""}`;
	if (/(?:批准|同意|授权|上线|发布|部署|合入|购买|支付|approve|authori[sz]e|deploy|release|ship|merge|buy|purchase|pay|go[- ]?live)/i.test(t)) return { whoMustAct: "owner", resolutionType: "explicit_authorization" };
	if (/(?:满意|喜欢|好看|好吗|觉得|审美|taste|prefer|like|looks? good|beaut)/i.test(t)) return { whoMustAct: "owner", resolutionType: "subjective_judgement" };
	if (/(?:是什么|多少|是否可用|正常吗|能不能跑|works?|how many|what is|measure|性能|实测|数据|证据|verify|passed|failed|throughput|latency)/i.test(t)) return { whoMustAct: "agent", resolutionType: "objective_evidence" };
	if (/(?:你已|你是否|已登录|已完成|请你|确认收到|have you|did you|already done|log(?:ged)? in)/i.test(t)) return { whoMustAct: "owner", resolutionType: "owner_action" };
	return { whoMustAct: "owner", resolutionType: "owner_action" };
}
function parseDecisionClassification(raw: Record<string, unknown>, question: string, why?: string): { whoMustAct: "agent" | "owner"; resolutionType: SmartTodoOwnerDecision["resolutionType"] } {
	if (raw.whoMustAct !== undefined && raw.whoMustAct !== "agent" && raw.whoMustAct !== "owner") fail("whoMustAct must be agent or owner");
	if (raw.resolutionType !== undefined && !RESOLUTION_TYPES.includes(raw.resolutionType as string)) fail(`resolutionType ${String(raw.resolutionType)} is invalid`);
	if (raw.whoMustAct !== undefined || raw.resolutionType !== undefined) {
		const inferred = classifyDecision(question, why);
		return { whoMustAct: (raw.whoMustAct as "agent" | "owner") ?? inferred.whoMustAct, resolutionType: (raw.resolutionType as SmartTodoOwnerDecision["resolutionType"]) ?? inferred.resolutionType };
	}
	return classifyDecision(question, why);
}
function pushDecision(
	next: SmartTodoState,
	fields: { question: string; why: string; options: string[]; recommendation?: string; nodeId?: string; requirementId?: string; whoMustAct?: "agent" | "owner"; resolutionType?: SmartTodoOwnerDecision["resolutionType"] },
	seq: number,
): SmartTodoOwnerDecision {
	const decision: SmartTodoOwnerDecision = {
		id: nextSerialId("d", next.decisions),
		intentKey: intentKeyFor({ requirementId: fields.requirementId, nodeId: fields.nodeId, kind: "decision" }),
		question: fields.question, why: fields.why, options: fields.options,
		...(fields.recommendation !== undefined && { recommendation: fields.recommendation }),
		...(fields.nodeId !== undefined && { nodeId: fields.nodeId }),
		...(fields.requirementId !== undefined && { requirementId: fields.requirementId }),
		whoMustAct: fields.whoMustAct ?? "owner",
		resolutionType: fields.resolutionType ?? "explicit_authorization",
		status: "waiting_owner",
		// The question itself is the first thread fact; messages append on answer.
		thread: [],
		seq,
	};
	next.decisions.push(decision);
	return decision;
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

function normalizeReport(raw: Record<string, unknown>): SmartTodoReport {
	// Detect clipping explicitly: a bounded projection is a preview, not
	// the raw report. Mark it instead of silently presenting it as full.
	let clipped = false;
	const field = (value: unknown) => {
		if (typeof value !== "string") return "";
		if (charLen(value.trim()) > MAX_REPORT_FIELD_CHARS) clipped = true;
		return clip(value, MAX_REPORT_FIELD_CHARS);
	};
	const list = (value: unknown): string[] => {
		const items = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
		const out: string[] = [];
		for (const item of items) {
			if (typeof item !== "string" || item.trim().length === 0) continue;
			if (charLen(item.trim()) > MAX_REPORT_ITEM_CHARS) clipped = true;
			const text = clip(item, MAX_REPORT_ITEM_CHARS);
			if (!out.some((existing) => normalizeKey(existing) === normalizeKey(text))) out.push(text);
		}
		if (out.length > MAX_REPORT_ITEMS) clipped = true;
		return out.slice(0, MAX_REPORT_ITEMS);
	};
	const id = (value: unknown) => (isNonEmptyString(value) ? clip(value, MAX_REF_CHARS) : undefined);
	const ref = id(raw.ref);
	const agentId = id(raw.agentId);
	const caveats = list(raw.caveats);
	const discoveries = list(raw.discoveries);
	const result = field(raw.result);
	const evidence = field(raw.evidence);
	const method = field(raw.method);
	return {
		result, evidence, method,
		caveats, discoveries,
		...(ref !== undefined && { ref }), ...(agentId !== undefined && { agentId }),
		// Clipping alone is a preview marker, not head-only delivery: the
		// bounded record still harvests, flagged truncated/unavailable.
		...(raw.incomplete === true ? { incomplete: true } : {}),
		...(raw.failed === true && { failed: true }),
		...(clipped ? { truncated: true, unavailable: "manual report exceeded reducer bounds; raw text is retained by the caller store and this record is a preview" } : {}),
	};
}

function storeReport(prev: SmartTodoState, nodeId: string, report: SmartTodoReport, limits: Limits): { state: SmartTodoState; candidates: string[]; skipped: number } {
	let draft = clone(prev);
	// A new report changes the evidence basis: dependent verifications and
	// judgments go stale (A.3).
	draft.versions = bumpVersion(draft.versions, "evidenceVersion");
	const seq = draft.seq + 1;
	const node = findNode(draft, nodeId) as SmartTodoNode;
	node.report = report;
	node.updatedSeq = seq;
	// The report-only draft: the fallback if the harvest is later shed or
	// never adopted (Review6 #16). Captured before any harvest mutation.
	const reportOnly = draft;
	const created: string[] = [];
	let skipped = 0;
	// An incomplete (head-only) report is stored as it is: its follow-up work
	// is harvested when the full report is filed.
	// Neither is the output of a failed or cancelled run.
	const harvest = !report.incomplete && !report.failed;
	// Caveats and discoveries are tracked work until someone judges them away.
	// R5: work harvested from a closed source reopens the closed source chain
	// (root excluded) and invalidates the stale verification/completion basis,
	// so candidates land under the reopened source instead of silently
	// bubbling past its closure. A bare report (nothing to harvest) leaves the
	// closure intact and stays flagged as an unhandled report on the closed
	// node. A closed goal takes no new work: no reopen, candidates skipped.
	// Review6 #16: the harvest runs on a scratch clone and the reopen is only
	// adopted when it actually creates at least one candidate — a
	// duplicate-only or capacity-full harvest stores the report but leaves
	// the closed chain and its verification basis untouched.
	if (harvest && report.caveats.length + report.discoveries.length > 0) {
		const scratch = clone(draft);
		const parentId = followUpParentReopen(scratch, nodeId, limits, seq);
		if (parentId === undefined) skipped = report.caveats.length + report.discoveries.length;
		else {
			const titles = new Set(scratch.nodes.map((n) => normalizeKey(n.title)));
			const items = [
				...report.caveats.map((text) => ({ text, label: "caveat" })),
				...report.discoveries.map((text) => ({ text, label: "discovery" })),
			];
			let open = openCount(scratch);
			for (const item of items) {
				const title = clip(item.text, MAX_TITLE_CHARS);
				if (titles.has(normalizeKey(title))) continue;
				if (open >= limits.maxNodes) {
					skipped += 1;
					continue;
				}
				open += 1;
				titles.add(normalizeKey(title));
				const spec: NodeSpec = { title, kind: "task", purpose: clip(`${item.label} reported by ${nodeId}: ${item.text}`, MAX_PURPOSE_CHARS) };
				created.push(createNode(scratch, parentId, spec, "candidate", "report", seq, { sourceNodeId: nodeId }).id);
			}
			if (created.length > 0) draft = scratch;
		}
	}
	// Under byte pressure the report outranks its candidates: shed the newest.
	// If every candidate is shed, the harvest reopen goes with them
	// (Review6 #16): fall back to the report-only draft so no closed chain
	// stays reopened without the work that justified it.
	for (;;) {
		try {
			return { state: commit(clone(draft), limits), candidates: created, skipped };
		} catch (error) {
			const last = created.pop();
			if (last === undefined) throw error;
			skipped += 1;
			if (created.length === 0 && draft !== reportOnly) draft = reportOnly;
			draft.nodes = draft.nodes.filter((n) => n.id !== last);
		}
	}
}

/** Store a (subagent or main) report on a node and harvest its caveats and
 *  discoveries as de-duplicated `candidate` nodes. Bounds, never rejects, an
 *  over-long report; keeps as many candidates as the open-node cap allows and
 *  stores the report even when none fits (`skipped` counts those left out). */
export function applyReport(prev: SmartTodoState, nodeId: string, report: unknown, limits: Limits): { state: SmartTodoState; candidates: string[]; skipped: number } {
	if (prev === undefined) fail("cannot apply a report without state");
	checkLimits(limits);
	if (!isPlainObject(report)) fail("report must be an object");
	if (typeof nodeId !== "string" || !findNode(prev, nodeId)) fail(`unknown node id: ${String(nodeId)}`);
	const clean = normalizeReport(report);
	if (!clean.result && !clean.evidence && !clean.method && clean.caveats.length === 0 && clean.discoveries.length === 0) fail("report is empty");
	return storeReport(prev, nodeId, clean, limits);
}

/** Track an unbound `task` dispatch: an in_progress task under `parentId`,
 *  else the focus, else the root (first level that can take a child). */
export function registerDispatch(prev: SmartTodoState, dispatch: { title: string; parentId?: string }, limits: Limits): { state: SmartTodoState; nodeId: string } {
	if (prev === undefined) fail("cannot register a dispatch without state");
	checkLimits(limits);
	if (!isPlainObject(dispatch) || !isNonEmptyString(dispatch.title)) fail("dispatch title is required");
	if (openCount(prev) >= limits.maxNodes) fail(`map is full (${limits.maxNodes} open nodes)`);
	const next = clone(prev);
	const seq = next.seq + 1;
	let parentId: string | undefined;
	for (const start of [dispatch.parentId, prev.focus, "t0"]) {
		if (typeof start !== "string" || !findNode(next, start)) continue;
		let cursor: string | null = start;
		while (cursor !== null && parentError(next, cursor, limits)) cursor = findNode(next, cursor)?.parentId ?? null;
		if (cursor !== null) {
			parentId = cursor;
			break;
		}
	}
	if (parentId === undefined) fail(parentError(next, "t0", limits) ?? "no open parent for the dispatch");
	const node = createNode(next, parentId, { title: clip(dispatch.title.replace(/\s+/gu, " "), MAX_TITLE_CHARS), kind: "task" }, "in_progress", "agent", seq);
	node.dispatch = { state: "running" };
	return { state: commit(next, limits), nodeId: node.id };
}

// ---------------------------------------------------------------------------
// applyVerdict
// ---------------------------------------------------------------------------

interface VerdictContext {
	next: SmartTodoState;
	seq: number;
	verdictId: string;
	judgementId: string;
	limits: Limits;
	allowCreate: boolean;
	applied: string[];
	dropped: string[];
	quotes: string[];
	refs: Map<string, string>;
	skippedRefs: Set<string>;
}

/** Provisional findings never create authoritative nodes/decisions.
 *  They are stored separately, keyed by judgement identity, so a final
 *  result of the same judgement replaces them wholesale. */
function storeProvisional(ctx: VerdictContext, kind: "acceptance" | "stop", subject: string | undefined, type: "gap" | "decision", key: string, raw: unknown): void {
	if (!isPlainObject(raw)) return;
	const list = (ctx.next.provisionalFindings ??= []);
	const entry: ProvisionalFinding = { judgementId: ctx.judgementId, kind, ...(subject !== undefined ? { subject } : {}), type, key, raw: clone(raw), verdictId: ctx.verdictId };
	const idx = list.findIndex((f) => f.judgementId === ctx.judgementId && f.kind === kind && f.type === type && f.key === key);
	if (idx >= 0) list[idx] = entry;
	else if (list.length < 64) list.push(entry);
	else ctx.dropped.push(`provisional ${type} dropped: provisional store full`);
}
function gapKey(raw: Record<string, unknown>, index: number): string {
	if (isNonEmptyString(raw.from)) return `from:${raw.from}`;
	if (isNonEmptyString(raw.title)) return `title:${normalizeKey(raw.title)}`;
	return `index:${index}`;
}
function decisionKey(raw: Record<string, unknown>): string {
	const from = isNonEmptyString(raw.from) ? raw.from : isNonEmptyString(raw.requirementId) ? raw.requirementId : isNonEmptyString(raw.nodeId) ? raw.nodeId : "";
	return `q:${normalizeKey(isNonEmptyString(raw.question) ? raw.question : "")}|${from}`;
}
/** A final (complete) result supersedes every provisional finding of
 *  the same judgement: findings it retracts simply never land. */
function clearProvisionalForJudgement(ctx: VerdictContext): void {
	if (ctx.next.provisionalFindings) ctx.next.provisionalFindings = ctx.next.provisionalFindings.filter((f) => f.judgementId !== ctx.judgementId);
}

function overallReasoning(output: Record<string, unknown>): string {
	return typeof output.reasoning === "string" ? clip(output.reasoning, MAX_VERDICT_REASONING_CHARS) : "";
}
function roomForNode(ctx: VerdictContext, state: SmartTodoState = ctx.next): void {
	if (!ctx.allowCreate) fail("map is full (state byte cap)");
	if (openCount(state) >= ctx.limits.maxNodes) fail(`map is full (maxNodes ${ctx.limits.maxNodes} open nodes)`);
}

function fileDecision(ctx: VerdictContext, raw: unknown, label: string, nodeId?: string, fallback: { question?: string; why?: string } = {}): string | undefined {
	try {
		if (!isPlainObject(raw)) fail("not an object");
		const question = lenientString(raw.question ?? fallback.question, "question", MAX_DECISION_QUESTION_CHARS, true);
		const why = lenientString(raw.why ?? fallback.why, "why", MAX_DECISION_WHY_CHARS, true);
		const recommendation = lenientString(raw.recommendation, "recommendation", MAX_DECISION_QUESTION_CHARS, false);
		const options = parseOptions(raw.options, true);
		// Normalize the producer's `from` (questions.ts emits the gap's
		// source: a requirement id, a node id, or an audit/question key)
		// into requirementId/nodeId bindings, so decisions keep their
		// exact target instead of collapsing onto the subject node.
		const from = isNonEmptyString(raw.from) ? raw.from as string : undefined;
		const fromRequirement = from !== undefined && ctx.next.requirements.some((r) => r.id === from) ? from : undefined;
		const fromNode = from !== undefined && findNode(ctx.next, from) ? from : undefined;
		const requirementId = (isNonEmptyString(raw.requirementId) && ctx.next.requirements.some((r) => r.id === raw.requirementId) ? raw.requirementId : undefined) ?? fromRequirement;
		const boundNodeId = (isNonEmptyString(raw.nodeId) && findNode(ctx.next, raw.nodeId) ? raw.nodeId : undefined) ?? fromNode ?? nodeId;
		const duplicate = duplicateDecision(ctx.next, question, { ...(requirementId ? { requirementId } : {}), ...(boundNodeId ? { nodeId: boundNodeId } : {}) });
		if (duplicate) fail(`duplicate of open decision ${duplicate.id}`);
		if (ctx.next.decisions.length >= MAX_DECISIONS) fail(`too many owner decisions (max ${MAX_DECISIONS})`);
		const classification = parseDecisionClassification(raw as Record<string, unknown>, question, why);
		const decision = pushDecision(ctx.next, { question, why, options, recommendation, ...(requirementId ? { requirementId } : {}), ...(boundNodeId ? { nodeId: boundNodeId } : {}), ...classification }, ctx.seq);
		ctx.applied.push(`${label}: filed owner decision ${decision.id}`);
		return decision.id;
	} catch (error) {
		ctx.dropped.push(`${label}: ${reason(error)}`);
		return undefined;
	}
}

function applyGap(ctx: VerdictContext, raw: unknown, label: string, defaultParentId: string | undefined): boolean {
	try {
		const notes: string[] = [];
		let spec = parseSpec(ctx.next, raw, "gap", { notes, requirePurpose: true });
		if (spec.parentId !== undefined && ctx.skippedRefs.has(spec.parentId)) fail(`depends on skipped item ${clip(spec.parentId, 40)}`);
		if (spec.dependsOn) {
			const kept = spec.dependsOn.filter((id) => findNode(ctx.next, id));
			for (const id of spec.dependsOn) if (!findNode(ctx.next, id)) notes.push(`dependsOn ${clip(id, 40)} is unknown (ignored)`);
			spec = { ...spec, ...(kept.length ? { dependsOn: kept } : {}) };
			if (!kept.length) delete spec.dependsOn;
		}
		// The judge's explicit parentId wins; the default is only a fallback.
		const parentId = spec.parentId !== undefined ? (ctx.refs.get(spec.parentId) ?? spec.parentId) : defaultParentId;
		if (parentId === undefined) fail(isTerminal(ctx.next.nodes[0].status) ? "the goal is closed" : "no open parent");
		// R5: work landing under a closed level reopens the closed chain (root
		// excluded) and invalidates the stale verification/completion basis —
		// the same way an explicit add under a closed parent does. The default
		// parent was already reopened by its caller; this covers a judge-named
		// closed parent. A closed goal takes no new work.
		// Review6 #16: the reopen and every admission check run on a scratch
		// clone first, so a gap that is duplicate, over capacity or otherwise
		// rejected leaves the live draft — and its verification basis —
		// untouched. Only a gap that will actually create a node mutates.
		const probe = clone(ctx.next);
		if (!isTerminal(probe.nodes[0].status) && reopenChain(probe, parentId, ctx.seq)) invalidateForReopen(probe, ctx.seq);
		const error = parentError(probe, parentId, ctx.limits, true);
		if (error) fail(error);
		const key = normalizeKey(spec.title);
		const duplicate = probe.nodes.find((n) => isOpen(n.status) && normalizeKey(n.title) === key);
		if (duplicate) fail(`duplicate of open node ${duplicate.id}`);
		roomForNode(ctx, probe);
		if (!isTerminal(ctx.next.nodes[0].status) && reopenChain(ctx.next, parentId, ctx.seq)) invalidateForReopen(ctx.next, ctx.seq);
		const node = createNode(ctx.next, parentId, spec, "proposed", "judge", ctx.seq, { verdictId: ctx.verdictId });
		if (spec.ref) ctx.refs.set(spec.ref, node.id);
		ctx.applied.push(`${label}: proposed ${node.id} under ${parentId}`);
		for (const note of notes) ctx.dropped.push(`${label}: ${note}`);
		return true;
	} catch (error) {
		if (isPlainObject(raw) && isNonEmptyString(raw.ref)) ctx.skippedRefs.add(raw.ref);
		ctx.dropped.push(`${label}: ${reason(error)}`);
		return false;
	}
}

function applyTriage(ctx: VerdictContext, output: Record<string, unknown>): string {
	const { next, seq } = ctx;
	const list = [output.items, output.candidates, output.verdicts].find(Array.isArray) as unknown[] | undefined;
	if (!list) {
		ctx.dropped.push("triage: no items array");
		return "not applied: no items";
	}
	const overall = overallReasoning(output);
	type Item = { id: string; verdict: string; raw: Record<string, unknown> };
	const pending: Item[] = [];
	const batch = new Set<string>();
	list.forEach((raw, index) => {
		if (!isPlainObject(raw) || !isNonEmptyString(raw.id)) {
			ctx.dropped.push(`triage #${index + 1}: item needs an id`);
			return;
		}
		const id = raw.id;
		const label = `triage ${clip(id, 40)}`;
		const node = findNode(next, id);
		if (!node) ctx.dropped.push(`${label}: unknown node`);
		else if (batch.has(id)) ctx.dropped.push(`${label}: duplicate item`);
		else if (node.status !== "candidate") ctx.dropped.push(`${label}: node is ${node.status}, not a candidate`);
		else if (raw.verdict !== "required" && raw.verdict !== "not_required" && raw.verdict !== "owner") ctx.dropped.push(`${label}: invalid verdict`);
		else {
			batch.add(id);
			pending.push({ id, verdict: raw.verdict, raw });
		}
	});
	// Candidates that were in the list but did not survive validation still
	// count as "skipped" for items that want to hang under them.
	const mentioned = new Set(list.filter(isPlainObject).map((raw) => raw.id).filter(isNonEmptyString));
	const outcome = new Map<string, string | null>(); // old id → new id when required, null otherwise
	const count = { required: 0, not_required: 0, owner: 0 };

	const applyItem = (item: Item, parentOverride: string | undefined): void => {
		const label = `triage ${item.id}`;
		const node = findNode(next, item.id) as SmartTodoNode;
		const raw = item.raw;
		try {
			if (item.verdict === "not_required") {
				const why = lenientString(raw.reasoning, "reasoning", MAX_RATIONALE_CHARS, false) ?? (overall ? clip(overall, MAX_RATIONALE_CHARS) : undefined);
				if (why === undefined) fail("reasoning is required to drop a candidate");
				node.status = "dropped";
				node.rationale = why;
				node.verdictId = ctx.verdictId;
				node.updatedSeq = seq;
				ctx.applied.push(`${label}: not required → dropped`);
			} else if (item.verdict === "owner") {
				const why = lenientString(raw.why ?? raw.reasoning, "reasoning", MAX_DECISION_WHY_CHARS, false) ?? (overall ? clip(overall, MAX_DECISION_WHY_CHARS) : undefined);
				if (why === undefined) fail("reasoning is required to ask the owner");
				const before = ctx.dropped.length;
				const filed = fileDecision(ctx, raw, label, node.id, { question: node.title, why });
				// An identical open question already covers it: still park the node.
				if (filed === undefined && !ctx.dropped[before]?.includes("duplicate of open decision")) {
					outcome.set(item.id, null);
					return;
				}
				if (filed === undefined) ctx.dropped.length = before;
				node.status = "blocked";
				node.rationale = clip(`waiting for the owner: ${why}`, MAX_RATIONALE_CHARS);
				node.verdictId = ctx.verdictId;
				node.updatedSeq = seq;
				if (filed === undefined) ctx.applied.push(`${label}: owner → blocked (decision already open)`);
				else ctx.applied[ctx.applied.length - 1] = `${label}: owner → blocked, filed owner decision ${filed}`;
			} else {
				const notes: string[] = [];
				const kind = raw.kind === undefined || raw.kind === null ? node.kind : checkKind(raw.kind);
				const title = lenientString(raw.title, "title", MAX_TITLE_CHARS, false) ?? node.title;
				const purpose = lenientString(raw.purpose, "purpose", MAX_PURPOSE_CHARS, false) ?? node.purpose;
				if (purpose === undefined) fail("purpose is required");
				const acceptance = lenientString(raw.acceptance, "acceptance", MAX_ACCEPTANCE_CHARS, false) ?? node.acceptance;
				const serves = raw.serves === undefined || raw.serves === null ? node.serves : parseServes(next, raw.serves, notes);
				const spec: NodeSpec = {
					title, kind: kind as SmartTodoKind, purpose,
					...(acceptance !== undefined && { acceptance }), ...(serves && { serves }), ...(node.ownerCheck && { ownerCheck: true }),
				};
				const targetParent = parentOverride ?? node.parentId as string;
				if (targetParent === node.parentId) {
					Object.assign(node, spec);
					if (!serves) delete node.serves;
					node.status = "proposed";
					node.verdictId = ctx.verdictId;
					node.updatedSeq = seq;
					outcome.set(item.id, item.id);
					ctx.applied.push(`${label}: required → proposed`);
				} else {
					if (targetParent === item.id) fail("a node cannot be its own parent");
					const error = parentError(next, targetParent, ctx.limits, true);
					if (error) fail(error);
					roomForNode(ctx);
					// Ids encode the parent and are never recycled: a re-parented
					// candidate is re-issued under the new parent, the old id retires.
					const moved = createNode(next, targetParent, spec, "proposed", node.origin, seq, { sourceNodeId: node.sourceNodeId, verdictId: ctx.verdictId });
					node.status = "dropped";
					node.rationale = `moved to ${moved.id} by triage ${ctx.verdictId}`;
					node.verdictId = ctx.verdictId;
					node.updatedSeq = seq;
					outcome.set(item.id, moved.id);
					ctx.applied.push(`${label}: required → proposed as ${moved.id} under ${targetParent}`);
				}
				for (const note of notes) ctx.dropped.push(`${label}: ${note}`);
				count.required += 1;
				return;
			}
			outcome.set(item.id, null);
			count[item.verdict as "not_required" | "owner"] += 1;
		} catch (error) {
			outcome.set(item.id, null);
			ctx.dropped.push(`${label}: ${reason(error)}`);
		}
	};

	let queue = pending;
	while (queue.length > 0) {
		const waiting: Item[] = [];
		for (const item of queue) {
			const wanted = item.verdict === "required" && isNonEmptyString(item.raw.parentId) ? item.raw.parentId : undefined;
			if (wanted === undefined || !mentioned.has(wanted) || wanted === item.id) {
				applyItem(item, wanted);
			} else if (outcome.has(wanted)) {
				const parent = outcome.get(wanted);
				if (parent) applyItem(item, parent);
				else {
					outcome.set(item.id, null);
					ctx.dropped.push(`triage ${item.id}: parent ${wanted} was skipped or not required`);
				}
			} else if (!batch.has(wanted)) {
				outcome.set(item.id, null);
				ctx.dropped.push(`triage ${item.id}: parent ${wanted} was skipped`);
			} else {
				waiting.push(item);
			}
		}
		if (waiting.length === queue.length) {
			for (const item of waiting) ctx.dropped.push(`triage ${item.id}: circular parent reference`);
			break;
		}
		queue = waiting;
	}
	return `${count.required} required, ${count.not_required} not required, ${count.owner} for the owner`;
}

function applyAcceptance(ctx: VerdictContext, output: Record<string, unknown>, subject: string | undefined): string {
	const { next, seq } = ctx;
	const node = subject === undefined ? undefined : findNode(next, subject);
	if (!node) {
		ctx.dropped.push(`acceptance: unknown node ${subject === undefined ? "(no subject)" : clip(subject, 40)}`);
		return "not applied: unknown node";
	}
	const label = `acceptance ${node.id}`;
	if (typeof output.achieved !== "boolean") {
		ctx.dropped.push(`${label}: achieved must be a boolean`);
		return "not applied: invalid output";
	}
	// A provisional (incomplete) acceptance never closes a node, even
	// if it claims achieved: only an explicitly complete judgement
	// may close (BLOCKER 8).
	const provisional = output.complete === false || output.provisional === true;
	if (!provisional) clearProvisionalForJudgement(ctx);
	const gaps = Array.isArray(output.gaps) ? output.gaps : [];
	const owner = isPlainObject(output.owner) ? output.owner : undefined;
	const method = (output.method_ok === false || output.methodOk === false) ? "; the method does not measure what the purpose asks" : "";
	if (!provisional && output.achieved && gaps.length === 0 && !owner) {
		const openDescendants = descendantsOf(next, node.id).filter((d) => isOpen(d.status));
		const refusal =
			node.id === "t0" ? "the root closes only through goal completion" :
			isTerminal(node.status) ? `node is already ${node.status}` :
			isUndecided(node.status) ? `node is ${node.status}, not accepted yet` :
			openDescendants.length > 0 ? `open descendants ${openDescendants.map((d) => d.id).join(", ")}` :
			// ownerCheck gates on classification + evidence, not on a
			// blanket refusal: a resolved owner_action/subjective decision
			// (owner did it / judged it) closes; explicit_authorization
			// still needs an active grant; objective_evidence (agent
			// work) never satisfies an owner check.
			node.ownerCheck && !next.decisions.some((d) => d.nodeId === node.id && decisionResolved(d) && d.resolutionType !== "objective_evidence" && (d.resolutionType !== "explicit_authorization" || next.authorizations.some((a) => a.status === "active" && a.source !== "judge" && (a.target === node.id || a.target === `node:${node.id}` || a.target === d.id)))) ? "the node needs the owner's check, a judge cannot close it" : undefined;
		if (refusal) {
			ctx.dropped.push(`${label}: ${refusal}`);
			return `achieved, not closed: ${refusal}${method}`;
		}
		node.status = "completed";
		node.completedSeq = seq;
		node.updatedSeq = seq;
		node.verdictId = ctx.verdictId;
		const reasoning = overallReasoning(output);
		if (node.evidence === undefined && reasoning) node.evidence = clip(reasoning, MAX_EVIDENCE_CHARS);
		ctx.applied.push(`${label}: achieved → completed`);
		return `achieved${method}`;
	}
	if (!provisional && output.achieved) ctx.dropped.push(`${label}: achieved=true contradicts its own gaps/owner question — node kept open`);
	if (provisional && output.achieved) ctx.dropped.push(`${label}: provisional judgement cannot close the node`);
	if (provisional) {
		// Keep findings provisional only: no nodes, no decisions.
		gaps.forEach((gap, index) => storeProvisional(ctx, "acceptance", node.id, "gap", gapKey(isPlainObject(gap) ? gap : {}, index), gap));
		const ownerItems = [...(Array.isArray(output.owners) ? output.owners : []), ...((Array.isArray(output.owners) ? [] : owner ? [owner] : []))];
		ownerItems.forEach((item) => storeProvisional(ctx, "acceptance", node.id, "decision", decisionKey(isPlainObject(item) ? item : {}), item));
		return `provisional: ${gaps.length} gap${gaps.length === 1 ? "" : "s"} held${method}`;
	}
	// R5: gaps proposed against a closed subject reopen the closed source
	// chain (root excluded) and invalidate the stale verification/completion
	// basis, so the proposed work lands under the reopened subject instead of
	// silently bubbling past its closure. A closed goal takes no new work.
	// Review6 #16: the eager reopen is transactional — when no gap ends up
	// creating a node, the reopened chain, the invalidated verification
	// basis and the reopened completion/control are rolled back.
	let parentId: string | undefined;
	let rollbackReopen: (() => void) | undefined;
	if (gaps.length > 0) {
		const snap = {
			nodes: next.nodes.map((n) => ({ n, status: n.status, completedSeq: n.completedSeq, updatedSeq: n.updatedSeq })),
			versions: { ...next.versions },
			completion: structuredClone(next.completion),
			control: structuredClone(next.control),
		};
		parentId = followUpParentReopen(next, node.id, ctx.limits, seq);
		rollbackReopen = () => {
			for (const s of snap.nodes) {
				s.n.status = s.status;
				if (s.completedSeq === undefined) delete s.n.completedSeq;
				else s.n.completedSeq = s.completedSeq;
				s.n.updatedSeq = s.updatedSeq;
			}
			next.versions = snap.versions;
			next.completion = snap.completion;
			next.control = snap.control;
		};
	}
	let created = 0;
	gaps.forEach((gap, index) => {
		if (applyGap(ctx, gap, `${label} gap ${index + 1}`, parentId)) created += 1;
	});
	if (created === 0 && rollbackReopen !== undefined) rollbackReopen();
	// File every owner obligation: structured owners[] when present;
	// the legacy single `owner` only when owners[] is absent (one
	// question must never become two decisions).
	const ownerItems = Array.isArray(output.owners) ? output.owners : owner ? [owner] : [];
	let filedOwners = 0;
	ownerItems.forEach((item) => {
		if (fileDecision(ctx, item, `${label} owner`, node.id) !== undefined) filedOwners += 1;
	});
	return `not achieved: ${created} gap${created === 1 ? "" : "s"} proposed${filedOwners === 1 ? ", owner decision needed" : filedOwners ? `, ${filedOwners} owner decisions needed` : ""}${method}`;
}

function applyStop(ctx: VerdictContext, output: Record<string, unknown>, subject: string | undefined): string {
	const { next, seq } = ctx;
	const verdict = output.verdict;
	if (verdict !== "done" && verdict !== "continue" && verdict !== "owner") {
		ctx.dropped.push("stop: invalid verdict");
		return "not applied: invalid verdict";
	}
	const gaps = Array.isArray(output.gaps) ? output.gaps : [];
	const decisions = Array.isArray(output.decisions) ? output.decisions : [];
	const provisional = output.complete === false || output.provisional === true;
	if (!provisional) clearProvisionalForJudgement(ctx);
	if (provisional) {
		gaps.forEach((gap, index) => storeProvisional(ctx, "stop", undefined, "gap", gapKey(isPlainObject(gap) ? gap : {}, index), gap));
		decisions.forEach((decision) => storeProvisional(ctx, "stop", undefined, "decision", decisionKey(isPlainObject(decision) ? decision : {}), decision));
		return `provisional ${verdict}: findings held`;
	}
	// R3: a clean `done` closes its subject node deterministically,
	// without waiting for a model `done` call. The root stays gated
	// by goal completion; open descendants / undecided / ownerCheck
	// refuse exactly as an acceptance verdict does. No subject (the
	// usual whole-map stop) closes nothing directly — commit's
	// reconcile scan still auto-closes parents whose children are
	// all terminal.
	if (verdict === "done" && gaps.length === 0 && decisions.length === 0 && subject !== undefined) {
		const node = findNode(next, subject);
		const step = typeof output.next === "string" && output.next.trim() ? ` — next: ${output.next.trim()}` : "";
		if (!node) {
			ctx.dropped.push(`stop: unknown node ${clip(subject, 40)}`);
			return `done${step}`;
		}
		const openDescendants = descendantsOf(next, node.id).filter((d) => isOpen(d.status));
		const refusal =
			node.id === "t0" ? "the root closes only through goal completion" :
			isTerminal(node.status) ? `node is already ${node.status}` :
			isUndecided(node.status) ? `node is ${node.status}, not accepted yet` :
			openDescendants.length > 0 ? `open descendants ${openDescendants.map((d) => d.id).join(", ")}` :
			node.ownerCheck && !ownerCheckSatisfied(next, node) ? "the node needs the owner's check, a judge cannot close it" : undefined;
		if (refusal) {
			ctx.dropped.push(`stop ${node.id}: done, not closed: ${refusal}`);
			return `done, not closed: ${refusal}${step}`;
		}
		node.status = "completed";
		node.completedSeq = seq;
		node.updatedSeq = seq;
		node.verdictId = ctx.verdictId;
		const reasoning = overallReasoning(output);
		if (node.evidence === undefined && reasoning) node.evidence = clip(reasoning, MAX_EVIDENCE_CHARS);
		ctx.applied.push(`stop ${node.id}: done → completed`);
		return `done: ${node.id} closed${step}`;
	}
	let created = 0;
	let filed = 0;
	if (verdict === "done") {
		if (gaps.length > 0) ctx.dropped.push("stop: gaps ignored on verdict done");
	} else {
		// Stop gaps attach to the current focus (or its nearest open ancestor),
		// not blindly to the root.
		const focusNode = ctx.next.focus ? findNode(ctx.next, ctx.next.focus) : undefined;
		const parentId = focusNode && isOpen(focusNode.status) ? followUpParent(ctx.next, focusNode.id, ctx.limits) : followUpParent(ctx.next, "t0", ctx.limits);
		gaps.forEach((gap, index) => {
			if (applyGap(ctx, gap, `stop gap ${index + 1}`, parentId)) created += 1;
		});
	}
	// Owner obligations are preserved regardless of the overall verdict:
	// a mixed continue/done verdict must not lose a decision (6.3).
	decisions.forEach((decision, index) => {
		if (fileDecision(ctx, decision, `stop decision ${index + 1}`) !== undefined) filed += 1;
	});
	const step = typeof output.next === "string" && output.next.trim() ? ` — next: ${output.next.trim()}` : "";
	if (verdict === "done") return `done${filed ? `, ${filed} decision${filed === 1 ? "" : "s"} filed` : ""}${step}`;
	if (verdict === "continue") return `continue: ${created} gap${created === 1 ? "" : "s"} proposed${filed ? `, ${filed} decision${filed === 1 ? "" : "s"} filed` : ""}${step}`;
	return `owner: ${filed} decision${filed === 1 ? "" : "s"} filed${created ? `, ${created} gap${created === 1 ? "" : "s"} proposed` : ""}${step}`;
}

/** Does this recorded owner input waive `requirementId`? Requires a
 *  waiver/withdrawal intent expression and no explicit naming of a
 *  different requirement id. Negated intent ("不要豁免", "do not waive")
 *  is a refusal, never a waiver. */
export function ownerWaiverIntent(text: string, requirementId: string): boolean {
	const t = (text ?? "").trim();
	if (!t) return false;
	// Exact binding: the text must name THIS requirement id and no
	// other requirement id. Unscoped waiver words ("不用", "skip")
	// waive nothing — they may concern an unrelated action.
	const named = [...t.matchAll(/\b(R\d+)\b/g)].map((m) => m[1]);
	if (named.length === 0 || !named.includes(requirementId) || named.some((id) => id !== requirementId)) return false;
	if (/(?:不要|别|不|没|未|先别|先不|暂缓|never|do\s*not|don't|not)\s*(?:豁免|放弃|waive|skip|drop|免除)/i.test(t)) return false;
	if (!/(?:放弃|豁免|免除|撤回|放松|忽略|不需要|不用|暂不|可以不|不再|no longer|waive|waived|skip|drop(?:ping)?|forget about|not required|exempt|relax|ignore)/i.test(t)) return false;
	return true;
}

function applyLedger(ctx: VerdictContext, output: Record<string, unknown>, source: { kind: SmartTodoRequirement["source"]["kind"]; ref?: string }): string {
	const { next, seq } = ctx;
	const count = { add: 0, modify: 0, waive: 0, answers: 0 };
	const each = (key: keyof typeof count, apply: (raw: Record<string, unknown>, quote: string) => string, name: (raw: Record<string, unknown>, index: number) => string) => {
		const list = Array.isArray(output[key]) ? output[key] as unknown[] : [];
		list.forEach((raw, index) => {
			const label = `ledger ${key === "answers" ? "answer" : key} ${isPlainObject(raw) ? name(raw, index) : `#${index + 1}`}`;
			try {
				if (!isPlainObject(raw)) fail("not an object");
				// Whether the quote really is the owner's words is checked upstream.
				const quote = lenientString(raw.quote, "quote", MAX_REQUIREMENT_QUOTE_CHARS, true);
				ctx.applied.push(`${label}: ${apply(raw, quote)}`);
				if (ctx.quotes.length < MAX_VERDICT_QUOTES) ctx.quotes.push(quote);
				count[key] += 1;
			} catch (error) {
				ctx.dropped.push(`${label}: ${reason(error)}`);
			}
		});
	};
	const byId = (raw: Record<string, unknown>, index: number) => (isNonEmptyString(raw.id) ? clip(raw.id, 20) : `#${index + 1}`);
	const requirement = (raw: Record<string, unknown>): SmartTodoRequirement => {
		const found = isNonEmptyString(raw.id) ? next.requirements.find((r) => r.id === raw.id) : undefined;
		if (!found) fail("unknown requirement");
		return found;
	};

	// Mechanical guard against restated requirements (#209 live run, defect 3).
	// The quote rule compares against requirements that existed BEFORE this
	// verdict: two demands of one sentence may share its quote in one pass.
	const existing = next.requirements.map((r) => ({ id: r.id, quote: looseKey(r.quote) }));
	each("add", (raw, quote) => {
		const text = lenientString(raw.text, "text", MAX_REQUIREMENT_TEXT_CHARS, true);
		const duplicate = next.requirements.find((r) => looseKey(r.text) === looseKey(text));
		if (duplicate) fail(`duplicate of ${duplicate.id}`);
		const quoted = looseKey(quote);
		const sameQuote = quoted ? existing.find((r) => r.quote === quoted) : undefined;
		if (sameQuote) fail(`restates ${sameQuote.id} (same owner quote)`);
		if (next.requirements.length >= MAX_REQUIREMENTS) fail(`too many requirements (max ${MAX_REQUIREMENTS})`);
		let itemSource = source;
		if (raw.source !== undefined && raw.source !== null) itemSource = parseSource(raw.source);
		const id = nextSerialId("R", next.requirements);
		next.requirements.push({
			id, text, quote, source: { ...itemSource, seq }, origin: "judge", status: "open", subjectRevision: 1,
			...(raw.ownerCheck === true && { ownerCheck: true }),
		});
		next.versions = bumpVersion(next.versions, "requirementVersion");
		return `added ${id}`;
	}, (_raw, index) => `#${index + 1}`);
	each("modify", (raw, quote) => {
		const target = requirement(raw);
		const newText = lenientString(raw.text, "text", MAX_REQUIREMENT_TEXT_CHARS, true);
		if (newText !== target.text || quote !== target.quote) clearWaiverOnSubjectChange(next, target);
		target.text = newText;
		target.quote = quote;
		target.status = "open";
		next.versions = bumpVersion(next.versions, "requirementVersion");
		return "restated by the owner";
	}, byId);
	each("waive", (raw, quote) => {
		const target = requirement(raw);
		// Persist a versioned owner-sourced waiver record (verify.ts counts
		// only such waivers) plus the matching verification. A judge may
		// only waive when it cites a recorded APPLIED owner input: no
		// verdict-source ref, no quote-derived synthetic identity.
		const cited = isNonEmptyString(raw.inputEventId) ? raw.inputEventId as string : isNonEmptyString(raw.ownerMessageId) ? raw.ownerMessageId as string : undefined;
		const recorded = cited === undefined ? undefined : next.inputs.find((e) => e.eventId === cited || e.messageId === cited);
		if (!recorded || recorded.state !== "applied") fail("ledger waive needs a recorded applied owner input event");
		// The cited applied input is the immutable source: the judge's
		// quote must be verbatim inside it, and the input itself must
		// carry waiver intent for this requirement. A judge paraphrase
		// or a message that waives a different requirement never counts.
		if (!recorded.text.includes(quote)) fail("ledger waive quote is not verbatim in the cited owner input");
		if (!ownerWaiverIntent(recorded.text, target.id)) fail("cited owner input does not waive this requirement");
		const sourceOwnerMessageId = recorded.eventId;
		const waiver = waiverFor(target, sourceOwnerMessageId, "waive", [target.id]);
		target.status = "waived";
		target.waiver = waiver;
		target.evidence = clip(`waived by the owner: ${quote}`, MAX_EVIDENCE_CHARS);
		next.verifications = [...next.verifications.filter((v) => v.requirementId !== target.id), {
			requirementId: target.id, requirementVersion: waiver.version, kind: target.kind ?? "deliverable", status: "waived",
			evidenceRefs: [{ id: sourceOwnerMessageId, kind: "owner_message", locator: sourceOwnerMessageId }],
			counterEvidenceRefs: [], verifiedBy: "owner" as const, verifiedAt: "", waiver,
			validForGoalVersion: next.versions.goalVersion, validForEvidenceVersion: next.versions.evidenceVersion,
		}];
		return "waived by the owner";
	}, byId);
	// Judge-supplied free text is never an owner answer: only an answer
	// bound to a recorded APPLIED owner input is committed, and it lands
	// as waiting_agent for thread-judge classification, never resolved.
	each("answers", (raw) => {
		const decision = isNonEmptyString(raw.decisionId) ? next.decisions.find((d) => d.id === raw.decisionId) : undefined;
		if (!decision) fail("unknown owner decision");
		if (!decisionOpen(decision)) fail("decision is already answered");
		const cited = isNonEmptyString(raw.inputEventId) ? raw.inputEventId as string : isNonEmptyString(raw.ownerMessageId) ? raw.ownerMessageId as string : undefined;
		const recorded = cited === undefined ? undefined : next.inputs.find((e) => e.eventId === cited || e.messageId === cited);
		if (!recorded || recorded.state !== "applied") fail("ledger answer needs a recorded applied owner input event");
		// Owner text is the recorded applied input verbatim, never the
		// judge's paraphrase (raw.answer).
		const answer = lenientString(recorded.text, "answer", MAX_OWNER_ANSWER_CHARS, true);
		decision.thread = [...decision.thread, { seq, role: "owner" as const, text: answer, inputEventId: recorded.eventId, evidence: recorded.eventId, ...(recorded.messageId ? { ownerMessageId: recorded.messageId, sourceOwnerMessageId: recorded.messageId } : {}), createdAt: "" }];
		decision.answer = answer;
		decision.status = "waiting_agent";
		next.versions = bumpVersion(next.versions, "threadVersion");
		return "recorded as waiting_agent";
	}, (raw, index) => (isNonEmptyString(raw.decisionId) ? clip(raw.decisionId, 20) : `#${index + 1}`));
	return `${count.add} added, ${count.modify} modified, ${count.waive} waived, ${count.answers} answered`;
}

function applyPlan(ctx: VerdictContext, output: Record<string, unknown>): string {
	if (output.verdict !== "accept" && output.verdict !== "revise") {
		ctx.dropped.push("plan: verdict must be accept or revise");
		return "not applied: invalid verdict";
	}
	const issues = Array.isArray(output.issues) ? output.issues.filter(isPlainObject) : [];
	if (output.verdict === "revise" && issues.length === 0) ctx.dropped.push("plan: revise without issues");
	return output.verdict === "accept" ? "plan accepted" : `plan needs revision: ${issues.length} issue${issues.length === 1 ? "" : "s"}`;
}

/** Apply one judge output item by item. Invalid items (and items that depend
 *  on them) land in `dropped`; everything else applies; a verdict record is
 *  always appended. Only a non-object output throws. `meta.subject` is the
 *  node a triage/acceptance verdict is about; `meta.source` tags ledger adds. */
export function applyVerdict(
	prev: SmartTodoState,
	kind: SmartTodoVerdictKind,
	output: unknown,
	meta: { model?: string; subject?: string; judgementId?: string; source?: { kind: "goal" | "owner_message" | "document"; ref?: string }; timing?: { wallMs?: number; calls?: number; parallel?: number; partial?: boolean; lagMs?: number; language?: string } },
	limits: Limits,
): { state: SmartTodoState; applied: string[]; dropped: string[] } {
	if (prev === undefined) fail("cannot apply a verdict without state");
	checkLimits(limits);
	if (!VERDICT_KINDS.includes(kind)) fail(`unknown verdict kind: ${String(kind)}`);
	if (!isPlainObject(output)) fail("verdict output must be an object");
	const info = isPlainObject(meta) ? meta : {};
	const subject = isNonEmptyString(info.subject) ? clip(info.subject, MAX_REF_CHARS) : undefined;
	const model = isNonEmptyString(info.model) ? clip(info.model, MAX_REF_CHARS) : undefined;
	const judgementId = isNonEmptyString(info.judgementId) ? clip(info.judgementId, MAX_REF_CHARS) : undefined;
	let source: { kind: SmartTodoRequirement["source"]["kind"]; ref?: string } = { kind: "owner_message" };
	if (info.source !== undefined) source = parseSource(info.source);

	const findings = parseFindings(output.findings);
	const run = (allowCreate: boolean) => {
		const next = clone(prev);
		const verdictId = nextSerialId("v", next.verdicts);
		const ctx: VerdictContext = {
			next, seq: next.seq + 1, verdictId, judgementId: judgementId ?? verdictId, limits, allowCreate,
			applied: [], dropped: [], quotes: [], refs: new Map(), skippedRefs: new Set(),
		};
		// Provisional (incomplete) judgements store findings separately
		// and never close a node or create authoritative gaps/decisions;
		// the index gates authoritative verification/completion on the
		// explicit `complete` flag. A final result with the same
		// judgementId clears the provisional bucket before applying.
		const conclusion =
			kind === "ledger" ? applyLedger(ctx, output, source) :
			kind === "triage" ? applyTriage(ctx, output) :
			kind === "acceptance" ? applyAcceptance(ctx, output, subject) :
			kind === "plan" ? applyPlan(ctx, output) :
			applyStop(ctx, output, subject);
		if (kind === "acceptance" && Array.isArray(output.quotes)) {
			for (const quote of output.quotes) {
				if (isNonEmptyString(quote) && ctx.quotes.length < MAX_VERDICT_QUOTES) ctx.quotes.push(clip(quote, MAX_REQUIREMENT_QUOTE_CHARS));
			}
		}
		next.verdicts.push({
			id: ctx.verdictId, kind, ...(subject !== undefined && { subject }),
			conclusion: clip(conclusion, MAX_VERDICT_CONCLUSION_CHARS), reasoning: overallReasoning(output),
			quotes: ctx.quotes, seq: ctx.seq, ...(model !== undefined && { model }),
			...(findings !== undefined && { findings }),
			...(info.timing?.wallMs !== undefined && { wallMs: Math.round(info.timing.wallMs) }),
			...(info.timing?.calls !== undefined && { calls: Math.round(info.timing.calls) }),
			...(info.timing?.parallel !== undefined && { parallel: Math.round(info.timing.parallel) }),
			...(info.timing?.partial !== undefined && { partial: info.timing.partial }),
			...(info.timing?.lagMs !== undefined && { lagMs: Math.round(info.timing.lagMs) }),
			...(info.timing?.language !== undefined && { language: info.timing.language }),
		});
		return { state: commit(next, limits), applied: ctx.applied, dropped: ctx.dropped };
	};
	try {
		return run(true);
	} catch {
		// Byte cap: keep every non-growing effect, name the nodes that did not fit.
		return run(false);
	}
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Escape user/judge text for model-facing rendering: Cc/Cf chars become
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
/** Delimited and byte-bounded; the cut never leaves a dangling escape. */
function brief(value: string, bytes: number): string {
	const escaped = escapeData(value);
	if (byteLen(escaped) <= bytes) return `"${escaped}"`;
	return `"${truncateToBytes(escaped, bytes).replace(/\\+$/, "").replace(/&[a-z]*$/, "")}…"`;
}

type Format = (value: string, bytes: number) => string;

const MARKERS: Record<SmartTodoStatus, string> = {
	candidate: "?",
	proposed: "!",
	pending: "○",
	in_progress: "▶",
	blocked: "⏸",
	completed: "✓",
	dropped: "✗",
};
const REQUIREMENT_MARKERS: Record<SmartTodoRequirement["status"], string> = { open: "○", met: "✓", waived: "–" };

function countSuffix(state: SmartTodoState, node: SmartTodoNode): string {
	const descendants = descendantsOf(state, node.id);
	let archived = 0;
	for (const n of [node, ...descendants]) archived += (n.archived?.completed ?? 0) + (n.archived?.dropped ?? 0);
	if (descendants.length + archived === 0) return "";
	const closed = descendants.filter((d) => isTerminal(d.status)).length + archived;
	const undecided = descendants.filter((d) => isUndecided(d.status)).length;
	return ` ${closed}/${descendants.length + archived} done${undecided > 0 ? `, ${undecided} undecided` : ""}${archived > 0 ? ` (${archived} archived)` : ""}`;
}

/** Focus branch expanded, the other branches collapsed to their counts. */
function renderTreeLines(state: SmartTodoState, format: Format, withPurpose: boolean): string[] {
	const focusPath = new Set<string>();
	if (state.focus) for (const node of lineage(state, state.focus)) focusPath.add(node.id);
	const lines: string[] = [];
	const walk = (node: SmartTodoNode, depth: number, expanded: boolean) => {
		let line = `${"  ".repeat(depth)}${MARKERS[node.status]} ${node.id} ${format(node.title, 72)}${countSuffix(state, node)}`;
		if (withPurpose && expanded && node.kind === "subgoal" && node.purpose) line += `  (purpose: ${format(node.purpose, 72)})`;
		// A node whose only report is a failure or a head must not read as reported.
		if (isOpen(node.status) && node.report?.failed) line += "  [report FAILED: not a result]";
		else if (isOpen(node.status) && node.report?.incomplete) line += "  [report INCOMPLETE]";
		lines.push(line);
		const kids = childrenOf(state, node.id);
		if (kids.length === 0) return;
		if (!(expanded || (depth === 0 && !state.focus))) return;
		for (const kid of kids) {
			walk(kid, depth + 1, !state.focus || focusPath.has(kid.id) || state.focus === "t0" || kid.id.startsWith(`${state.focus}.`));
		}
	};
	walk(state.nodes[0], 0, true);
	return lines;
}

function nextActionable(state: SmartTodoState): SmartTodoNode[] {
	// The root is never a Next action; undecided and blocked nodes are not startable.
	const open = state.nodes.filter((n) => n.id !== "t0" && (n.status === "pending" || n.status === "in_progress"));
	const leaves = open.filter((n) => !childrenOf(state, n.id).some((c) => isOpen(c.status)));
	const rank: Record<string, number> = { now: 0, next: 1, later: 2 };
	const inFocus = (n: SmartTodoNode): number => (state.focus && (n.id === state.focus || n.id.startsWith(`${state.focus}.`)) ? 1 : 0);
	const running = (n: SmartTodoNode): number => (n.status === "in_progress" ? 1 : 0);
	return [...leaves]
		.sort((a, b) => inFocus(b) - inFocus(a) || (rank[a.priority ?? "next"] - rank[b.priority ?? "next"]) || running(b) - running(a) || a.createdSeq - b.createdSeq)
		.slice(0, 3);
}

function diffLine(current: SmartTodoState, previous: SmartTodoState, format: Format, compact: boolean): string | undefined {
	const prevById = new Map(previous.nodes.map((n) => [n.id, n]));
	const became = (status: SmartTodoStatus) => current.nodes.filter((n) => n.status === status && prevById.has(n.id) && prevById.get(n.id)?.status !== status);
	const added = current.nodes.filter((n) => !prevById.has(n.id));
	const prevRequirements = new Map(previous.requirements.map((r) => [r.id, r.status]));
	const prevDecisions = new Map(previous.decisions.map((d) => [d.id, d.status]));
	const nodes = (list: SmartTodoNode[], withEvidence = false) =>
		list.slice(0, 4).map((n) => (compact ? n.id : `${n.id} ${format(n.title, 60)}${withEvidence && n.evidence ? ` (evidence: ${format(n.evidence, 80)})` : ""}`)).join(", ") +
		(list.length > 4 ? ` (+${list.length - 4} more)` : "");
	const ids = (list: string[]) => list.slice(0, 6).join(", ") + (list.length > 6 ? ` (+${list.length - 6} more)` : "");
	const parts: string[] = [];
	const push = (label: string, list: SmartTodoNode[], withEvidence = false) => {
		if (list.length > 0) parts.push(`${label} ${nodes(list, withEvidence)}`);
	};
	push("added", added.filter((n) => !isUndecided(n.status)));
	push("new undecided", added.filter((n) => isUndecided(n.status)));
	push("proposed", became("proposed"));
	push("accepted", current.nodes.filter((n) => n.status === "pending" && isUndecided(prevById.get(n.id)?.status ?? "pending")));
	push("started", became("in_progress"));
	push("blocked", became("blocked"));
	push("completed", became("completed"), true);
	push("dropped", became("dropped"));
	const newRequirements = current.requirements.filter((r) => !prevRequirements.has(r.id)).map((r) => r.id);
	const metRequirements = current.requirements.filter((r) => r.status === "met" && prevRequirements.has(r.id) && prevRequirements.get(r.id) !== "met").map((r) => r.id);
	const waivedRequirements = current.requirements.filter((r) => r.status === "waived" && prevRequirements.has(r.id) && prevRequirements.get(r.id) !== "waived").map((r) => r.id);
	const reopenedRequirements = current.requirements.filter((r) => r.status === "open" && prevRequirements.has(r.id) && prevRequirements.get(r.id) !== "open").map((r) => r.id);
	if (newRequirements.length > 0) parts.push(`new requirements ${ids(newRequirements)}`);
	if (metRequirements.length > 0) parts.push(`requirements met ${ids(metRequirements)}`);
	if (waivedRequirements.length > 0) parts.push(`requirements waived ${ids(waivedRequirements)}`);
	if (reopenedRequirements.length > 0) parts.push(`requirements reopened ${ids(reopenedRequirements)}`);
	const newDecisions = current.decisions.filter((d) => !prevDecisions.has(d.id)).map((d) => d.id);
	const answered = current.decisions.filter((d) => {
		const before = previous.decisions.find((x) => x.id === d.id);
		return decisionResolved(d) && before !== undefined && !decisionResolved(before);
	}).map((d) => d.id);
	if (newDecisions.length > 0) parts.push(`owner decisions filed ${ids(newDecisions)}`);
	if (answered.length > 0) parts.push(`owner answered ${ids(answered)}`);
	return parts.length > 0 ? `Changes: ${parts.join("; ")}` : undefined;
}

/** Model-facing recap, at most MAX_RECAP_BYTES: goal, requirement ledger
 *  (open first), focus branch expanded with the rest collapsed to counts,
 *  undecided nodes with their purpose, open owner decisions and the newest
 *  verdict. Every free-text value is escaped and delimited as data. */
export function recap(state: SmartTodoState, previous?: SmartTodoState): string {
	const full = buildRecap(state, previous, false);
	return byteLen(full) <= MAX_RECAP_BYTES ? full : truncateToBytes(buildRecap(state, previous, true), MAX_RECAP_BYTES);
}

function buildRecap(state: SmartTodoState, previous: SmartTodoState | undefined, compact: boolean): string {
	const format: Format = compact ? brief : (value) => quoted(value);
	const head = [`[Smart TODO rev ${state.revision}]`, `Goal: ${format(state.goal.text, 300)}`];
	const changes = previous && previous !== state ? diffLine(state, previous, format, compact) : undefined;
	if (changes) head.push(changes);
	const openBtw = state.btw.filter((b) => b.status === "open").length;
	head.push(state.mainline.text ? `Mainline: ${format(state.mainline.text, 200)} (BTW side-track: ${state.btw.length} entr${state.btw.length === 1 ? "y" : "ies"}, ${openBtw} open — side-track only, never blocks completion)` : `BTW side-track: ${state.btw.length} entries, ${openBtw} open (side-track only, never blocks completion)`);

	const byStatus = (status: SmartTodoRequirement["status"]) => state.requirements.filter((r) => r.status === status);
	const requirements = [...byStatus("open"), ...byStatus("met"), ...byStatus("waived")];
	const requirementHeader = requirements.length > 0
		? `Requirements (${byStatus("open").length} open, ${byStatus("met").length} met, ${byStatus("waived").length} waived):`
		: "Requirements: none recorded yet";
	const requirementRows = requirements.map((r) => ({
		id: r.id,
		line: `  ${REQUIREMENT_MARKERS[r.status]} ${r.id} ${r.status} ${format(r.text, 96)}${r.ownerCheck ? " [owner check]" : ""}`,
	}));

	const tree = renderTreeLines(state, format, !compact);

	const focusNode = state.focus ? findNode(state, state.focus) : undefined;
	const focusLine = focusNode ? `Focus: ${focusNode.id} ${format(focusNode.title, 120)}` : "Focus: none";
	const undecided = state.nodes.filter((n) => isUndecided(n.status));
	const next = nextActionable(state);
	const nextLine = next.length > 0 ? `Next: ${next.map((n) => `${n.id} ${format(n.title, 60)}`).join("; ")}` :
		undecided.length > 0 ? "Next: decide the undecided nodes below." :
		state.nodes.length === 1 && !state.nodes[0].archived ? "Next: use init with items (omit goal) to map the requested outcomes." :
		state.nodes.some((n) => n.id !== "t0" && isOpen(n.status)) ? "Next: no startable node — resolve the blocked ones." :
		"Next: all nodes closed — check every requirement before completing the goal.";

	const undecidedRows = undecided.map((n) => ({
		id: n.id,
		line: `  ${MARKERS[n.status]} ${n.id} ${n.status} ${format(n.title, 72)}${n.purpose ? ` — purpose ${format(n.purpose, 84)}` : ""}`,
	}));
	const decisionRows = state.decisions.filter(decisionOpen).map((d) => ({
		id: d.id,
		line: `  ${d.id} ${format(d.question, 110)}${d.nodeId ? ` (node ${d.nodeId})` : ""}`,
	}));
	const verdict = state.verdicts.at(-1);
	const tail: string[] = [];
	if (verdict) {
		tail.push(`Latest verdict: ${verdict.id} ${verdict.kind}${verdict.subject ? ` on ${format(verdict.subject, 24)}` : ""}: ${format(verdict.conclusion, 220)}`);
	}
	const undecidedHeader = "Undecided (accept or reject each with decide):";
	const decisionHeader = "Open owner decisions (only the owner can answer):";

	if (!compact) {
		return [
			...head, requirementHeader, ...requirementRows.map((r) => r.line), ...tree, focusLine, nextLine,
			...(undecidedRows.length > 0 ? [undecidedHeader, ...undecidedRows.map((r) => r.line)] : []),
			...(decisionRows.length > 0 ? [decisionHeader, ...decisionRows.map((r) => r.line)] : []),
			...tail,
		].join("\n");
	}

	// Budgeted assembly: the fixed lines are bounded by `brief`, sections then
	// draw on what is left in priority order; ids survive when text does not.
	const fixed = [...head, requirementHeader, focusLine, nextLine, ...tail];
	let remaining = MAX_RECAP_BYTES - byteLen(fixed.join("\n")) - 8;
	const take = (rows: { id: string; line: string }[], header: string | undefined, sectionCap: number): string[] => {
		if (rows.length === 0) return [];
		const out: string[] = [];
		const reserve = 96; // the "(+N more: …)" line
		let budget = Math.min(sectionCap, remaining) - (header ? byteLen(header) + 1 : 0) - reserve;
		let used = header ? byteLen(header) + 1 : 0;
		if (header) out.push(header);
		let index = 0;
		for (; index < rows.length; index += 1) {
			const size = byteLen(rows[index].line) + 1;
			if (size > budget) break;
			budget -= size;
			used += size;
			out.push(rows[index].line);
		}
		if (index < rows.length) {
			const rest = rows.slice(index).map((r) => r.id);
			const more = `  (+${rest.length} more: ${rest.slice(0, 8).join(", ")}${rest.length > 8 ? ", …" : ""})`;
			out.push(more);
			used += byteLen(more) + 1;
		}
		remaining -= used;
		return out;
	};
	const requirementLines = take(requirementRows, undefined, 760);
	const undecidedLines = take(undecidedRows, undecidedHeader, 700);
	const decisionLines = take(decisionRows, decisionHeader, 380);
	const treeLines: string[] = [];
	let omitted = 0;
	remaining -= 40; // the omitted-rows line
	for (const row of tree) {
		const size = byteLen(row) + 1;
		if (size > remaining) {
			omitted += 1;
			continue;
		}
		remaining -= size;
		treeLines.push(row);
	}
	if (omitted > 0) treeLines.push(`  (+${omitted} tree rows omitted)`);
	return [...head, requirementHeader, ...requirementLines, ...treeLines, focusLine, nextLine, ...undecidedLines, ...decisionLines, ...tail].join("\n");
}

/** Uncapped render of the whole map for judge materials: ledger with quotes,
 *  every node with its fields and bounded report, decisions and verdicts. */
export function renderFull(state: SmartTodoState): string {
	const lines: string[] = [`[Smart TODO rev ${state.revision}]`, `Goal: ${quoted(state.goal.text)}`];
	lines.push(`Mainline: ${quoted(state.mainline.text)}${state.mainline.btwId ? ` (promoted from BTW ${state.mainline.btwId})` : ""}`);
	if (state.goal.requestExcerpt) lines.push(`Original request: ${quoted(state.goal.requestExcerpt)}`);
	lines.push("", `Requirements (${state.requirements.length}):`);
	if (state.requirements.length === 0) lines.push("  (none recorded)");
	for (const r of state.requirements) {
		lines.push(`  ${REQUIREMENT_MARKERS[r.status]} ${r.id} [${r.status}${r.ownerCheck ? ", owner check" : ""}; from ${r.source.kind}, recorded by ${r.origin}] ${quoted(r.text)}`);
		lines.push(`      quote: ${quoted(r.quote)}`);
		if (r.evidence) lines.push(`      evidence: ${quoted(r.evidence)}`);
		if (r.nodes?.length) lines.push(`      delivered by: ${r.nodes.join(", ")}`);
	}
	lines.push("", `Tree (${state.nodes.length} nodes, focus ${state.focus ?? "none"}):`);
	const walk = (node: SmartTodoNode, depth: number) => {
		const pad = "  ".repeat(depth + 1);
		const tags = [node.kind, node.status, `by ${node.origin}`];
		if (node.ownerCheck) tags.push("owner check");
		if (node.priority) tags.push(node.priority);
		if (node.verdictId) tags.push(node.verdictId);
		if (node.sourceNodeId) tags.push(`from ${node.sourceNodeId}`);
		lines.push(`${pad}${MARKERS[node.status]} ${node.id} [${tags.join(", ")}] ${quoted(node.title)}`);
		const field = (label: string, value: string | undefined) => {
			if (value) lines.push(`${pad}    ${label}: ${quoted(value)}`);
		};
		field("purpose", node.purpose);
		field("acceptance", node.acceptance);
		field("whyHere", node.whyHere);
		if (node.dependsOn?.length) lines.push(`${pad}    dependsOn: ${node.dependsOn.join(", ")}`);
		if (node.unverified) lines.push(`${pad}    UNVERIFIED: a read-only (scout) report claimed execution`);
		if (node.dispatch) lines.push(`${pad}    dispatch: ${node.dispatch.state}${node.dispatch.agent ? ` (${node.dispatch.agent})` : ""}`);
		if (node.serves?.length) lines.push(`${pad}    serves: ${node.serves.join(", ")}`);
		field("evidence", node.evidence);
		field("rationale", node.rationale);
		if (node.archived) lines.push(`${pad}    archived closed children: ${node.archived.completed} completed, ${node.archived.dropped} dropped`);
		if (node.report?.incomplete) lines.push(`${pad}    report INCOMPLETE: only its head was delivered; not judged`);
		if (node.report?.failed) lines.push(`${pad}    report FAILED: the subagent failed or was cancelled; this is not a result and it was not judged`);
		if (node.report) {
			field("report result", node.report.result);
			field("report evidence", node.report.evidence);
			field("report method", node.report.method);
			for (const caveat of node.report.caveats) field("report caveat", caveat);
			for (const discovery of node.report.discoveries) field("report discovery", discovery);
		}
		for (const kid of childrenOf(state, node.id)) walk(kid, depth + 1);
	};
	walk(state.nodes[0], 0);
	lines.push("", `Owner decisions (${state.decisions.length}):`);
	if (state.decisions.length === 0) lines.push("  (none)");
	for (const d of state.decisions) {
		lines.push(`  ${d.id} [${d.status}${d.nodeId ? `, node ${d.nodeId}` : ""}] ${quoted(d.question)}`);
		lines.push(`      why: ${quoted(d.why)}`);
		if (d.options.length > 0) lines.push(`      options: ${d.options.map(quoted).join(" | ")}`);
		if (d.recommendation) lines.push(`      recommendation: ${quoted(d.recommendation)}`);
		if (d.resolution) lines.push(`      resolution: ${quoted(d.resolution.text)}`);
		else if (d.answer) lines.push(`      answer: ${quoted(d.answer)}`);
	}
	lines.push("", `BTW side-track (${state.btw.length}, never in the task tree, never blocks completion):`);
	if (state.btw.length === 0) lines.push("  (none)");
	for (const b of state.btw) {
		lines.push(`  ${b.id} [${b.status}] ${quoted(b.question)}`);
		if (b.answer) lines.push(`      answer: ${quoted(b.answer)}${b.model ? ` (${quoted(b.model)})` : ""}`);
		if (b.promotedFrom) lines.push(`      demoted mainline, superseded by promotion of ${b.promotedFrom}`);
	}
	if (state.audit.length > 0) {
		lines.push("Mainline promotions:");
		for (const event of state.audit) lines.push(`  seq ${event.seq}: ${quoted(event.from)} → ${quoted(event.to)} (promoted from BTW ${event.fromBtw})`);
	}
	lines.push("", `Judge verdicts (newest ${state.verdicts.length}):`);
	if (state.verdicts.length === 0) lines.push("  (none)");
	for (const v of state.verdicts) {
		lines.push(`  ${v.id} ${v.kind}${v.subject ? ` on ${quoted(v.subject)}` : ""}: ${quoted(v.conclusion)}`);
		if (v.reasoning) lines.push(`      reasoning: ${quoted(v.reasoning)}`);
	}
	return lines.join("\n");
}

/**
 * The compact snapshot attached as `details` to tool results and cards
 * (review#7). It keeps the state's shape, so the UI parses it like a state,
 * but only what the UI renders: goal, ledger, open owner decisions, the tree
 * (status / purpose / acceptance / ownerCheck, bounded notes), the newest
 * verdict and the spend. The authoritative state is the journal entry; this
 * is never read back.
 */
export function uiProjection(state: SmartTodoState): Record<string, unknown> {
	const short = (value: string | undefined, max: number) => (value === undefined ? undefined : clip(value, max));
	const verdict = state.verdicts.at(-1);
	return {
		version: 3,
		mainline: state.mainline.text ? { ...state.mainline } : undefined,
		btw: state.btw.map((b) => ({
			id: b.id, question: clip(b.question, 400), status: b.status,
			...(b.answer !== undefined && { answer: clip(b.answer, 1000) }),
			...(b.promotedFrom !== undefined && { promotedFrom: b.promotedFrom }),
			...(b.model !== undefined && { model: b.model }),
			createdSeq: b.createdSeq, updatedSeq: b.updatedSeq,
		})),
		goal: {
			source: state.goal.source, text: clip(state.goal.text, 320),
			...(state.goal.nativeGoalId !== undefined && { nativeGoalId: state.goal.nativeGoalId }),
			...(state.goal.requestExcerpt !== undefined && { requestExcerpt: clip(state.goal.requestExcerpt, 400) }),
		},
		focus: state.focus,
		revision: state.revision,
		spend: state.spend,
		...(state.disabled !== undefined && { disabled: state.disabled }),
		requirements: state.requirements.map((r) => ({
			id: r.id, text: r.text, quote: short(r.quote, 200), status: r.status,
			...(r.evidence !== undefined && { evidence: short(r.evidence, 160) }), ...(r.ownerCheck && { ownerCheck: true }),
		})),
		decisions: state.decisions.filter(decisionOpen).map((d) => ({
			id: d.id, question: d.question, why: d.why, options: d.options, status: d.status,
			...(d.recommendation !== undefined && { recommendation: d.recommendation }), ...(d.nodeId !== undefined && { nodeId: d.nodeId }),
			...(d.answer !== undefined && { answer: d.answer }),
		})),
		verdicts: verdict ? [verdict] : [],
		nodes: state.nodes.map((n) => {
			const open = isOpen(n.status);
			// A harvested candidate's purpose restates its title: keep the provenance only.
			const purpose = n.origin === "report" && n.purpose?.endsWith(n.title) ? n.purpose.slice(0, -n.title.length).replace(/[:\s]+$/, "") : n.purpose;
			return {
				id: n.id, parentId: n.parentId, title: n.title, kind: n.kind, status: n.status, origin: n.origin,
				...(open && purpose && { purpose: short(purpose, 160) }),
				...(open && n.acceptance !== undefined && { acceptance: short(n.acceptance, 160) }),
				...(n.serves && { serves: n.serves }),
				...(n.whyHere !== undefined && { whyHere: short(n.whyHere, 160) }),
				...(n.dependsOn && { dependsOn: n.dependsOn }),
				...(n.unverified && { unverified: true }),
				...(n.dispatch && { dispatch: n.dispatch }),
				...(n.ownerCheck && { ownerCheck: true }),
				...(n.priority && { priority: n.priority }),
				...(n.evidence !== undefined && { evidence: short(n.evidence, 160) }),
				...(n.rationale !== undefined && { rationale: short(n.rationale, 160) }),
				...(n.report && { report: { result: short(n.report.result, 160), ...(n.report.incomplete && { incomplete: true }), ...(n.report.failed && { failed: true }) } }),
				...(n.verdictId !== undefined && { verdictId: n.verdictId }),
				...(n.archived && { archived: { completed: n.archived.completed, dropped: n.archived.dropped } }),
			};
		}),
	};
}

// ---------------------------------------------------------------------------
// parameters (JSON Schema for the smart_todo tool)
// ---------------------------------------------------------------------------

const NODE_PROPERTIES = {
	title: { type: "string", minLength: 1 },
	kind: { type: "string", enum: ["subgoal", "task"] },
	purpose: { type: "string", minLength: 1 },
	acceptance: { type: "string", minLength: 1 },
	whyHere: { type: "string", minLength: 1 },
	dependsOn: { type: "array", items: { type: "string" } },
	serves: { type: "array", items: { type: "string" } },
	parentId: { type: "string", minLength: 1 },
	ownerCheck: { type: "boolean" },
	priority: { type: "string", enum: ["now", "next", "later"] },
} as const;

export const parameters = {
	type: "object",
	properties: {
		op: {
			type: "string",
			enum: ["view", "init", "add", "start", "reopen", "focus", "done", "block", "drop", "note", "report", "decide", "req_add", "req_met", "owner", "answer", "btw_add", "btw_answer", "btw_promote", "verification", "control", "input", "completion", "cycle", "obligation", "onboarding", "authorization", "resolve"],
		},
		goal: { type: "string", minLength: 1 },
		items: {
			type: "array",
			items: {
				type: "object",
				properties: { ref: { type: "string" }, ...NODE_PROPERTIES },
				required: ["title"],
				additionalProperties: false,
			},
		},
		...NODE_PROPERTIES,
		id: { type: "string", minLength: 1 },
		evidence: { type: "string", minLength: 1 },
		rationale: { type: "string", minLength: 1 },
		text: { type: "string", minLength: 1 },
		result: { type: "string", minLength: 1 },
		method: { type: "string", minLength: 1 },
		caveats: { type: "array", items: { type: "string" } },
		discoveries: { type: "array", items: { type: "string" } },
		decisions: {
			type: "array",
			items: {
				type: "object",
				properties: { id: { type: "string" }, accept: { type: "boolean" }, reason: { type: "string" } },
				required: ["id", "accept"],
				additionalProperties: false,
			},
		},
		quote: { type: "string", minLength: 1 },
		source: {
			anyOf: [
				{
					type: "object",
					properties: { kind: { type: "string", enum: ["goal", "owner_message", "document"] }, ref: { type: "string" } },
					required: ["kind"],
					additionalProperties: false,
				},
				{ type: "string", minLength: 1 },
			],
		},
		nodes: { type: "array", items: { type: "string" } },
		decisionId: { type: "string", minLength: 1 },
		question: { type: "string", minLength: 1 },
		why: { type: "string", minLength: 1 },
		options: { type: "array", items: { type: "string" } },
		recommendation: { type: "string", minLength: 1 },
		nodeId: { type: "string", minLength: 1 },
		answer: { type: "string", minLength: 1 },
		model: { type: "string", minLength: 1 },
		action: { type: "string", minLength: 1 },
		status: { type: "string", minLength: 1 },
		mode: { type: "string", minLength: 1 },
		eventId: { type: "string", minLength: 1 },
		kind: { type: "string", minLength: 1 },
		subjectId: { type: "string", minLength: 1 },
		reportId: { type: "string", minLength: 1 },
		reportVersion: { type: "number" },
		judgementId: { type: "string", minLength: 1 },
		dependencies: { type: "object" },
		draft: { type: "object" },
		confirmation: { type: "object" },
		ownerEvent: { type: "object" },
		ownerMessageId: { type: "string", minLength: 1 },
		inputEventId: { type: "string", minLength: 1 },
		expectedThreadSeq: { type: "number" },
		inputWatermark: { type: "number" },
		attemptId: { type: "string", minLength: 1 },
		completionId: { type: "string", minLength: 1 },
		runId: { type: "string", minLength: 1 },
		summaryMessageId: { type: "string", minLength: 1 },
		now: { type: "string", minLength: 1 },
		cycleId: { type: "string", minLength: 1 },
		startedBy: { type: "string", minLength: 1 },
		label: { type: "string", minLength: 1 },
		maxAutoWakes: { type: "number" },
		maxJudgeRetries: { type: "number" },
		noProgressLimit: { type: "number" },
		maxJudgeCalls: { type: "number" },
		maxRejudge: { type: "number" },
		maxAutoActions: { type: "number" },
		verifiedBy: { type: "string", minLength: 1 },
		verifiedAt: { type: "string", minLength: 1 },
		validForGoalVersion: { type: "number" },
		validForEvidenceVersion: { type: "number" },
		requirementVersion: { type: "number" },
		evidenceRefs: { type: "array", items: { type: "object" } },
		counterEvidenceRefs: { type: "array", items: { type: "string" } },
		note: { type: "string", minLength: 1 },
		waiver: { type: "object" },
		issuedAt: { type: "string", minLength: 1 },
		expiresAt: { type: "string", minLength: 1 },
		endpoint: { type: "string", minLength: 1 },
		profile: { type: "string", minLength: 1 },
		availability: { type: "string", minLength: 1 },
		sourceOwnerMessageId: { type: "string", minLength: 1 },
		scope: { type: "array", items: { type: "string" } },
		target: { type: "string", minLength: 1 },
		revokedBy: { type: "string", minLength: 1 },
		allowedActions: { type: "array", items: { type: "string" } },
		forbiddenActions: { type: "array", items: { type: "string" } },
		updatedAt: { type: "string", minLength: 1 },
		deferResolution: { type: "boolean" },
		by: { type: "string", minLength: 1 },
	},
	required: ["op"],
	additionalProperties: false,
} as const;
