// Smart TODO v2 goal onboarding (design 2A, 5.3, 6, 7, A.5/A.7).
//
// Pure module: no I/O, no SDK imports, no Date.now / randomness inside.
// Every op takes `ctx` (seq/eventId/at/origin + authoritative OwnerEvent for
// owner-evidence ops) and returns a deep-cloned draft; a rejected op returns
// `ok:false` with the previous draft untouched and a blocked audit entry.
//
// Lifecycle (2A / 5.3): goal_start -> draft_grounding -> [draft_clarifying]
// -> draft_planning -> [draft_review] -> draft_publishing -> draft_proposed
// -> owner confirm -> atomic init (commitDraft). draft_confirmed is transient
// and is never a persisted executable state. Cancellation is legal from any
// draft phase and never inits or auto-resumes an old goal.

import {
	bumpVersion,
	canTransitionDraft,
	emptyVersions,
	executionAllowed,
	isCancelIntent,
	isGoalStartIntent,
	ONBOARDING_PHASES,
	ownerConfirmationValid,
	type GoalDraftStatus,
	type OwnerEvent,
	type RequirementKind,
	type SmartTodoControl,
	type SmartTodoGoalConfirmation,
	type SmartTodoGoalDraft,
	type SmartTodoGoalProposal,
	type SmartTodoGoalReview,
	type SmartTodoIdentity,
	type SmartTodoVersions,
} from "./protocol";

/** The draft's vision shape (protocol SmartTodoVision has no nonGoals). */
export type OnboardingVision = SmartTodoGoalDraft["vision"];

// ---------------------------------------------------------------------------
// Envelope and audit
// ---------------------------------------------------------------------------

export type OnboardingOp =
	| "goal_start" | "goal_ground" | "goal_ask_owner" | "goal_answer"
	| "goal_plan" | "goal_revise" | "goal_review" | "goal_propose"
	| "goal_delivered" | "goal_delivery_state" | "goal_status" | "goal_cancel"
	| "goal_block" | "goal_confirm";

export interface OnboardingAuditEntry {
	id: string;
	op: OnboardingOp;
	origin: "owner" | "agent";
	eventId: string;
	seq: number;
	at: string;
	ownerMessageId?: string;
	inputEventId?: string;
	detail: string;
	/** Permission/violation rejection: recorded, no state change. */
	blocked?: boolean;
	reason?: string;
}

export interface OpContext {
	/** Authority sequence number of this op's input event. */
	seq: number;
	/** Stable input event id (host-provided; never derived from text/time). */
	eventId: string;
	/** ISO timestamp supplied by the caller (pure: no clock inside). */
	at: string;
	origin: "owner" | "agent";
	/** Authoritative owner event; required for owner-evidence ops. */
	ownerEvent?: OwnerEvent;
}

export interface OnboardingOpResult {
	ok: boolean;
	/** New draft on success; the unchanged previous draft on failure. */
	draft: SmartTodoGoalDraft | null;
	error?: string;
	/** Owner-evidence / confirmation-gate violation: blocked audit, no change. */
	blocked?: boolean;
	audit: OnboardingAuditEntry[];
	/** Bounded Onboarding Brief text for the model/panel. */
	brief?: string;
}

export interface OnboardingOpParams {
	// goal_start
	goalText?: string;
	draftId?: string;
	baseGoalId?: string;
	// goal_ground
	facts?: { claim: string; source: SmartTodoGoalDraft["grounding"]["facts"][number]["source"]; locator: string }[];
	assumptions?: string[];
	unresolved?: string[];
	// goal_ask_owner
	questions?: { question: string; why: string; unresolvedRef?: string; options?: string[] }[];
	// goal_answer
	answers?: { id: string; answer: string; ownerMessageId: string }[];
	// goal_plan
	vision?: Partial<OnboardingVision>;
	phases?: SmartTodoGoalDraft["plan"]["phases"];
	requirements?: SmartTodoGoalDraft["plan"]["requirements"];
	risks?: string[];
	// goal_review
	verdict?: "accept" | "changes_requested" | "failed";
	reasoning?: string;
	reviewId?: string;
	reviewer?: "judge" | "agent";
	controlVersion?: number;
	inputWatermark?: number;
	reviewEvidence?: string;
	draftVersion?: number;
	// goal_propose
	proposalId?: string;
	messageId?: string;
	proposalSeq?: number;
	sessionId?: string;
	branchId?: string;
	skipReview?: boolean;
	// goal_delivered / goal_delivery_state
	deliveryState?: SmartTodoGoalProposal["deliveryState"];
	deliveredSeq?: number;
	deliveredAt?: string;
	// goal_block
	reason?: string;
}

// ---------------------------------------------------------------------------
// Draft facts
// ---------------------------------------------------------------------------

const FACT_SOURCES: readonly SmartTodoGoalDraft["grounding"]["facts"][number]["source"][] =
	["repo", "memory", "web", "document", "environment"];

const REQUIREMENT_KINDS: readonly RequirementKind[] =
	["deliverable", "test_conclusion", "product_property", "method_compliance", "authorization", "subjective"];

const clone = <T>(value: T): T => structuredClone(value);

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

const normalize = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, "");

/** Grounding holds only when at least one fact was verified and every
 *  unresolved item was either withdrawn (resolved) or asked to the owner
 *  (moved into ownerQuestions with a stable id). */
export function isGrounded(draft: SmartTodoGoalDraft): boolean {
	if (draft.grounding.facts.length === 0) return false;
	if (draft.grounding.unresolved.length > 0) return false;
	return draft.grounding.assumptions.every(nonEmpty);
}

export function unansweredQuestions(draft: SmartTodoGoalDraft): string[] {
	return draft.ownerQuestions.filter((q) => !nonEmpty(q.answer)).map((q) => q.id);
}

/** A draft in an onboarding phase blocks execution (A.7 执行谓词). */
export function isDraftActive(draft: SmartTodoGoalDraft | null | undefined): boolean {
	return !!draft && ONBOARDING_PHASES.has(draft.status);
}

/** Draft in progress forbids execution. */
export function onboardingBlocksExecution(draft: SmartTodoGoalDraft | null | undefined): boolean {
	return isDraftActive(draft);
}

/** The scheduler phase a draft maps to: the onboarding phase itself, the
 *  transient `goal_confirmed` marker, `no_goal` after cancellation, or null. */
export type OnboardingPhase = GoalDraftStatus | "goal_confirmed" | "no_goal" | null;

export function nextOnboardingPhase(draft: SmartTodoGoalDraft | null | undefined): OnboardingPhase {
	if (!draft) return null;
	if (draft.status === "draft_confirmed") return "goal_confirmed";
	if (draft.status === "draft_cancelled") return "no_goal";
	return draft.status;
}

function audit(entry: Omit<OnboardingAuditEntry, "id">): OnboardingAuditEntry {
	return { id: `${entry.op}:${entry.eventId}:${entry.seq}`, ...entry };
}

function baseAudit(op: OnboardingOp, ctx: OpContext, detail: string, extra?: Partial<OnboardingAuditEntry>): OnboardingAuditEntry {
	return audit({
		op, origin: ctx.origin, eventId: ctx.eventId, seq: ctx.seq, at: ctx.at, detail, ...extra,
		...(nonEmpty(ctx.ownerEvent?.inputEventId) ? { inputEventId: ctx.ownerEvent?.inputEventId } : {}),
	});
}

/** Owner-evidence ops (goal_start/answer/revise/cancel/confirm, propose skip)
 *  must carry an authoritative owner event: applied, not queued/withdrawn,
 *  with a stable inputEventId and a positive authority seq. An agent-origin
 *  call can never satisfy this. Owner evidence alone is NOT enough for the
 *  propose skipReview path: it additionally requires an explicit
 *  skip-review intent bound to the current draft on EVERY path, UI and
 *  natural language alike (ownerSkipReviewRejection, Review6 BLOCKER 3 /
 *  Seventh BLOCKER 2: an unbound event rejects). */
export function hasOwnerEvidence(ctx: OpContext): boolean {
	const ev = ctx.ownerEvent;
	return ctx.origin === "owner" && !!ev && ev.state === "applied" && nonEmpty(ev.inputEventId) && Number.isFinite(ev.seq) && ev.seq > 0;
}

function failOp(op: OnboardingOp, ctx: OpContext, draft: SmartTodoGoalDraft | null, error: string, blocked = false): OnboardingOpResult {
	return {
		ok: false, draft: draft ? clone(draft) : null, error, blocked,
		audit: [baseAudit(op, ctx, blocked ? `blocked: ${error}` : error, blocked ? { blocked: true, reason: error } : undefined)],
	};
}

function okOp(op: OnboardingOp, ctx: OpContext, draft: SmartTodoGoalDraft, detail: string, extra?: Partial<OnboardingAuditEntry>): OnboardingOpResult {
	return {
		ok: true, draft, audit: [baseAudit(op, ctx, detail, {
			...(nonEmpty(ctx.ownerEvent?.inputEventId) ? { inputEventId: ctx.ownerEvent?.inputEventId } : {}),
			...extra,
		})],
		brief: onboardingBrief(draft),
	};
}

/** draftVersion increments on every content write (ground/plan/revise), so a
 *  proposal is always bound to the exact content revision it rephrased. */
function withVersionBump(draft: SmartTodoGoalDraft, at: string): SmartTodoGoalDraft {
	return { ...draft, draftVersion: draft.draftVersion + 1, updatedAt: at };
}

function transition(draft: SmartTodoGoalDraft, to: GoalDraftStatus, at: string): SmartTodoGoalDraft {
	// Rewriting content in the same phase (e.g. a plan revision while already
	// draft_planning) is not a phase change, so it needs no table entry.
	if (draft.status === to) return { ...clone(draft), updatedAt: at };
	if (!canTransitionDraft(draft.status, to)) {
		throw new Error(`illegal draft transition ${draft.status} -> ${to}`);
	}
	return { ...draft, status: to, updatedAt: at };
}

// ---------------------------------------------------------------------------
// Onboarding Brief / status (bounded; never shows fake task progress)
// ---------------------------------------------------------------------------

const PHASE_LABEL: Record<GoalDraftStatus, string> = {
	draft_grounding: "grounding（先查 repo/memory/web/文档/环境，能自行验证的事实不问 owner）",
	draft_clarifying: "clarifying（等待 owner 回答当前问题；不假设答案）",
	draft_planning: "planning（形成 vision/成功标准/约束/阶段任务/requirements/风险）",
	draft_review: "review（plan review 只审草案，不 init；通过后才可 goal_propose）",
	draft_publishing: "publishing（rephrase 交付中；未确认交付不得接受确认）",
	draft_proposed: "proposed（等待 owner 明确确认当前 proposalId/draftVersion）",
	draft_confirmed: "confirmed（原子 init 已提交）",
	draft_blocked: "blocked（等待 owner 回答/重试；不自动假设）",
	draft_cancelled: "cancelled（草案已取消；旧 goal 保持暂停，需 owner 明确 resume）",
};

export function onboardingBrief(draft: SmartTodoGoalDraft | null | undefined): string {
	if (!draft) {
		return "[Onboarding] 无目标草案。owner 明确要求时用 goal_start 创建草案（只建草案，不 init、不建树、不执行）；goal_status 查看状态。";
	}
	const lines = [
		`[Onboarding] 草案 ${draft.draftId} v${draft.draftVersion} · ${PHASE_LABEL[draft.status]}`,
		`目标原文：${draft.goalText}`,
	];
	if (draft.grounding.facts.length > 0) lines.push(`facts ${draft.grounding.facts.length}，assumptions ${draft.grounding.assumptions.length}，unresolved ${draft.grounding.unresolved.length}`);
	const unanswered = unansweredQuestions(draft);
	if (unanswered.length > 0) lines.push(`待 owner 回答：${unanswered.join(", ")}`);
	if (draft.plan.phases.length > 0) lines.push(`plan：${draft.plan.phases.length} 阶段 / ${draft.plan.requirements.length} requirements / review ${draft.review ? draft.review.status : "未做"}`);
	if (draft.proposal) {
		lines.push(`proposal ${draft.proposal.proposalId}（v${draft.proposal.draftVersion}）delivery=${draft.proposal.deliveryState}${draft.proposal.deliveredSeq !== undefined ? ` @seq ${draft.proposal.deliveredSeq}` : ""}`);
	}
	if (draft.confirmation) lines.push(`confirmation ${draft.confirmation.confirmationId} 已记录`);
	lines.push("执行门：只有已确认并原子 init 的 goal 且无 active draft 时 executionAllowed 才为真。owner 可在任意草案阶段要求修改（goal_revise）或取消（goal_cancel）。");
	return lines.join("\n");
}

export interface GoalStatusView {
	draftId: string;
	draftVersion: number;
	status: GoalDraftStatus;
	phase: ReturnType<typeof nextOnboardingPhase>;
	grounded: boolean;
	unansweredQuestions: string[];
	planReady: boolean;
	review?: { status: SmartTodoGoalReview["status"]; draftVersion: number };
	proposal?: { proposalId: string; draftVersion: number; deliveryState: SmartTodoGoalProposal["deliveryState"]; deliveredSeq?: number };
	confirmation?: { confirmationId: string; proposalId: string; draftVersion: number };
	executionBlocked: boolean;
}

export function goalStatus(draft: SmartTodoGoalDraft | null | undefined): GoalStatusView | null {
	if (!draft) return null;
	return {
		draftId: draft.draftId,
		draftVersion: draft.draftVersion,
		status: draft.status,
		phase: nextOnboardingPhase(draft),
		grounded: isGrounded(draft),
		unansweredQuestions: unansweredQuestions(draft),
		planReady: draft.plan.phases.length > 0 && draft.plan.requirements.length > 0,
		review: draft.review ? { status: draft.review.status, draftVersion: draft.review.draftVersion } : undefined,
		proposal: draft.proposal ? {
			proposalId: draft.proposal.proposalId,
			draftVersion: draft.proposal.draftVersion,
			deliveryState: draft.proposal.deliveryState,
			...(draft.proposal.deliveredSeq !== undefined ? { deliveredSeq: draft.proposal.deliveredSeq } : {}),
		} : undefined,
		confirmation: draft.confirmation ? {
			confirmationId: draft.confirmation.confirmationId,
			proposalId: draft.confirmation.proposalId,
			draftVersion: draft.confirmation.draftVersion,
		} : undefined,
		executionBlocked: isDraftActive(draft),
	};
}

// ---------------------------------------------------------------------------
// goal_start (dormant bootstrap: owner intent required)
// ---------------------------------------------------------------------------

/** UI events authorize only their own operation and, for draft-bound
 *  transitions, only the exact draft/proposal/version they were
 *  recorded for. A stale UI event for another draft is authority for
 *  nothing. Free-text owner events keep their intent checks. */
function uiEventMatches(ctx: OpContext, op: string, prev?: SmartTodoGoalDraft | null): boolean {
	const ev = ctx.ownerEvent;
	if (!ev || ev.kind !== "ui") return true;
	// BTW promotion is a draft-creating operation: its promote UI event
	// is the authenticated authority for the goal_start it triggers.
	if (ev.uiOp !== op && !(op === "goal_start" && ev.uiOp === "promote")) return false;
	if (prev) {
		if (ev.draftId !== undefined && ev.draftId !== prev.draftId) return false;
		if (ev.draftVersion !== undefined && ev.draftVersion !== prev.draftVersion) return false;
		if (op === "goal_confirm" && ev.proposalId !== undefined && ev.proposalId !== prev.proposal?.proposalId) return false;
	}
	return true;
}
export function goalStart(prev: SmartTodoGoalDraft | null, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (!hasOwnerEvidence(ctx)) {
		return failOp("goal_start", ctx, prev, "goal_start 需要 owner 的明确启动意图（真实 owner 输入事件）", true);
	}
	if (ctx.ownerEvent?.kind === "ui" && !uiEventMatches(ctx, "goal_start")) {
		return failOp("goal_start", ctx, prev, "goal_start 拒绝：引用的 UI 事件不是 goal_start 操作", true);
	}
	// Operation-specific intent (BLOCKER 15): the cited event must
	// actually request a goal start; an unrelated applied message is not
	// authority. Authenticated slash/UI events (kind "ui") are the owner
	// typing the command itself, so they need no free-text intent match.
	if (ctx.ownerEvent?.text && ctx.ownerEvent.kind !== "ui" && !isGoalStartIntent(ctx.ownerEvent.text)) {
		return failOp("goal_start", ctx, prev, "goal_start 拒绝：引用的 owner 事件不是启动意图（无关消息不能授权开新草案）", true);
	}
	if (isDraftActive(prev)) {
		return failOp("goal_start", ctx, prev, `已有进行中的草案 ${prev?.draftId}；先 goal_cancel 或完成确认后再开新草案`, true);
	}
	if (!nonEmpty(params.goalText)) return failOp("goal_start", ctx, prev, "goalText 必须保留 owner 原文", true);
	const draftId = nonEmpty(params.draftId) ? params.draftId!.trim() : `gd-${ctx.seq}`;
	const now = ctx.at;
	const draft: SmartTodoGoalDraft = {
		draftId,
		draftVersion: 1,
		goalText: params.goalText!,
		...(params.baseGoalId ? { baseGoalId: params.baseGoalId } : {}),
		status: "draft_grounding",
		grounding: { facts: [], assumptions: [], unresolved: [] },
		vision: { original: params.goalText!, successCriteria: [], constraints: [], nonGoals: [] },
		plan: { phases: [], requirements: [], risks: [] },
		ownerQuestions: [],
		createdAt: now,
		updatedAt: now,
	};
	return okOp("goal_start", ctx, draft, `draft ${draftId} v1 created (grounding); no init, no t0, no execution; owner evidence ${ctx.ownerEvent?.inputEventId ?? ""}`);
}

// ---------------------------------------------------------------------------
// goal_ground
// ---------------------------------------------------------------------------

export function goalGround(prev: SmartTodoGoalDraft, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (!isDraftActive(prev) || prev.status !== "draft_grounding") {
		return failOp("goal_ground", ctx, prev, `goal_ground 只能在 draft_grounding 阶段（当前 ${prev.status}）`);
	}
	const badFact = (params.facts ?? []).find((f) => !nonEmpty(f.claim) || !nonEmpty(f.locator) || !FACT_SOURCES.includes(f.source));
	if (badFact) return failOp("goal_ground", ctx, prev, "每个 fact 需要 claim、locator 和合法 source（repo/memory/web/document/environment）");
	if ((params.assumptions ?? []).some((a) => !nonEmpty(a))) return failOp("goal_ground", ctx, prev, "assumption 不能为空");
	if ((params.unresolved ?? []).some((u) => !nonEmpty(u))) return failOp("goal_ground", ctx, prev, "unresolved 不能为空");
	const facts = (params.facts ?? []).map((f) => ({ claim: f.claim, source: f.source, locator: f.locator, checkedAt: ctx.at }));
	const assumptions = params.assumptions ?? [];
	const unresolved = params.unresolved ?? [];
	let next = withVersionBump(prev, ctx.at);
	next = {
		...next,
		grounding: {
			facts: [...next.grounding.facts, ...facts],
			assumptions: [...next.grounding.assumptions, ...assumptions],
			unresolved: [...next.grounding.unresolved, ...unresolved],
		},
	};
	return okOp("goal_ground", ctx, next, `grounding +${facts.length} facts / +${assumptions.length} assumptions / +${unresolved.length} unresolved (v${next.draftVersion})`);
}

// ---------------------------------------------------------------------------
// goal_ask_owner (at most one consolidated round per draft)
// ---------------------------------------------------------------------------

export function goalAskOwner(prev: SmartTodoGoalDraft, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (prev.ownerQuestions.length > 0) {
		return failOp("goal_ask_owner", ctx, prev, "每份草案最多一轮汇总询问；等待 goal_answer，不要重复刷 owner");
	}
	if (!isDraftActive(prev) || (prev.status !== "draft_grounding" && prev.status !== "draft_blocked")) {
		return failOp("goal_ask_owner", ctx, prev, `goal_ask_owner 只能在 draft_grounding/draft_blocked 阶段（当前 ${prev.status}）`);
	}
	const questions = params.questions ?? [];
	if (questions.length === 0) return failOp("goal_ask_owner", ctx, prev, "至少需要一个真实阻塞问题", true);
	const badQuestion = questions.find((q) => !nonEmpty(q.question));
	if (badQuestion) return failOp("goal_ask_owner", ctx, prev, "问题不能为空", true);
	const badRef = questions.find((q) => nonEmpty(q.unresolvedRef) && !prev.grounding.unresolved.includes(q.unresolvedRef!));
	if (badRef) return failOp("goal_ask_owner", ctx, prev, `unresolvedRef 不存在：${badRef.unresolvedRef}`);
	let unresolved = [...prev.grounding.unresolved];
	const asked: SmartTodoGoalDraft["ownerQuestions"] = [];
	questions.forEach((q, i) => {
		let id: string;
		if (nonEmpty(q.unresolvedRef)) {
			unresolved = unresolved.filter((u) => u !== q.unresolvedRef);
			id = q.unresolvedRef!;
		} else {
			id = `q${prev.ownerQuestions.length + i + 1}`;
		}
		const text = Array.isArray(q.options) && q.options.length > 0 && q.options.every(nonEmpty)
			? `${q.question}（选项：${q.options.join("｜")}）`
			: q.question;
		asked.push({ id, question: text, why: nonEmpty(q.why) ? q.why : "阻塞范围/成功标准/约束/授权", askedAt: ctx.at });
	});
	const next = transition({ ...withVersionBump(prev, ctx.at), grounding: { ...prev.grounding, unresolved }, ownerQuestions: asked }, "draft_clarifying", ctx.at);
	return okOp("goal_ask_owner", ctx, next, `asked ${asked.length} question(s) (${asked.map((q) => q.id).join(",")}); one consolidated round`);
}

// ---------------------------------------------------------------------------
// goal_answer (real owner message only; partial answers keep clarifying)
// ---------------------------------------------------------------------------

export function goalAnswer(prev: SmartTodoGoalDraft, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (!hasOwnerEvidence(ctx)) {
		return failOp("goal_answer", ctx, prev, "goal_answer 必须引用真实 owner 消息/UI 回答；agent 不能编造", true);
	}
	if (prev.status !== "draft_clarifying" && prev.status !== "draft_blocked") {
		return failOp("goal_answer", ctx, prev, `goal_answer 只在 clarifying/blocked 阶段（当前 ${prev.status}）`);
	}
	const answers = params.answers ?? [];
	if (answers.length === 0) return failOp("goal_answer", ctx, prev, "answers 不能为空", true);
	const next: SmartTodoGoalDraft = clone(prev);
	for (const a of answers) {
		const q = next.ownerQuestions.find((item) => item.id === a.id);
		if (!q) return failOp("goal_answer", ctx, prev, `未知问题 id：${a.id}`, true);
		if (nonEmpty(q.answer)) return failOp("goal_answer", ctx, prev, `问题 ${a.id} 已有回答`, true);
		if (!nonEmpty(a.answer) || !nonEmpty(a.ownerMessageId)) return failOp("goal_answer", ctx, prev, `问题 ${a.id} 的回答与 ownerMessageId 必填`, true);
		// The recorded owner event is the only authority: the clarification
		// text must be a substring of that event's text (not caller-invented
		// and not padded around a real fragment), and the inner
		// ownerMessageId must be a real id, not empty. Inner ids are
		// additionally resolved against recorded events by the index layer.
		const ownerText = ctx.ownerEvent?.text ?? "";
		if (ownerText.trim() !== "" && !ownerText.includes(a.answer)) {
			return failOp("goal_answer", ctx, prev, `问题 ${a.id} 的回答不在记录的 owner 事件中（ownerMessageId=${a.ownerMessageId}）`, true);
		}
		q.answer = a.answer;
	}
	const allAnswered = next.ownerQuestions.every((q) => nonEmpty(q.answer));
	const withAnswer = { ...next, updatedAt: ctx.at };
	const result = allAnswered && canTransitionDraft(withAnswer.status, "draft_planning")
		? transition(withAnswer, "draft_planning", ctx.at)
		: withAnswer;
	return okOp("goal_answer", ctx, result, allAnswered
		? `全部问题已回答（owner 消息 ${answers.map((a) => a.ownerMessageId).join(",")}），进入 planning`
		: `部分回答（${answers.length}/${next.ownerQuestions.length}，owner 消息 ${answers.map((a) => a.ownerMessageId).join(",")}），保持等待；不假设未答项`);
}

// ---------------------------------------------------------------------------
// goal_plan (coverage: vision successCriteria + constraints)
// ---------------------------------------------------------------------------

export function goalPlan(prev: SmartTodoGoalDraft, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (prev.status !== "draft_planning" && !canTransitionDraft(prev.status, "draft_planning")) {
		return failOp("goal_plan", ctx, prev, `当前阶段 ${prev.status} 不能写 plan`);
	}
	if (!isGrounded(prev)) return failOp("goal_plan", ctx, prev, "grounding 未完成：需要至少一条 fact 且 unresolved 全部解决或已询问 owner");
	const unanswered = unansweredQuestions(prev);
	if (unanswered.length > 0) return failOp("goal_plan", ctx, prev, `存在未回答的 owner 问题（${unanswered.join(",")}）；不能假设答案`);
	const vision: OnboardingVision = {
		original: nonEmpty(params.vision?.original) ? params.vision!.original! : prev.goalText,
		successCriteria: params.vision?.successCriteria ?? [],
		constraints: params.vision?.constraints ?? [],
		nonGoals: params.vision?.nonGoals ?? [],
	};
	if (vision.successCriteria.length === 0 || vision.successCriteria.some((s) => !nonEmpty(s))) {
		return failOp("goal_plan", ctx, prev, "vision 必须携带非空 successCriteria");
	}
	const phases = params.phases ?? [];
	if (phases.length === 0 || phases.some((p) => !nonEmpty(p.title) || !nonEmpty(p.purpose) || !nonEmpty(p.acceptance))) {
		return failOp("goal_plan", ctx, prev, "phases 需要至少一项且每项含 title/purpose/acceptance");
	}
	const requirements = params.requirements ?? [];
	if (requirements.length === 0 || requirements.some((r) => !nonEmpty(r.text))) {
		return failOp("goal_plan", ctx, prev, "requirements 需要至少一项非空文本");
	}
	const seen = new Set<string>();
	for (const r of requirements) {
		const key = normalize(r.text);
		if (seen.has(key)) return failOp("goal_plan", ctx, prev, `requirements 重复：${r.text}`);
		seen.add(key);
	}
	const uncovered: string[] = [];
	for (const criterion of [...vision.successCriteria, ...vision.constraints]) {
		const key = normalize(criterion);
		if (!requirements.some((r) => normalize(r.text).includes(key))) uncovered.push(criterion);
	}
	if (uncovered.length > 0) {
		return failOp("goal_plan", ctx, prev, `requirements 必须覆盖全部成功标准与约束；未覆盖：${uncovered.join("；")}`);
	}
	const risks = (params.risks ?? []).filter(nonEmpty);
	const next = transition(withVersionBump(prev, ctx.at), "draft_planning", ctx.at);
	const planned: SmartTodoGoalDraft = {
		...next,
		vision,
		plan: {
			phases: phases.map((p) => ({ ...p, ...(Array.isArray(p.tasks) ? { tasks: p.tasks } : {}) })),
			requirements: requirements.map((r) => ({ text: r.text, ...(nonEmpty(r.quote) ? { quote: r.quote } : {}), ...(nonEmpty(r.kind) ? { kind: r.kind } : {}) })),
			risks,
		},
	};
	// A plan change invalidates a stale review for this draftVersion.
	const cleared = planned.review && planned.review.draftVersion !== planned.draftVersion ? { ...planned, review: undefined } : planned;
	return okOp("goal_plan", ctx, cleared, `plan v${cleared.draftVersion}: ${phases.length} phases / ${requirements.length} requirements (covers criteria+constraints)`);
}

// ---------------------------------------------------------------------------
// goal_review (record judge verdict on the draft; propose needs it)
// ---------------------------------------------------------------------------

export function goalReview(prev: SmartTodoGoalDraft, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (prev.proposal) return failOp("goal_review", ctx, prev, "草案已 proposal：旧 review 拒绝，不能修改已发布的草案", true);
	const verdict = params.verdict;
	if (verdict !== "accept" && verdict !== "changes_requested" && verdict !== "failed") {
		return failOp("goal_review", ctx, prev, "verdict 必须是 accept/changes_requested/failed");
	}
	if (prev.status !== "draft_planning" && prev.status !== "draft_review") {
		return failOp("goal_review", ctx, prev, `goal_review 只能在 draft_planning/draft_review 阶段（当前 ${prev.status}）`);
	}
	// Review is bound to the original draft/version: a result for another
	// draftVersion (or carried review evidence for another draft) is stale.
	if (params.draftId !== undefined && params.draftId !== prev.draftId) return failOp("goal_review", ctx, prev, "review draftId 与当前草案不一致", true);
	if (params.draftVersion !== undefined && params.draftVersion !== prev.draftVersion) return failOp("goal_review", ctx, prev, "review draftVersion 已过期：只接受当前草案版本", true);
	const review: SmartTodoGoalDraft["review"] = {
		reviewId: nonEmpty(params.reviewId) ? params.reviewId! : `rev-${prev.draftId}-v${prev.draftVersion}`,
		status: verdict === "accept" ? "passed" : verdict === "changes_requested" ? "changes_requested" : "failed",
		draftId: prev.draftId,
		draftVersion: prev.draftVersion,
		reviewedAt: ctx.at,
		...(nonEmpty(params.reasoning) ? { note: params.reasoning } : {}),
		...(params.reviewer ? { reviewedBy: params.reviewer } : { reviewedBy: "agent" as const }),
		...(typeof params.controlVersion === "number" ? { controlVersion: params.controlVersion } : {}),
		...(typeof params.inputWatermark === "number" ? { inputWatermark: params.inputWatermark } : {}),
		...(nonEmpty(params.reviewEvidence) ? { reviewEvidence: params.reviewEvidence } : {}),
	};
	const withReview: SmartTodoGoalDraft = { ...clone(prev), review, updatedAt: ctx.at };
	if (verdict === "accept") {
		const next = prev.status === "draft_planning" ? transition(withReview, "draft_review", ctx.at) : withReview;
		return okOp("goal_review", ctx, next, `review passed for ${review.draftId} v${review.draftVersion}; goal_propose now allowed`);
	}
	if (verdict === "changes_requested") {
		const next = transition(withReview, "draft_planning", ctx.at);
		return okOp("goal_review", ctx, next, `review changes_requested -> back to planning (v${next.draftVersion} stays; revise bumps version)`);
	}
	const next = transition(withReview, "draft_blocked", ctx.at);
	return okOp("goal_review", ctx, next, "review failed -> draft_blocked（有界重试由调用方控制；不 init）");
}

// ---------------------------------------------------------------------------
// goal_propose (rephrase once) + delivery state transitions
// ---------------------------------------------------------------------------

function composeProposalText(draft: SmartTodoGoalDraft): string {
	const lines = [`我的理解：${draft.vision.original}`];
	if (draft.vision.successCriteria.length > 0) {
		lines.push(`成功标准：${draft.vision.successCriteria.map((s, i) => `${i + 1}) ${s}`).join(" ")}`);
	}
	if (draft.vision.constraints.length > 0) lines.push(`约束：${draft.vision.constraints.join("；")}`);
	if (draft.vision.nonGoals.length > 0) lines.push(`非目标：${draft.vision.nonGoals.join("；")}`);
	if (draft.plan.phases.length > 0) {
		lines.push(`计划：${draft.plan.phases.map((p, i) => `阶段${i + 1} ${p.title}（${p.purpose}）`).join("；")}`);
	}
	if (draft.grounding.assumptions.length > 0) lines.push(`关键假设：${draft.grounding.assumptions.join("；")}`);
	if (draft.plan.risks.length > 0) lines.push(`风险：${draft.plan.risks.join("；")}`);
	lines.push("需要你确认/修改：回复确认（指向当前计划）即按此计划初始化；要修改请直接说明。");
	return lines.join("\n");
}

export function reviewCurrentAndPassed(draft: SmartTodoGoalDraft): boolean {
	return !!draft.review && draft.review.status === "passed" && draft.review.draftId === draft.draftId && draft.review.draftVersion === draft.draftVersion;
}

// ---------------------------------------------------------------------------
// Skip-review authority (Review6 BLOCKER 3)
// ---------------------------------------------------------------------------

/** The authenticated UI operation that means "the owner skips the plan
 *  review". A UI event is authority only for its own operation: goal_start,
 *  goal_confirm, goal_cancel, goal_revise, promote and off never authorize
 *  skipping the review, whatever their recorded text says. The host must
 *  record skip-review UI events with this uiOp plus the draftId/draftVersion
 *  they were captured for. Natural-language owner events need the same
 *  draftId/draftVersion binding to authorize a skip (Seventh BLOCKER 2: an
 *  unbound natural-language skip event rejects). */
export const SKIP_REVIEW_UI_OP = "goal_skip_review";

// Explicit "skip the plan review" markers. Mirrors isGoalStartIntent: an
// applied owner event is skip-review authority only if its text actually
// requests skipping the review; the original goal-start message, answers,
// confirmations and unrelated applied events never do (Review6 BLOCKER 3:
// the agent must not reuse the start message to skip review).
// Eighth review BLOCKER 2: a request to START the work/review ("直接开始",
// "直接发送", "马上执行") is NOT a request to waive the review — "直接开始
// 审查" literally asks to begin the review. Only explicit waive/skip
// wording counts: 跳过/略过/绕过/不用/无需/免 + review word, the English
// skip/without/no/waive-review forms, 免审, or 开始/进入实施/开发 (moving
// straight into implementation/development).
const SKIP_REVIEW_MARKER_RE = /(跳过|略过|绕过).{0,10}(审查|审核|评审|review)|(不用|不需要|无需|不必|免).{0,6}(审查|审核|评审|review)|免审|(开始|进入)(实施|开发)|skip.{0,14}review|waive.{0,14}review|without.{0,18}review|\bno\b.{0,10}review/i;
// A skip word negated in the preceding window ("不要跳过审查") is a refusal.
const SKIP_REVIEW_NEGATION_RE = /(?:不要|别|先不|暂缓|不|没|未|never|do\s*not|don['’]?t|not)\s*[^，。,;；]{0,4}$/i;

export function isSkipReviewIntent(text: string | undefined): boolean {
	const trimmed = (text ?? "").trim();
	if (!trimmed) return false;
	// A question asks whether to skip; it is not a skip instruction.
	if (/[?？]\s*$/.test(trimmed) || /吗\s*$/.test(trimmed)) return false;
	if (/^(是否|是不是|要不要|能不能|可不可以|需要|应该|shall|should)/i.test(trimmed)) return false;
	const match = SKIP_REVIEW_MARKER_RE.exec(trimmed);
	if (!match) return false;
	if (SKIP_REVIEW_NEGATION_RE.test(trimmed.slice(0, match.index))) return false;
	// Trailing negation after the marker ("跳过审查不用了") also negates.
	if (/(?:不了|不要|不|no|not|never)/i.test(trimmed.slice(match.index + match[0].length, match.index + match[0].length + 6))) return false;
	return true;
}

/** Review6 BLOCKER 3 + Seventh BLOCKER 2: the skip-review authority must be
 *  an explicit owner instruction bound to the CURRENT draft — on EVERY path,
 *  UI events and natural-language events alike. The cited owner event must
 *  carry BOTH draftId and draftVersion matching the current draft; an absent
 *  or partial binding pins nothing and rejects, so a natural-language
 *  "跳过审查" recorded for draft A can never skip the review of a later
 *  draft B. Any other applied owner event (the original goal-start message,
 *  an answer, a confirm/cancel/start UI event) is authority for nothing
 *  here. The host (index.ts) records every owner event with the
 *  draftId/draftVersion it was captured for; strict "recorded strictly after
 *  draft creation" ordering stays a host concern the pure draft shape
 *  cannot express. */
export function ownerSkipReviewRejection(prev: SmartTodoGoalDraft, ctx: OpContext): string | null {
	const ev = ctx.ownerEvent;
	if (!hasOwnerEvidence(ctx) || !ev) return "显式跳过 review 需要 owner 的明确跳过指令（applied owner 事件）";
	if (ev.kind === "ui") {
		// A UI event is authority only for its own operation: only the
		// authenticated skip-review op counts, bound to this exact
		// draftId/draftVersion. goal_start & co never skip review.
		if (ev.uiOp !== SKIP_REVIEW_UI_OP) return `跳过 review 的 UI 事件必须是 ${SKIP_REVIEW_UI_OP} 操作，而不是 ${ev.uiOp ?? "未声明操作"}`;
		if (ev.draftId !== prev.draftId || ev.draftVersion !== prev.draftVersion) return `跳过 review 的 UI 事件必须绑定当前草案（${prev.draftId} v${prev.draftVersion}）`;
		return null;
	}
	if (!isSkipReviewIntent(ev.text)) return "跳过 review 需要 owner 文本中的明确跳过意图；启动消息/回答/无关消息不能授权跳过审查";
	// A recorded binding pins the event to one draft revision: a binding
	// that names another draft or an older version is stale authority.
	if (ev.draftId !== undefined && ev.draftId !== prev.draftId) return `owner 跳过事件绑定的是其他草案（${ev.draftId} ≠ ${prev.draftId}）`;
	if (ev.draftVersion !== undefined && ev.draftVersion !== prev.draftVersion) return `owner 跳过事件绑定的是旧版本（v${ev.draftVersion} ≠ v${prev.draftVersion}）`;
	// Seventh BLOCKER 2: absence is a rejection, never a wildcard. Every
	// path — natural language included — requires the full binding, so a
	// skip instruction recorded for one draft/version authorizes nothing
	// else. The host attaches the binding when the owner event is recorded.
	if (ev.draftId === undefined || ev.draftVersion === undefined) return `owner 跳过事件必须绑定当前草案（${prev.draftId} v${prev.draftVersion}）；未绑定完整草案的事件不授权跳过审查`;
	return null;
}

export function goalPropose(prev: SmartTodoGoalDraft, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (prev.status === "draft_proposed") {
		return failOp("goal_propose", ctx, prev, `已发送 proposal ${prev.proposal?.proposalId}；rephrase 只发一次，修改请 goal_revise`, true);
	}
	if (prev.status === "draft_publishing" && prev.proposal) {
		if (params.proposalId === prev.proposal.proposalId) {
			// Idempotent resend of the same publish attempt (restart recovery).
			return okOp("goal_propose", ctx, clone(prev), `proposal ${prev.proposal.proposalId} already persisted as pending (idempotent resend)`);
		}
		return failOp("goal_propose", ctx, prev, "publishing 中已有未决 proposal；按原 proposalId 重发或 goal_revise", true);
	}
	if (prev.status !== "draft_planning" && prev.status !== "draft_review") {
		return failOp("goal_propose", ctx, prev, `goal_propose 只能在 draft_planning/draft_review 阶段（当前 ${prev.status}）`);
	}
	const skip = params.skipReview === true;
	if (!skip && !reviewCurrentAndPassed(prev)) {
		return failOp("goal_propose", ctx, prev, "propose 前 review 必须通过当前 draftVersion；除非 owner 明确跳过（skipReview + 绑定当前草案的跳过指令）", true);
	}
	if (skip) {
		// Review6 BLOCKER 3: any applied owner event is NOT enough — the
		// cited event must carry an explicit skip-review intent bound to
		// the current draft (a UI event only via the skip-review op).
		const skipRejection = ownerSkipReviewRejection(prev, ctx);
		if (skipRejection) return failOp("goal_propose", ctx, prev, skipRejection, true);
	}
	if (!nonEmpty(params.proposalId) || !nonEmpty(params.messageId) || !nonEmpty(params.sessionId) || !nonEmpty(params.branchId)) {
		return failOp("goal_propose", ctx, prev, "proposalId/messageId/sessionId/branchId 必填（发送前持久化发送意图）");
	}
	if (!Number.isFinite(params.proposalSeq) || params.proposalSeq! <= 0) {
		return failOp("goal_propose", ctx, prev, "proposalSeq 必须是正的发送意图序号");
	}
	const toPublishing = transition(prev, "draft_publishing", ctx.at);
	const proposal: SmartTodoGoalProposal = {
		proposalId: params.proposalId!,
		messageId: params.messageId!,
		sessionId: params.sessionId!,
		branchId: params.branchId!,
		draftId: prev.draftId,
		draftVersion: prev.draftVersion,
		proposalSeq: params.proposalSeq!,
		deliveryState: "pending",
		text: composeProposalText(prev),
	};
	const next: SmartTodoGoalDraft = { ...toPublishing, proposal, updatedAt: ctx.at };
	return okOp("goal_propose", ctx, next, `proposal ${proposal.proposalId} persisted pending (seq ${proposal.proposalSeq}, v${proposal.draftVersion}); delivered 才能确认`);
}

/** Delivery state machine (5.3 / A.6): pending -> delivered|failed|
 *  indeterminate; failed/indeterminate -> pending retry (same proposalId);
 *  delivered is terminal and idempotent for the same seq. Never auto-confirms. */
export function setProposalDelivery(
	prev: SmartTodoGoalDraft,
	deliveryState: SmartTodoProposalDeliveryInput,
	opts: { deliveredSeq?: number; deliveredAt?: string; at: string },
): OnboardingOpResult {
	const op: OnboardingOp = "goal_delivery_state";
	const proposal = prev.proposal;
	const ctx: OpContext = {
		seq: opts.deliveredSeq ?? proposal?.proposalSeq ?? 0,
		eventId: `delivery-${proposal?.proposalId ?? "none"}-${deliveryState}`,
		at: opts.at,
		origin: "agent",
	};
	if (!proposal) return failOp(op, ctx, prev, "没有可更新的 proposal");
	const from = proposal.deliveryState;
	const legal: Record<SmartTodoProposalDeliveryInput, readonly SmartTodoProposalDeliveryInput[]> = {
		pending: ["delivered", "failed", "indeterminate"],
		delivered: [],
		failed: ["pending"],
		indeterminate: ["delivered", "pending"],
	};
	if (!legal[from].includes(deliveryState)) {
		return failOp(op, ctx, prev, `非法交付状态迁移 ${from} -> ${deliveryState}`);
	}
	const nextProposal: SmartTodoGoalProposal = { ...clone(proposal), deliveryState };
	if (deliveryState === "delivered") {
		if (!Number.isFinite(opts.deliveredSeq) || opts.deliveredSeq! < proposal.proposalSeq) {
			return failOp(op, ctx, prev, "delivered 需要权威时间线上的 deliveredSeq >= proposalSeq");
		}
		nextProposal.deliveredSeq = opts.deliveredSeq!;
		nextProposal.deliveredAt = nonEmpty(opts.deliveredAt) ? opts.deliveredAt : opts.at;
	}
	let next: SmartTodoGoalDraft = { ...clone(prev), proposal: nextProposal, updatedAt: opts.at };
	if (deliveryState === "delivered" && canTransitionDraft(next.status, "draft_proposed")) {
		next = transition(next, "draft_proposed", opts.at);
	}
	return {
		ok: true, draft: next,
		audit: [audit({ op, origin: "agent", eventId: ctx.eventId, seq: ctx.seq, at: opts.at, detail: `proposal ${proposal.proposalId}: ${from} -> ${deliveryState}` })],
		brief: onboardingBrief(next),
	};
}

type SmartTodoProposalDeliveryInput = SmartTodoGoalProposal["deliveryState"];

/** Host confirms the message actually landed on the authority timeline. */
export function goalDelivered(prev: SmartTodoGoalDraft, opts: { deliveredSeq: number; deliveredAt?: string; at: string }): OnboardingOpResult {
	return setProposalDelivery(prev, "delivered", opts);
}

// ---------------------------------------------------------------------------
// goal_block / goal_cancel / goal_revise
// ---------------------------------------------------------------------------

export function goalBlock(prev: SmartTodoGoalDraft, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (!canTransitionDraft(prev.status, "draft_blocked")) {
		return failOp("goal_block", ctx, prev, `当前阶段 ${prev.status} 不能进入 draft_blocked`);
	}
	const next = transition(clone(prev), "draft_blocked", ctx.at);
	return okOp("goal_block", ctx, next, `draft_blocked：${nonEmpty(params.reason) ? params.reason : "owner 未回答/重试耗尽"}；不假设答案，不 init`);
}

export function goalCancel(prev: SmartTodoGoalDraft, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (!hasOwnerEvidence(ctx)) {
		return failOp("goal_cancel", ctx, prev, "goal_cancel 需要 owner 指令（真实 owner 输入事件）", true);
	}
	if (ctx.ownerEvent?.kind === "ui" && !uiEventMatches(ctx, "goal_cancel", prev)) {
		return failOp("goal_cancel", ctx, prev, "goal_cancel 拒绝：引用的 UI 事件不是针对当前草案的取消操作", true);
	}
	if (ctx.ownerEvent?.text && ctx.ownerEvent.kind !== "ui" && !isCancelIntent(ctx.ownerEvent.text)) {
		return failOp("goal_cancel", ctx, prev, "goal_cancel 拒绝：引用的 owner 事件不是取消意图", true);
	}
	if (prev.status === "draft_cancelled") return okOp("goal_cancel", ctx, clone(prev), "already cancelled (idempotent)");
	if (prev.status === "draft_confirmed") return failOp("goal_cancel", ctx, prev, "草案已确认并 init；取消需走 goal 变更流程", true);
	// Eighth review BLOCKER 3: a natural-language cancel is authority only
	// for the draft it was recorded against. The host records every owner
	// event with the CURRENT draftId/draftVersion at record time, so the
	// cited event must carry the FULL binding of the draft being cancelled;
	// an absent, partial, other-draft or stale-version binding rejects. A
	// cancel message for draft A can therefore never be re-cited to cancel
	// a later draft B. UI events keep their own op/draft binding check.
	if (ctx.ownerEvent && ctx.ownerEvent.kind !== "ui") {
		const ev = ctx.ownerEvent;
		if (ev.draftId === undefined || ev.draftVersion === undefined) {
			return failOp("goal_cancel", ctx, prev, `goal_cancel 拒绝：owner 取消事件必须绑定当前草案（${prev.draftId} v${prev.draftVersion}）；未绑定完整草案的事件不授权取消`, true);
		}
		if (ev.draftId !== prev.draftId) return failOp("goal_cancel", ctx, prev, `goal_cancel 拒绝：owner 取消事件绑定的是其他草案（${ev.draftId} ≠ ${prev.draftId}）`, true);
		if (ev.draftVersion !== prev.draftVersion) return failOp("goal_cancel", ctx, prev, `goal_cancel 拒绝：owner 取消事件绑定的是旧版本（v${ev.draftVersion} ≠ v${prev.draftVersion}）`, true);
	}
	if (!canTransitionDraft(prev.status, "draft_cancelled")) {
		return failOp("goal_cancel", ctx, prev, `当前阶段 ${prev.status} 不能取消`);
	}
	const next = transition(clone(prev), "draft_cancelled", ctx.at);
	return okOp("goal_cancel", ctx, next, `draft cancelled（owner 事件 ${ctx.ownerEvent?.inputEventId ?? ""}）；不 init；旧 goal 保持 paused，不自动恢复`);
}

/** Owner-requested change: new draftVersion, prior review/proposal/
 *  confirmation invalidated; back to grounding/planning to redo the work. */
export function goalRevise(prev: SmartTodoGoalDraft, params: OnboardingOpParams, ctx: OpContext): OnboardingOpResult {
	if (!hasOwnerEvidence(ctx)) {
		return failOp("goal_revise", ctx, prev, "goal_revise 必须引用 owner 的修改要求（真实 owner 消息）", true);
	}
	if (ctx.ownerEvent?.kind === "ui" && !uiEventMatches(ctx, "goal_revise", prev)) {
		return failOp("goal_revise", ctx, prev, "goal_revise 拒绝：引用的 UI 事件不是针对当前草案的修改操作", true);
	}
	// The revision text must be grounded in the cited owner event: an
	// agent-invented reason citing an unrelated applied message is not authority.
	if (nonEmpty(params.reason) && ctx.ownerEvent?.text && !(ctx.ownerEvent.text.includes(params.reason!) || params.reason!.includes(ctx.ownerEvent.text))) {
		return failOp("goal_revise", ctx, prev, "goal_revise 拒绝：修改要求不在引用的 owner 事件中", true);
	}
	if (prev.status === "draft_cancelled" || prev.status === "draft_confirmed") {
		return failOp("goal_revise", ctx, prev, `终态 ${prev.status} 不能 revise；开新草案`);
	}
	const bumped = withVersionBump(prev, ctx.at);
	const cleared: SmartTodoGoalDraft = { ...bumped, proposal: undefined, confirmation: undefined, review: undefined };
	let next: SmartTodoGoalDraft;
	if (canTransitionDraft(cleared.status, "draft_grounding")) next = transition(cleared, "draft_grounding", ctx.at);
	else if (canTransitionDraft(cleared.status, "draft_planning")) next = transition(cleared, "draft_planning", ctx.at);
	else next = cleared; // draft_clarifying -> stays clarifying
	return okOp("goal_revise", ctx, next, `owner 修改要求${nonEmpty(params.reason) ? `：${params.reason}` : ""}：新 draftVersion v${next.draftVersion}；旧 review/proposal/confirmation 全部失效；重新 grounding/planning 后再 rephrase 一次`, {
		ownerMessageId: ctx.ownerEvent?.inputEventId,
	});
}

// ---------------------------------------------------------------------------
// goal_confirm (owner explicit confirm only) — gate; init happens in commitDraft
// ---------------------------------------------------------------------------

export function goalConfirm(
	prev: SmartTodoGoalDraft,
	confirmation: SmartTodoGoalConfirmation,
	ctx: OpContext,
): OnboardingOpResult {
	if (prev.status !== "draft_proposed") {
		return failOp("goal_confirm", ctx, prev, `只有 draft_proposed 可以确认（当前 ${prev.status}）`, true);
	}
	if (!prev.proposal || prev.proposal.proposalId !== confirmation.proposalId) {
		return failOp("goal_confirm", ctx, prev, "confirmation 不指向当前 proposalId", true);
	}
	if (ctx.origin !== "owner" || !ctx.ownerEvent) {
		return failOp("goal_confirm", ctx, prev, "agent 不能自我确认：goal_confirm 只能提交真实 owner 确认事件", true);
	}
	if (!hasOwnerEvidence(ctx)) {
		return failOp("goal_confirm", ctx, prev, `owner 事件未生效（state=${ctx.ownerEvent?.state ?? "absent"}）；queued/withdrawn 不算确认`, true);
	}
	if (nonEmpty(ctx.ownerEvent.inputEventId) && nonEmpty(confirmation.inputEventId) && ctx.ownerEvent.inputEventId !== confirmation.inputEventId) {
		return failOp("goal_confirm", ctx, prev, "confirmation.inputEventId 与 owner 事件不一致", true);
	}
	if (ctx.ownerEvent.kind === "ui" && !uiEventMatches(ctx, "goal_confirm", prev)) {
		return failOp("goal_confirm", ctx, prev, "goal_confirm 拒绝：引用的 UI 事件不是针对当前 proposal 的确认操作", true);
	}
	if (!ownerConfirmationValid(prev.proposal, confirmation, ctx.ownerEvent)) {
		// Covers the frozen explicitness rule too: pending/failed/indeterminate
		// proposals, stale versions/ids, vague replies ("好/继续/开始 smart
		// todo") and withdrawn inputs all fail this single gate.
		return failOp("goal_confirm", ctx, prev, "确认校验失败：proposal 需已交付、owner seq 需大于 deliveredSeq、绑定当前 proposalId/draftId/draftVersion/session/branch，且文本是明确确认（模糊回复不算）", true);
	}
	const next: SmartTodoGoalDraft = { ...clone(prev), confirmation, updatedAt: ctx.at };
	// Status stays draft_proposed: goal_confirmed exists only inside the atomic
	// commitDraft transaction (never a persisted executable intermediate).
	return {
		ok: true, draft: next,
		audit: [audit({
			op: "goal_confirm", origin: "owner", eventId: ctx.eventId, seq: ctx.seq, at: ctx.at,
			ownerMessageId: confirmation.ownerMessageId, inputEventId: confirmation.inputEventId,
			detail: `owner confirmed proposal ${confirmation.proposalId} (draft ${confirmation.draftId} v${confirmation.draftVersion}); awaiting atomic init`,
		})],
		brief: onboardingBrief(next),
	};
}

// ---------------------------------------------------------------------------
// Atomic confirm + init (all-or-nothing, idempotent)
// ---------------------------------------------------------------------------

export interface CommittedRequirement {
	id: string;
	text: string;
	quote: string;
	source: { kind: "goal"; ref: string; seq: number };
	origin: "owner";
	status: "open";
	nodes: string[];
	kind?: RequirementKind;
}

export interface CommittedRootNode {
	id: "t0";
	parentId: null;
	title: string;
	kind: "goal";
	status: "in_progress";
	origin: "user";
	purpose?: string;
	acceptance?: string;
	createdSeq: number;
	updatedSeq: number;
}

/** Initial SmartTodoState fields produced by the atomic confirm+init reducer. */
export interface CommittedGoalInit {
	goalId: string;
	identity: SmartTodoIdentity;
	versions: SmartTodoVersions;
	goal: { id: string; source: "onboarding"; text: string; requestExcerpt: string; draftId: string; draftVersion: number; proposalId: string };
	mainline: { text: string; seq: number };
	root: CommittedRootNode;
	requirements: CommittedRequirement[];
	vision: OnboardingVision;
	plan: SmartTodoGoalDraft["plan"];
	control: SmartTodoControl;
	/** The draft is archived as confirmed history; not an executable state. */
	onboarding: { draft: SmartTodoGoalDraft; confirmedAt: string; proposalId: string; draftVersion: number };
	confirmedAt: string;
	seq: number;
}

export interface CommitDraftOk { ok: true; key: string; committed: CommittedGoalInit; idempotent: boolean; audit: OnboardingAuditEntry[] }
export interface CommitDraftError { ok: false; key?: string; error: string; blocked: boolean; audit: OnboardingAuditEntry[] }

export const commitKey = (sessionId: string, branchId: string, goalId: string, proposalId: string, draftVersion: number): string =>
	[sessionId, branchId, goalId, proposalId, String(draftVersion)].join("\u0000");

/**
 * Atomic confirm + init. Validates the confirmation against the proposal and
 * the authoritative owner event, then produces every initial state field in
 * one all-or-nothing step (goal + mainline + t0 + requirements + versions +
 * active control + confirmed-draft history). `prior` carries the previously
 * committed record: same key replays the identical committed state (restart /
 * duplicate confirmation are idempotent), a different key is a new goal
 * replacing the old one.
 */
export function commitDraft(
	draft: SmartTodoGoalDraft,
	confirmation: SmartTodoGoalConfirmation,
	identity: SmartTodoIdentity,
	ownerEvent: OwnerEvent,
	prior?: { key: string; committed: CommittedGoalInit } | null,
): CommitDraftOk | CommitDraftError {
	// Audit origin is always "owner": the commit is driven by the owner
	// confirmation event, never by the caller's claim.
	const confirmAudit = (detail: string, blocked?: boolean): OnboardingAuditEntry =>
		audit({
			op: "goal_confirm", origin: "owner", eventId: identity.eventId, seq: ownerEvent.seq,
			at: confirmation.confirmedAt, ownerMessageId: confirmation.ownerMessageId,
			inputEventId: confirmation.inputEventId, detail,
			...(blocked ? { blocked: true, reason: detail } : {}),
		});
	const blockedError = (error: string): CommitDraftError => ({
		ok: false, error, blocked: true, audit: [confirmAudit(`blocked: ${error}`, true)],
	});
	if (draft.status !== "draft_proposed" && draft.status !== "draft_confirmed") {
		return blockedError(`原子 init 只接受 draft_proposed 草案（当前 ${draft.status}）`);
	}
	const proposal = draft.proposal;
	if (!proposal) return blockedError("草案没有 proposal，未经过 rephrase/确认流程");
	if (proposal.proposalId !== confirmation.proposalId) return blockedError("confirmation 不指向当前 proposalId");
	if (!ownerConfirmationValid(proposal, confirmation, ownerEvent)) {
		return blockedError("确认校验失败（delivered/seq/绑定/明确性/生效事件之一不满足）");
	}
	if (identity.sessionId !== proposal.sessionId || identity.branchId !== proposal.branchId) {
		return blockedError("identity 与 proposal 的 session/branch 不一致");
	}
	const goalId = nonEmpty(identity.goalId) ? identity.goalId : `g-${draft.draftId}`;
	const key = commitKey(identity.sessionId, identity.branchId, goalId, proposal.proposalId, draft.draftVersion);
	if (prior && prior.key === key) {
		return { ok: true, key, committed: clone(prior.committed), idempotent: true, audit: [confirmAudit(`idempotent replay for ${key.replace(/\u0000/g, "|")}; no second init`)] };
	}
	let versions = bumpVersion(emptyVersions(), "businessVersion");
	versions = bumpVersion(versions, "goalVersion");
	versions = bumpVersion(versions, "requirementVersion");
	versions = bumpVersion(versions, "controlVersion");
	versions = { ...versions, goalDraftVersion: draft.draftVersion };
	const requirements: CommittedRequirement[] = draft.plan.requirements.map((r, i) => ({
		id: `R${i + 1}`,
		text: r.text,
		quote: nonEmpty(r.quote) ? r.quote! : r.text,
		source: { kind: "goal", ref: proposal.proposalId, seq: proposal.deliveredSeq ?? proposal.proposalSeq },
		origin: "owner",
		status: "open",
		nodes: ["t0"],
		...(nonEmpty(r.kind) && REQUIREMENT_KINDS.includes(r.kind as RequirementKind) ? { kind: r.kind as RequirementKind } : {}),
	}));
	const committedDraft: SmartTodoGoalDraft = { ...clone(draft), status: "draft_confirmed", confirmation, updatedAt: confirmation.confirmedAt };
	const committed: CommittedGoalInit = {
		goalId,
		identity: { ...identity, goalId },
		versions,
		goal: {
			id: goalId, source: "onboarding", text: draft.goalText,
			requestExcerpt: draft.goalText,
			draftId: draft.draftId, draftVersion: draft.draftVersion, proposalId: proposal.proposalId,
		},
		mainline: { text: draft.goalText, seq: ownerEvent.seq },
		root: {
			id: "t0", parentId: null, title: draft.goalText, kind: "goal", status: "in_progress", origin: "user",
			purpose: draft.vision.original,
			acceptance: draft.vision.successCriteria.join("；"),
			createdSeq: ownerEvent.seq, updatedSeq: ownerEvent.seq,
		},
		requirements,
		vision: clone(draft.vision),
		plan: clone(draft.plan),
		control: {
			mode: "active",
			setBy: "owner",
			inputId: confirmation.inputEventId,
			seq: ownerEvent.seq,
			reason: `goal confirmed: ${proposal.proposalId} (draft ${draft.draftId} v${draft.draftVersion})`,
			allowedActions: ["plan", "execute", "dispatch", "report"],
			forbiddenActions: [],
		},
		onboarding: { draft: committedDraft, confirmedAt: confirmation.confirmedAt, proposalId: proposal.proposalId, draftVersion: draft.draftVersion },
		confirmedAt: confirmation.confirmedAt,
		seq: ownerEvent.seq,
	};
	return {
		ok: true, key, committed, idempotent: false,
		audit: [confirmAudit(`atomic init: goal ${goalId} / t0 / ${requirements.length} requirements / control active (key ${key.replace(/\u0000/g, "|")})`)],
	};
}

// ---------------------------------------------------------------------------
// Restart recovery (A.7: restore exact phase; publishing resolves by proposalId)
// ---------------------------------------------------------------------------

export interface RecoverResult {
	ok: boolean;
	draft: SmartTodoGoalDraft;
	/** restored = exact phase kept; recovered_delivered = publishing -> proposed
	 *  after the host found the delivery on the authority timeline;
	 *  awaiting_delivery_query = still publishing, re-propose by proposalId. */
	action: "restored" | "recovered_delivered" | "awaiting_delivery_query";
	error?: string;
	audit: OnboardingAuditEntry[];
}

/** Restart never auto-confirms: the furthest recovery lands is draft_proposed. */
export function recoverAfterRestart(
	draft: SmartTodoGoalDraft,
	opts: { at: string; delivery?: { deliveredSeq: number; deliveredAt?: string } | null },
): RecoverResult {
	if (draft.status === "draft_publishing" && draft.proposal) {
		if (opts.delivery && Number.isFinite(opts.delivery.deliveredSeq)) {
			const r = goalDelivered(draft, { deliveredSeq: opts.delivery.deliveredSeq, deliveredAt: opts.delivery.deliveredAt, at: opts.at });
			if (r.ok) {
				return { ok: true, draft: r.draft!, action: "recovered_delivered", audit: r.audit };
			}
			return { ok: false, draft: clone(draft), action: "awaiting_delivery_query", error: r.error, audit: r.audit };
		}
		return {
			ok: true, draft: clone(draft), action: "awaiting_delivery_query",
			audit: [audit({ op: "goal_propose", origin: "agent", eventId: `recover-${draft.proposal.proposalId}`, seq: draft.proposal.proposalSeq, at: opts.at, detail: `restart: proposal ${draft.proposal.proposalId} 待按 proposalId 查询交付；可幂等重发同一 proposalId，不重复 rephrase 新内容，绝不自动确认` })],
		};
	}
	return {
		ok: true, draft: clone(draft), action: "restored",
		audit: [audit({ op: "goal_status", origin: "agent", eventId: `recover-${draft.draftId}`, seq: 0, at: opts.at, detail: `restart: restored exact draft phase ${draft.status} (v${draft.draftVersion})` })],
	};
}

// ---------------------------------------------------------------------------
// Dormant bootstrap (A.7: help/goal_start/goal_status only, owner intent)
// ---------------------------------------------------------------------------

export const DORMANT_OPS = ["help", "goal_start", "goal_status"] as const;
export type DormantOp = (typeof DORMANT_OPS)[number];

export interface DormantGateState {
	dormant?: boolean;
	userDisabled?: boolean;
	/** True only when a real owner message/UI event requested the start. */
	ownerRequested?: boolean;
}

export function dormantGate(op: string, state: DormantGateState): { allowed: boolean; reason?: string } {
	if (op === "help" || op === "goal_status" || op === "ops") return { allowed: true };
	if (state.userDisabled) {
		if (op === "goal_start") {
			return state.ownerRequested
				? { allowed: true, reason: "owner 明确重新启用" }
				: { allowed: false, reason: "Smart TODO 已被 owner 关闭；只有 owner 明确重新启用/启动才能进入 onboarding" };
		}
		// Owner-evidenced cancel is cleanup, not execution: a lingering draft
		// must remain cancellable while disabled, or it blocks re-enabling.
		if (op === "goal_cancel" && state.ownerRequested) return { allowed: true, reason: "owner 明确取消草案" };
		return { allowed: false, reason: "Smart TODO 已被 owner 关闭（user_disabled）" };
	}
	if (state.dormant) {
		if (op === "goal_start") {
			return state.ownerRequested
				? { allowed: true, reason: "owner 明确启动意图" }
				: { allowed: false, reason: "Smart TODO dormant：需要 owner 明确要求启动（如“把这个文档作为 goal 启动 smart todo”）" };
		}
		return { allowed: false, reason: `Smart TODO 未激活：dormant 下只允许 ${DORMANT_OPS.join("/")}` };
	}
	return { allowed: true };
}

// ---------------------------------------------------------------------------
// Goal change while a goal is active (5/6): old goal pauses at draft start
// ---------------------------------------------------------------------------

export function goalChangeControl(prev: SmartTodoControl | undefined, draft: SmartTodoGoalDraft, ctx: OpContext): SmartTodoControl {
	return {
		mode: "paused_by_owner",
		setBy: "owner",
		inputId: ctx.eventId,
		seq: ctx.ownerEvent?.seq ?? ctx.seq,
		reason: `goal_change_pending: draft ${draft.draftId} v${draft.draftVersion}${prev ? `（旧 goal 暂停，不自动恢复）` : ""}`,
		allowedActions: [],
		forbiddenActions: ["execute", "dispatch"],
	};
}

/** Thin wrapper over the frozen execution gate with onboarding fields filled. */
export function onboardingExecutionGate(args: {
	committed?: CommittedGoalInit | null;
	draft?: SmartTodoGoalDraft | null;
	control: SmartTodoControl;
	targetGoalId?: string;
	disabled?: boolean;
	userDisabled?: boolean;
	phase?: string;
}): boolean {
	const committed = args.committed ?? null;
	return executionAllowed({
		...(committed ? { committedGoalId: committed.goalId, initialized: true, confirmed: true } : {}),
		activeDraft: args.draft ?? null,
		control: args.control,
		...(args.disabled !== undefined ? { disabled: args.disabled } : {}),
		...(args.userDisabled !== undefined ? { userDisabled: args.userDisabled } : {}),
		...(args.phase !== undefined ? { phase: args.phase } : {}),
	}, args.targetGoalId);
}

// ---------------------------------------------------------------------------
// RULES text (2A.5 / A.7): always visible to the main model
// ---------------------------------------------------------------------------

export const GOAL_ONBOARDING_RULES = [
	"[Smart TODO 操作]",
	"启动：owner 明确要求时（“把 X 作为 goal 启动 smart todo”）调用 goal_start（原文入 draft；只建草案，不 init、不建树、不执行）。dormant 时只可用 help/goal_start/goal_status；owner 明确关闭后须 owner 明确重新启用。",
	"grounding：先查 repo/memory/web/文档/环境；能自行验证的事实不问 owner；只有无法自行验证且会改变范围/成功标准/约束/授权的问题才 goal_ask_owner，每份草案最多一轮汇总询问；goal_answer 只记录真实 owner 消息。",
	"planning：goal_plan 写 vision/成功标准/约束/非目标/阶段任务/requirements/风险；requirements 必须覆盖全部成功标准与约束。",
	"review：goal_propose 前必须 plan review 通过当前 draftVersion（goal_review），除非 owner 明确跳过。",
	"rephrase：goal_propose 只发一次，绑定 proposalId/draftVersion；delivery=delivered 之前不得接受任何确认。",
	"确认：只有 owner 明确确认当前 proposalId/draftVersion（真实 owner 消息/UI 事件，已生效未撤回）才能 goal_confirm；agent 不能自我确认、不能调用 init、不能把模糊的“好/继续/开始 smart todo”当确认；确认+init 是一个原子事务。",
	"执行门：executionAllowed 仅在已确认并 init 的 committed goal 且无 active draft 时为真；start/--no-start/resume/native continuation 都要过这道门。",
	"修改/取消：owner 可在任意草案阶段要求修改（goal_revise：新 draftVersion，旧 review/proposal/确认失效并重新 rephrase 一次）或取消（goal_cancel：不 init，旧 goal 保持暂停且不自动恢复，需 owner 明确 resume）。",
].join("\n");
