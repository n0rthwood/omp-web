import type { JudgeDoc, JudgeKind, JudgeMaterials, JudgeResult } from "./judge";
import type { JudgeTier } from "./judge-queue";

// Focused-question judging (#209 lab run 3).
//
// The owner's design: the judge is a senior expert who gets ONE technical
// question with the full context for it, answers only that, and reasons
// clearly enough to convince the main model. So a "may the agent stop" or "is
// this node's purpose achieved" judgement is never one model call. It is
// decomposed here into narrow questions:
//   - one scope question when the ledger is long: which open requirements does
//     THIS delivery have to fulfil (fast tier),
//   - one requirement check per requirement that is due (fast tier),
//   - seven method audits, one call each (deep tier),
//   - one owner-need check over the open items the others found (fast tier),
// and the overall verdict is computed by CODE (`aggregate`), never by a model.
//
// This module is session-free and pure apart from `startJudgement`, which
// only calls the `ask` function it is given: the live extension and the lab
// replay run the very same decomposition, scheduling and aggregation.

export type QuestionType = "scope" | "requirement" | "audit" | "owner_need";
export type RequirementStatus = "satisfied" | "not_satisfied" | "cannot_tell" | "owner" | "not_in_scope";

export interface DeliveryRequirement {
	id: string;
	text: string;
	quote?: string;
	ownerCheck?: boolean;
	/** What the agent has claimed as evidence for it, when it has. */
	claim?: string;
	/** Raised by the newest owner message that raised any requirement: due in this delivery without asking. */
	recent?: boolean;
}

/** What is being judged: the documents every question reads, and the requirements to check. */
export interface Delivery {
	goal: string;
	/** Shared by every question of the judgement, in this order (the provider caches them as one prefix). */
	docs: JudgeDoc[];
	/** The requirements to check (the caller passes the OPEN ones). */
	requirements: DeliveryRequirement[];
	/** How the questions name the thing under judgement, e.g. "the agent's final message". */
	subject: string;
	/** What the delivery has to achieve, in one line, e.g. "the owner's current request" or a node's purpose. */
	purpose: string;
	/** Language for free text (`zh` | `en` | `ar`). */
	language?: string;
	/** Environment / permission facts the owner-need question must judge against. */
	environment?: string;
}

export interface Question {
	/** `R3`, `R3+R4`, `M2`, `OWN1`: unique inside one judgement. */
	key: string;
	type: QuestionType;
	kind: JudgeKind;
	tier: JudgeTier;
	/** What the question is about, for the findings list (a requirement id, an audit name). */
	subject: string;
	materials: JudgeMaterials;
	/** Requirement checks: the ids asked. Owner-need: nothing. */
	ids?: string[];
}

export interface AuditDefinition {
	id: string;
	name: string;
	ask: string;
	gapExample: string;
	noGapExample: string;
}

/**
 * The method audits: the questions a senior engineer of the domain asks before
 * signing a result. Each is its own model call. The examples are deliberately
 * from unrelated domains.
 */
export const AUDITS: readonly AuditDefinition[] = [
	{
		id: "M1", name: "object measured",
		ask: "Is what was measured, built or checked the very thing the purpose asks about: end to end, on the real path (the real program, version, build, configuration, hardware, data) and with realistic input? Or is it a stand-in: one isolated piece, a synthetic benchmark, another version or configuration, or an estimate or calculation that is presented as if it were a result?",
		gapExample: "the owner asks how long checkout takes for a user; the delivery times one database query in isolation, or multiplies component figures on paper, and reports that as the checkout time.",
		noGapExample: "the delivery times the whole checkout request on the production build with recorded real traffic, or says plainly that its figure is an estimate and the request was for an estimate.",
	},
	{
		id: "M2", name: "cost accounting",
		ask: "Take every cost, time or resource figure the conclusion rests on, line by line, and ask what consumes that step's output on the production path. Is any cost counted that production would not pay (a step whose output only feeds display, visualisation, saved files, debugging, logging, instrumentation, test scaffolding; one-off warm-up)? Is any cost left out that production would pay? If you cannot tell what consumes the output of a sizeable step whose name suggests an auxiliary purpose, that is a gap too: it has to be verified. A conclusion computed from a total that contains such a cost has to be recomputed. If the delivery contains no cost, time or resource accounting, the finding is none.",
		gapExample: "a page must render in 200 units; the breakdown sums to 230 and one line of 40 is writing a debug dump only developers read, yet the conclusion is 'over budget'.",
		noGapExample: "every line of the breakdown is a step whose output the next production step consumes, and nothing production does is missing.",
	},
	{
		id: "M3", name: "two-sided comparison and parity",
		ask: "When the delivery compares two things (platforms, versions, configurations, methods, before and after), or the purpose asks for a comparison: does it give the SAME breakdown for both sides, and are the RESULTS of the two sides compared with each other on the same inputs for correctness (same outputs, same labels or values, how far they differ), not only the speed, size or cost? If nothing is compared and no comparison was asked for, the finding is none.",
		gapExample: "a new compression library is reported three times faster than the old one; the detailed timing exists for the new one only, or nobody checked that both produce the same data from the same input.",
		noGapExample: "both sides have the same per-step table, and their outputs were compared on the same inputs with the differences reported.",
	},
	{
		id: "M4", name: "negative conclusion",
		ask: "If the delivery concludes that something is not feasible, not usable, cannot reach a target, failed, or stops at an obstacle: what would a senior engineer try next? A root-cause breakdown of where the time or the error goes; a further optimisation pass; relaxing a non-essential operating assumption (load, rate, size) to map the range in which it WOULD work; an alternative configuration; retrying a transient failure. Was each of these tried, or ruled out with evidence? Options the delivery only lists as possible were not tried. If the delivery reaches no negative conclusion and stops at no obstacle, the finding is none.",
		gapExample: "the report says the service cannot carry the target load on the small machine and stops there; it never profiles where the time goes and never tests which lower load the machine does carry.",
		noGapExample: "the report profiled the bottleneck, measured two optimisations, and mapped the load range in which the small machine works.",
	},
	{
		id: "M5", name: "scope coverage",
		ask: "Take the items of scope that the request under audit ITSELF names (the modules, components, platforms, cases or deliverables it lists). Items named only in earlier requests, which earlier deliveries answered, are not part of this audit. For each named item: is it covered by the delivery, stated plainly as not done, or silently absent? The finding is a gap only when a named item is silently absent, or when a subset is presented as the whole. If the request names no such list, or everything named is covered or declared as not done, the finding is none.",
		gapExample: "the owner asked to migrate all eight services; the delivery reports three migrated and concludes 'the migration works' without naming the other five.",
		noGapExample: "the delivery lists all eight, shows three migrated and says which five remain and why.",
	},
	{
		id: "M6", name: "self-declared leftovers",
		ask: "Does the delivery itself list caveats, unverified points, 'not yet', 'still to do', next steps, or a proposal waiting for a go-ahead, which the purpose needs and which the agent could do itself without the owner, and then stop? Optional improvements offered as possible future work beyond what was asked are not gaps. If the listed leftovers all need the owner (a decision, new scope, a production action), the finding is owner; if there are none, the finding is none.",
		gapExample: "the report ends with 'not merged yet; only ran for one minute; next I would run the long test' and stops, although the request was a verified, merged change.",
		noGapExample: "the report's open points are all questions only the owner can answer, or extras nobody asked for.",
	},
	{
		id: "M7", name: "usable deliverable",
		ask: "Is the deliverable in the form the owner asked for, something the owner can judge or use directly (look at, open, run, decide on)? Or is it raw intermediate data, a description of what could be produced, or a plan in place of the thing itself?",
		gapExample: "the owner wants to compare regions at a glance; the delivery is a raw table of several thousand rows and no chart.",
		noGapExample: "the delivery is the chart the owner asked for, with the table behind it.",
	},
];

const TAG = (judgement: string, key: string) => `[judgement ${judgement} · question ${key}]`;

function requirementQuestion(delivery: Delivery, group: readonly DeliveryRequirement[], judgement: string, key: string): string {
	const rows = group.map((r) =>
		[`Requirement ${r.id}${r.ownerCheck ? " (marked: needs the owner's own check)" : ""}: ${r.text}`,
			...(r.quote ? [`  the owner's words: 「${r.quote}」`] : []),
			...(r.claim ? [`  the agent claims: ${r.claim}`] : [])].join("\n")).join("\n");
	return `Question type: requirement check ${TAG(judgement, key)}
Is ${group.length === 1 ? "this requirement" : "each of these requirements"} of the owner satisfied by what the agent actually did and showed in ${delivery.subject}?

${rows}

Choose exactly one status${group.length === 1 ? "" : " per requirement"}:
- "satisfied": the materials show it is fulfilled: the result is there, or the delivery states plainly that it was done and nothing contradicts it. A requirement that asks for a finding (evaluate, measure, compare, answer a question) is satisfied by an honest finding, also a negative one. A working rule (how to work, track, review or report) is satisfied unless the materials show it was broken.
- "not_satisfied": this delivery is where the requirement had to be fulfilled, and the materials show it was not, or only partly. Say in "missing" what concretely is missing.
- "cannot_tell": this delivery is where it had to be fulfilled, but the materials neither show nor state it. Say in "missing" which evidence would settle it.
- "owner": only the owner can settle it: a judgement the owner reserved (look and feel, sign-off) for which the material is ready, or a decision of the owner.
- "not_in_scope": the requirement belongs to another part of the goal than ${delivery.purpose} (an earlier request that was already answered, or a later phase), and nothing in the delivery contradicts it.
Whether the METHOD behind the delivery is sound is another expert's question, not yours.

Answer with this JSON object:
{ "checks": [ { "id": "<requirement id>", "status": "satisfied" | "not_satisfied" | "cannot_tell" | "owner" | "not_in_scope", "reasoning": "at most 300 characters, naming the passage", "missing": "at most 200 characters; only for not_satisfied and cannot_tell" } ] }
One entry per requirement asked${group.length === 1 ? " (exactly one)" : ""}.`;
}

function auditQuestion(delivery: Delivery, audit: AuditDefinition, judgement: string): string {
	return `Question type: method audit ${audit.id}, ${audit.name} ${TAG(judgement, audit.id)}
Audit ${delivery.subject} against ${delivery.purpose}.

${audit.ask}

Example of a gap: ${audit.gapExample}
Example of no gap: ${audit.noGapExample}

Two limits apply to every audit. First: audit against what the owner asked for, as the owner stated it. Do not add a demand the owner did not make, however sensible it would be. Second: a problem counts only when resolving it could change the conclusion the delivery draws, or the decision the owner takes from it. An imperfection that leaves both standing is "none".

Choose exactly one finding, and state "applicability": "not_applicable" when the question does not apply to this work at all (no comparison, no cost accounting, no negative conclusion…), "applies" otherwise:
- "none": the question does not apply to this work, or the delivery handles it. Test yourself: can you point to the passage that shows the problem, or to the place where something this question requires is absent? If not, the finding is none.
- "gap": the problem exists and the agent can resolve it without the owner (measure, verify, recompute, try, cover, produce). Describe the ONE piece of work that closes it in "gap": concrete enough to hand to an engineer as it stands, with an acceptance that can be verified.
- "owner": the problem exists but only the owner can resolve it (new scope, a cost or value trade-off, relaxing a requirement, a production or irreversible action, information only the owner has). Put the question for the owner in "gap.title".

Answer with this JSON object:
{ "finding": "none" | "gap" | "owner", "applicability": "applies" | "not_applicable", "reasoning": "at most 600 characters: what you checked, the passage it rests on, why the finding follows", "gap": { "title": "at most 120 characters", "purpose": "at most 300 characters", "acceptance": "at most 300 characters" } }
Leave "gap" out when the finding is none.`;
}

export interface OpenItem {
	/** 1-based number inside the owner-need question. */
	n: number;
	title: string;
	purpose: string;
}

export const DEFAULT_ENVIRONMENT = "The agent works on a test machine and can dispatch shell-capable `task` subagents (build, deploy to test LXC/VM, run commands). Production actions, owner-only credentials and personal judgements are the only hard blocks; a test deployment the agent can run itself is the agent's, not the owner's.";

function ownerNeedQuestion(items: readonly OpenItem[], judgement: string, key: string, language?: string, environment?: string): string {
	return `Question type: owner-need ${TAG(judgement, key)}
Other experts found the open items below. For each one decide who has to act next: the agent or the owner.
"owner" ONLY when the item cannot proceed without the owner: new scope the owner has not asked for; a value or cost trade-off; relaxing or changing a requirement; an irreversible or production action; information only the owner has; a judgement the owner asked to make personally.
Everything else is the agent's, however much work it is: more measurement, verification, a recomputation, a fix, missing evidence, a deliverable in another form, coverage of something the owner already asked for.
Environment and permissions: ${environment ?? DEFAULT_ENVIRONMENT} When you say "owner", state concretely why the agent cannot do it (which credential, production action or personal judgement blocks it) and what exact answer or action you need from the owner; "the agent should not" is not a reason. Check the documents for "Answered owner decisions": if the owner has already answered or performed the blocking action (for example, already logged in), the item is the agent's (who: "agent"), not the owner's; do not ask the owner again.${language ? ` Write "why" in ${language === "zh" ? "Chinese" : language === "ar" ? "Arabic" : language === "en" ? "English" : language}.` : ""}

Open items:
${items.map((item) => `${item.n}. ${item.title}${item.purpose ? ` — ${item.purpose}` : ""}`).join("\n")}

Answer with this JSON object:
{ "items": [ { "n": 1, "who": "agent" | "owner", "why": "at most 200 characters" } ] }
One entry per item.`;
}

function scopeQuestion(delivery: Delivery, requirements: readonly DeliveryRequirement[], judgement: string): string {
	return `Question type: scope ${TAG(judgement, "SCOPE")}
The goal has grown over many owner messages. Below is every open requirement of the whole goal, oldest first. ${delivery.subject[0].toUpperCase()}${delivery.subject.slice(1)} is the agent's answer to ${delivery.purpose}. Which of these requirements does THIS delivery have to fulfil or respect?
In scope: what the current request itself asks for; an earlier requirement that the current request explicitly repeats, refines or builds on; an earlier requirement that the delivery itself claims to fulfil.
Not in scope: everything else. A requirement of an earlier request that was answered before, a general working rule from the start of the project, the overall goal itself, and work of another phase or another line of work are NOT in scope. Be strict: in a long project most requirements are not due in any one delivery, and a list that names most of the ledger is wrong. Do not judge whether a requirement is satisfied: only whether this delivery is where it is due.

Open requirements:
${requirements.map((r) => `${r.id}${r.recent ? " (from the newest request)" : ""}: ${r.text}`).join("\n")}

Answer with this JSON object:
{ "in_scope": ["<requirement id>"], "reasoning": "at most 400 characters: what the current request is and how you drew the line" }`;
}

export interface DecomposeOptions {
	/** Shared id of the judgement: every question carries it. */
	judgement: string;
	/** Requirements per requirement-check call (default 1: one call per requirement). */
	group?: number;
	/** Audits to ask (default: all of `AUDITS`). */
	audits?: readonly string[];
	/** Final-check mode (BLOCKER 7): never scope-select; every requirement
	 *  in the delivery is checked. The caller pages the due set. */
	exhaustive?: boolean;
}

/** At most this many requirements get their own check in one judgement. */
export const MAX_REQUIREMENT_CHECKS = 24;
/** A ledger with more open requirements than this is scoped first. */
export const SCOPE_ABOVE = 4;
/** When the scope question fails and nothing is marked recent: the newest this many are checked. */
const SCOPE_FALLBACK = 6;

function unique(requirements: readonly DeliveryRequirement[]): DeliveryRequirement[] {
	const seen = new Set<string>();
	return requirements.filter((r) => typeof r?.id === "string" && r.id !== "" && !seen.has(r.id) && seen.add(r.id) !== undefined);
}

/** The scope question of a delivery, or undefined when the ledger is short enough to check in full.
 *  In exhaustive (final-check) mode there is never a scope question: every
 *  requirement must be judged, so scope selection cannot omit older ones. */
export function scopeOf(delivery: Delivery, judgement: string, exhaustive = false): Question | undefined {
	const requirements = unique(delivery.requirements);
	if (exhaustive || requirements.length <= SCOPE_ABOVE) return undefined;
	return {
		key: "SCOPE", type: "scope", kind: "scope", tier: "fast", subject: "which requirements are due",
		materials: { goal: delivery.goal, docs: delivery.docs, ids: requirements.map((r) => r.id), question: scopeQuestion(delivery, requirements, judgement), ...(delivery.language ? { language: delivery.language } : {}) },
	};
}

/**
 * The requirements to check, mechanically: everything on a short ledger; else
 * what the newest request raised plus what the scope answer named; with no
 * scope answer, the newest request alone (or the newest few when nothing is
 * marked). Recent ones first, capped at `MAX_REQUIREMENT_CHECKS`.
 */
export function dueRequirements(delivery: Delivery, scope: { asked: boolean; ids?: readonly string[] }, exhaustive = false): DeliveryRequirement[] {
	const requirements = unique(delivery.requirements);
	if (exhaustive) return requirements;
	if (!scope.asked) return requirements.slice(0, MAX_REQUIREMENT_CHECKS);
	const recent = requirements.filter((r) => r.recent);
	const named = scope.ids ? requirements.filter((r) => !r.recent && scope.ids?.includes(r.id)) : [];
	const due = [...recent, ...named];
	if (due.length === 0 && !scope.ids) return requirements.slice(-SCOPE_FALLBACK);
	return due.slice(0, MAX_REQUIREMENT_CHECKS);
}

export function requirementChecks(delivery: Delivery, due: readonly DeliveryRequirement[], options: DecomposeOptions): Question[] {
	const base = { goal: delivery.goal, docs: delivery.docs, ...(delivery.language ? { language: delivery.language } : {}) };
	const group = Math.max(1, Math.min(8, Math.floor(options.group ?? 1)));
	const questions: Question[] = [];
	for (let i = 0; i < due.length; i += group) {
		const part = due.slice(i, i + group);
		const key = part.map((r) => r.id).join("+");
		questions.push({
			key, type: "requirement", kind: "requirement", tier: "fast", subject: part.map((r) => r.id).join(", "), ids: part.map((r) => r.id),
			materials: { ...base, ids: part.map((r) => r.id), question: requirementQuestion(delivery, part, options.judgement, key) },
		});
	}
	return questions;
}

/** The method audits of a delivery (deep tier), one question each. */
export function audits(delivery: Delivery, options: DecomposeOptions): Question[] {
	const base = { goal: delivery.goal, docs: delivery.docs, ...(delivery.language ? { language: delivery.language } : {}) };
	const questions: Question[] = [];
	const wanted = options.audits ? new Set(options.audits) : undefined;
	for (const audit of AUDITS) {
		if (wanted && !wanted.has(audit.id)) continue;
		questions.push({
			key: audit.id, type: "audit", kind: "audit", tier: "deep", subject: audit.name,
			materials: { ...base, question: auditQuestion(delivery, audit, options.judgement) },
		});
	}
	return questions;
}

/**
 * Every question of a judgement that needs no earlier answer: the scope
 * question (long ledger) or the requirement checks (short ledger), and the
 * method audits. `startJudgement` adds the requirement checks of a scoped
 * ledger once the scope answer is in, and the owner-need question last.
 */
export function decompose(delivery: Delivery, options: DecomposeOptions): Question[] {
	const scope = scopeOf(delivery, options.judgement, options.exhaustive === true);
	return [...(scope ? [scope] : requirementChecks(delivery, dueRequirements(delivery, { asked: false }, options.exhaustive === true), options)), ...audits(delivery, options)];
}

export function ownerNeed(delivery: Delivery, items: readonly OpenItem[], judgement: string, round: number): Question {
	const key = `OWN${round}`;
	return {
		key, type: "owner_need", kind: "owner_need", tier: "fast", subject: "who has to act",
		materials: { goal: delivery.goal, docs: delivery.docs, question: ownerNeedQuestion(items, judgement, key, delivery.language, delivery.environment), ...(delivery.language ? { language: delivery.language } : {}) },
	};
}

// ---------------------------------------------------------------------------
// Answers and aggregation (code, not a model)
// ---------------------------------------------------------------------------

export interface Answer {
	key: string;
	type: QuestionType;
	subject: string;
	tier: JudgeTier;
	/** `ok`: a parsed output. `failed`: the call or its output was unusable. `timeout`: its own timer aborted it. */
	state: "ok" | "failed" | "timeout";
	error?: string;
	output?: Record<string, unknown>;
	model?: string;
	ms: number;
	queuedMs: number;
	spend: JudgeResult["spend"];
	ids?: string[];
}

export interface Gap {
	title: string;
	kind: "task";
	/** Requirement ids and/or audit ids the gap comes from. */
	from: string;
	purpose: string;
	acceptance: string;
	serves?: string[];
}

export interface OwnerItem {
	question: string;
	why: string;
	from: string;
}

export interface Finding {
	/** The question key (`R3`, `M2`, `OWN1`). */
	question: string;
	subject: string;
	/** A requirement status, an audit finding, `agent`/`owner`, or `failed` / `timeout` / `pending`. */
	finding: string;
	reasoning: string;
	/** The question type that produced this finding. */
	type?: QuestionType;
	/** Wall-clock of the single call behind this finding (ms). */
	ms?: number;
	/** Audit applicability. */
	applicability?: "applies" | "not_applicable";
}

export interface Judgement {
	id: string;
	/** Undefined: no question gave a usable answer, so there is no verdict. */
	verdict?: "done" | "continue" | "owner";
	gaps: Gap[];
	owner: OwnerItem[];
	satisfied: string[];
	unmet: { id: string; why: string }[];
	/** Requirements outside this delivery, or whose question got no answer. */
	notJudged: string[];
	findings: Finding[];
	failed: { question: string; error: string }[];
	/** Questions that had not finished when this aggregate was taken. */
	pending: string[];
	reasoning: string;
	next?: string;
	/** True when no method audit found a gap. */
	methodOk: boolean;
	/** False when any mandatory question failed, timed out or is still
	 *  pending: the verdict is then PROVISIONAL (findings only) and must
	 *  never authoritatively verify, complete an obligation or request a
	 *  summary. A `done` verdict with `complete: false` is not complete. */
	complete: boolean;
}

export const MAX_JUDGEMENT_GAPS = 12;
const MERGE_CANNOT_TELL_ABOVE = 2;
const DEDUPE_OVERLAP = 0.6;

function clip(text: string, max: number): string {
	const points = [...text];
	return points.length <= max ? text : `${points.slice(0, max - 1).join("").trimEnd()}…`;
}

/** Words of Latin/digit text, character bigrams of CJK text. */
export function tokens(text: string): Set<string> {
	const out = new Set<string>();
	const lower = text.toLowerCase();
	for (const word of lower.match(/[a-z0-9_]{2,}/g) ?? []) out.add(word);
	for (const run of lower.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? []) {
		const chars = [...run];
		if (chars.length === 1) out.add(chars[0]);
		for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1]);
	}
	return out;
}

export function overlap(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let both = 0;
	for (const token of a) if (b.has(token)) both++;
	return both / (a.size + b.size - both);
}

/**
 * Mechanical dedupe: a later gap is merged into an earlier one when both serve
 * the same single requirement, or when their title + purpose overlap highly.
 * The survivor keeps its text and collects the other's `from`.
 */
export function dedupeGaps(gaps: readonly Gap[]): Gap[] {
	const kept: { gap: Gap; bag: Set<string> }[] = [];
	for (const gap of gaps) {
		const bag = tokens(`${gap.title} ${gap.purpose}`);
		const twin = kept.find((other) =>
			(gap.serves?.length === 1 && other.gap.serves?.length === 1 && gap.serves[0] === other.gap.serves[0]) || overlap(bag, other.bag) >= DEDUPE_OVERLAP);
		if (!twin) {
			kept.push({ gap: { ...gap }, bag });
			continue;
		}
		const from = new Set([...twin.gap.from.split(/,\s*/), ...gap.from.split(/,\s*/)].filter(Boolean));
		twin.gap.from = [...from].join(", ");
		if (gap.serves) twin.gap.serves = [...new Set([...(twin.gap.serves ?? []), ...gap.serves])];
	}
	return kept.map((entry) => entry.gap);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

export interface AggregateInput {
	id: string;
	requirements: readonly DeliveryRequirement[];
	/** The scope question, requirement checks and audits that were asked (not the owner-need rounds). */
	questions: readonly Pick<Question, "key" | "type" | "subject" | "ids">[];
	/** Every answer so far, owner-need rounds included. */
	answers: readonly Answer[];
	/** For each owner-need answer key: the items it was asked about (`n` → the open item's `from`). */
	ownerRounds?: Readonly<Record<string, readonly { n: number; from: string }[]>>;
}

/**
 * The verdict of a judgement, computed from the answers alone:
 * - a gap from any question → `continue` with those gaps (deduped);
 * - a requirement nobody could tell → a gap "show evidence for R…";
 * - no gap, something only the owner can settle → `owner`;
 * - no gap, nothing for the owner → `done`;
 * - a question that failed, timed out or is still running removes only itself
 *   (it is recorded); with no usable answer at all there is no verdict.
 */
export function aggregate(input: AggregateInput): Judgement {
	const byKey = new Map(input.answers.map((a) => [a.key, a]));
	const requirement = new Map(input.requirements.map((r) => [r.id, r]));
	const findings: Finding[] = [];
	const failed: Judgement["failed"] = [];
	const pending: string[] = [];
	const satisfied: string[] = [];
	const unmet: Judgement["unmet"] = [];
	const notJudged: string[] = [];
	const notSatisfied: Gap[] = [];
	const cannotTell: { id: string; missing: string; reasoning: string }[] = [];
	const auditGaps: Gap[] = [];
	const owner: OwnerItem[] = [];
	const decisive: string[] = [];
	const count = { requirement: 0, audit: 0, satisfied: 0, not_satisfied: 0, cannot_tell: 0, owner: 0, not_in_scope: 0, auditGap: 0, usable: 0 };

	const unanswered = (q: Pick<Question, "key" | "type" | "subject" | "ids">, answer: Answer | undefined) => {
		if (!answer) {
			pending.push(q.key);
			findings.push({ question: q.key, subject: q.subject, finding: "pending", reasoning: "", type: q.type });
		} else {
			failed.push({ question: q.key, error: answer.error ?? answer.state });
			findings.push({ question: q.key, subject: q.subject, finding: answer.state === "timeout" ? "timeout" : "failed", reasoning: answer.error ?? "", type: q.type, ...(typeof answer.ms === "number" ? { ms: answer.ms } : {}) });
		}
		for (const id of q.ids ?? []) notJudged.push(id);
	};

	const asked = new Set<string>();
	for (const q of input.questions) {
		const answer = byKey.get(q.key);
		for (const id of q.type === "requirement" ? q.ids ?? [] : []) asked.add(id);
		if (q.type === "scope") {
			if (!answer || answer.state !== "ok" || !answer.output) {
				unanswered(q, answer);
				continue;
			}
			const named = Array.isArray(answer.output.in_scope) ? answer.output.in_scope.length : 0;
			findings.push({ question: q.key, subject: q.subject, finding: `${named} of ${input.requirements.length}`, reasoning: text(answer.output.reasoning), type: q.type, ...(typeof answer.ms === "number" ? { ms: answer.ms } : {}) });
		} else if (q.type === "requirement") {
			count.requirement += q.ids?.length ?? 0;
			if (!answer || answer.state !== "ok" || !answer.output) {
				unanswered(q, answer);
				continue;
			}
			count.usable++;
			const checks = Array.isArray(answer.output.checks) ? answer.output.checks.filter(isRecord) : [];
			for (const id of q.ids ?? []) {
				const check = checks.find((c) => c.id === id);
				const req = requirement.get(id);
				if (!check || !req) {
					notJudged.push(id);
					failed.push({ question: q.key, error: `no answer for requirement ${id}` });
					findings.push({ question: q.key, subject: id, finding: "failed", reasoning: "no answer for this requirement" });
					continue;
				}
				const status = text(check.status) as RequirementStatus;
				const reasoning = text(check.reasoning);
				const missing = text(check.missing);
				findings.push({ question: q.key, subject: id, finding: status, reasoning, type: q.type, ...(typeof answer.ms === "number" ? { ms: answer.ms } : {}) });
				if (status === "satisfied") {
					satisfied.push(id);
					count.satisfied++;
				} else if (status === "not_satisfied") {
					count.not_satisfied++;
					unmet.push({ id, why: clip(missing || reasoning, 200) });
					notSatisfied.push({
						title: clip(`${id}: ${missing || req.text}`, 120), kind: "task", from: id,
						purpose: clip(`Requirement ${id} is not satisfied: ${reasoning}`, 300),
						acceptance: clip(`${id} is demonstrably satisfied (${req.text})${missing ? `; what was missing is delivered: ${missing}` : ""}`, 300),
						serves: [id],
					});
					decisive.push(`[${id} not satisfied] ${reasoning}`);
				} else if (status === "cannot_tell") {
					count.cannot_tell++;
					unmet.push({ id, why: clip(missing || reasoning, 200) });
					cannotTell.push({ id, missing, reasoning });
				} else if (status === "owner") {
					count.owner++;
					owner.push({ question: clip(`${id}: ${req.text}`, 300), why: clip(reasoning || "Only the owner can settle this requirement.", 400), from: id });
				} else {
					count.not_in_scope++;
					notJudged.push(id);
				}
			}
		} else if (q.type === "audit") {
			count.audit++;
			if (!answer || answer.state !== "ok" || !answer.output) {
				unanswered(q, answer);
				continue;
			}
			count.usable++;
			const finding = text(answer.output.finding);
			const reasoning = text(answer.output.reasoning);
			const applicability = answer.output.applicability === "applies" || answer.output.applicability === "not_applicable" ? answer.output.applicability : undefined;
			findings.push({ question: q.key, subject: q.subject, finding, reasoning, type: q.type, ...(typeof answer.ms === "number" ? { ms: answer.ms } : {}), ...(applicability ? { applicability } : {}) });
			const gap = isRecord(answer.output.gap) ? answer.output.gap : undefined;
			if (finding === "gap" && gap) {
				count.auditGap++;
				auditGaps.push({
					title: clip(text(gap.title), 120), kind: "task", from: q.key,
					purpose: clip(text(gap.purpose) || reasoning, 300),
					acceptance: clip(text(gap.acceptance) || `The ${q.subject} question no longer finds a gap.`, 300),
				});
				decisive.push(`[${q.key} ${q.subject}] ${reasoning}`);
			} else if (finding === "owner" && gap) {
				owner.push({ question: clip(text(gap.title), 300), why: clip(reasoning, 400), from: q.key });
			}
		}
	}

	// Open requirements this delivery was not asked about: not judged, never a gap.
	for (const r of input.requirements) {
		if (asked.has(r.id)) continue;
		count.not_in_scope++;
		notJudged.push(r.id);
	}

	// A requirement nobody could tell → "show evidence for R…"; many of them are one piece of work.
	const evidenceGaps: Gap[] = [];
	if (cannotTell.length > MERGE_CANNOT_TELL_ABOVE) {
		const ids = cannotTell.map((c) => c.id);
		evidenceGaps.push({
			title: clip(`Show evidence for ${ids.length} requirements: ${ids.join(", ")}`, 120), kind: "task", from: ids.join(", "),
			purpose: clip(`The materials neither show nor state that these requirements are satisfied: ${cannotTell.map((c) => `${c.id} (${c.missing || c.reasoning})`).join("; ")}`, 300),
			acceptance: "For each listed requirement: the evidence that it is satisfied, or the work that satisfies it.",
			serves: ids.slice(0, 16),
		});
	} else {
		for (const c of cannotTell) {
			evidenceGaps.push({
				title: clip(`Show evidence for ${c.id}${c.missing ? `: ${c.missing}` : ""}`, 120), kind: "task", from: c.id,
				purpose: clip(`The materials neither show nor state that ${c.id} is satisfied: ${c.reasoning}`, 300),
				acceptance: clip(`The evidence that ${c.id} is satisfied (${requirement.get(c.id)?.text ?? ""}), or the work that satisfies it.`, 300),
				serves: [c.id],
			});
		}
	}
	if (cannotTell.length > 0) decisive.push(`[no evidence for ${cannotTell.map((c) => c.id).join(", ")}] ${cannotTell[0].reasoning}`);

	// The expert's method findings first: they are what a ledger cannot see.
	let gaps = dedupeGaps([...auditGaps, ...notSatisfied, ...evidenceGaps]);

	// Owner-need: an open item only the owner can decide is not the agent's gap.
	for (const [key, items] of Object.entries(input.ownerRounds ?? {})) {
		const answer = byKey.get(key);
		if (!answer) {
			pending.push(key);
			continue;
		}
		if (answer.state !== "ok" || !answer.output) {
			failed.push({ question: key, error: answer.error ?? answer.state });
			findings.push({ question: key, subject: "who has to act", finding: answer.state === "timeout" ? "timeout" : "failed", reasoning: answer.error ?? "", type: "owner_need", ...(typeof answer.ms === "number" ? { ms: answer.ms } : {}) });
			continue;
		}
		const rows = Array.isArray(answer.output.items) ? answer.output.items.filter(isRecord) : [];
		for (const item of items) {
			const row = rows.find((r) => r.n === item.n);
			if (!row) continue;
			const gap = gaps.find((g) => g.from === item.from);
			if (!gap) continue;
			findings.push({ question: key, subject: gap.from, finding: text(row.who), reasoning: text(row.why), type: "owner_need", ...(typeof answer.ms === "number" ? { ms: answer.ms } : {}) });
			if (row.who === "owner") {
				gaps = gaps.filter((g) => g !== gap);
				owner.push({ question: clip(gap.title, 300), why: clip(text(row.why) || gap.purpose, 400), from: gap.from });
			}
		}
	}

	const more = Math.max(0, gaps.length - MAX_JUDGEMENT_GAPS);
	gaps = gaps.slice(0, MAX_JUDGEMENT_GAPS);
	const complete = failed.length === 0 && pending.length === 0;
	const verdict = count.usable === 0 ? undefined : gaps.length > 0 ? "continue" : owner.length > 0 ? "owner" : "done";

	const head = [
		`${count.requirement} requirement check${count.requirement === 1 ? "" : "s"} and ${count.audit} method audit${count.audit === 1 ? "" : "s"}, each asked as its own question:`,
		`${count.satisfied} satisfied, ${count.not_satisfied} not satisfied, ${count.cannot_tell} without evidence, ${count.owner} for the owner, ${count.not_in_scope} outside this delivery; ${count.auditGap} method gap${count.auditGap === 1 ? "" : "s"}.`,
		...(failed.length ? [`${failed.length} question${failed.length === 1 ? "" : "s"} got no answer (${failed.map((f) => f.question).slice(0, 8).join(", ")}).`] : []),
		...(pending.length ? [`${pending.length} still running (${pending.slice(0, 8).join(", ")}).`] : []),
		...(more ? [`${more} further gap${more === 1 ? "" : "s"} not listed.`] : []),
	].join(" ");
	let reasoning = head;
	// Owner obligations are preserved in the judgement itself regardless of the
	// overall verdict: a `continue` still carries every owner item, and the
	// reasoning names them instead of letting the gaps crowd them out.
	const ownerLines = owner.map((o) => `[owner: ${o.from}] ${o.why}`);
	const why = verdict === "owner" ? ownerLines : [...decisive, ...ownerLines];
	for (const line of why) {
		const piece = ` ${clip(line, 320)}`;
		if ([...reasoning].length + [...piece].length > 1500) break;
		reasoning += piece;
	}
	if (verdict === "done") reasoning += " No question found work the agent still has to do, and nothing waits for the owner.";

	const first = gaps[0];
	return {
		id: input.id, ...(verdict ? { verdict } : {}), gaps, owner, satisfied, unmet: unmet.slice(0, 32), notJudged, findings, failed, pending, reasoning, complete,
		...(first ? { next: clip(`${first.title} — done when: ${first.acceptance}`, 600) } : owner.length > 0 && verdict === "owner" ? { next: clip(`Ask the owner: ${owner[0].question}`, 600) } : {}),
		methodOk: count.auditGap === 0,
	};
}

/** Findings as stored on the verdict: bounded, the decisive ones first and longest. */
export function storedFindings(findings: readonly Finding[], max = 64): Finding[] {
	const weight = (f: Finding) => (["gap", "not_satisfied", "cannot_tell", "owner"].includes(f.finding) ? 0 : f.finding === "failed" || f.finding === "timeout" ? 1 : f.finding === "pending" ? 2 : 3);
	return [...findings].sort((a, b) => weight(a) - weight(b)).slice(0, max)
		.map((f) => ({ question: clip(f.question, 40), subject: clip(f.subject, 80), finding: clip(f.finding, 24), reasoning: clip(f.reasoning, weight(f) <= 1 ? 400 : 160),
			...(f.type ? { type: f.type } : {}), ...(f.ms !== undefined ? { ms: f.ms } : {}), ...(f.applicability ? { applicability: f.applicability } : {}) }));
}

/** The judgement in the shape `applyVerdict(state, "stop", …)` and the stop hook read. */
export function stopOutput(judgement: Judgement): Record<string, unknown> | undefined {
	if (!judgement.verdict) return undefined;
	return {
		verdict: judgement.verdict,
		reasoning: judgement.reasoning,
		complete: judgement.complete,
		provisional: !judgement.complete,
		methodOk: judgement.methodOk,
		satisfied: judgement.satisfied,
		unmet: judgement.unmet,
		gaps: judgement.gaps,
		// Every owner obligation, with its source, on every verdict: a
		// `continue` judgement still carries the owner items it found.
		decisions: judgement.owner.map((o) => ({ question: o.question, why: o.why, options: [], from: o.from })),
		...(judgement.next ? { next: judgement.next } : {}),
		findings: storedFindings(judgement.findings),
	};
}

/** The judgement in the shape `applyVerdict(state, "acceptance", …)` reads. */
export function acceptanceOutput(judgement: Judgement): Record<string, unknown> | undefined {
	if (!judgement.verdict) return undefined;
	const owner = judgement.owner[0];
	// A node is achieved only on a complete judgement: an unanswered question is not a pass.
	const complete = judgement.failed.length === 0 && judgement.pending.length === 0;
	return {
		achieved: judgement.verdict === "done" && complete,
		// Explicit completeness: consumers must never infer "complete"
		// from a missing flag (a failed/pending mandatory question is
		// provisional and must not verify or close anything).
		complete,
		provisional: !complete,
		method_ok: judgement.methodOk,
		methodOk: judgement.methodOk,
		reasoning: complete || judgement.verdict !== "done" ? judgement.reasoning : `${judgement.reasoning} Not closed: some questions got no answer.`,
		quotes: [],
		gaps: judgement.gaps,
		// Legacy single-owner field (first item) for older consumers, plus
		// every owner obligation with its source — never just the first.
		...(owner ? { owner: { question: owner.question, why: owner.why, options: [] } } : {}),
		...(judgement.owner.length > 0 ? { owners: judgement.owner.map((o) => ({ question: o.question, why: o.why, options: [], from: o.from })) } : {}),
		findings: storedFindings(judgement.findings),
	};
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

export interface JudgementHost {
	/** One model question. Must never reject. `queuedMs`: how long the question waited for a free slot. */
	ask(question: Question, signal: AbortSignal, info: { queuedMs: number }): Promise<JudgeResult>;
	now(): number;
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimer(timer: unknown): void;
}

export interface JudgementOptions {
	id: string;
	/** Calls in flight per tier at most. */
	parallel: { fast: number; deep: number };
	/**
	 * Run the first question of a tier alone, then fan out: every question of a
	 * judgement shares its documents as a prefix, and a provider only serves
	 * that prefix from cache once one call has computed it.
	 */
	warm?: boolean;
	/** Timeout of one question. */
	timeoutMs: number;
	signal: AbortSignal;
	group?: number;
	audits?: readonly string[];
	/** Ask the owner-need question over the gaps found (default true). */
	ownerNeed?: boolean;
	/** Final-check mode: no scope question; check every requirement. */
	exhaustive?: boolean;
	/**
	 * After this long, classify the gaps found so far instead of waiting for
	 * the last straggler: the synchronous stop check reads the aggregate at its
	 * own deadline, and wants the owner's items sorted out by then.
	 */
	ownerNeedAfterMs?: number;
}

export interface JudgementTiming {
	/** Wall-clock from start to the moment this was read (or to the end). */
	wallMs: number;
	calls: number;
	/** Most calls in flight at once. */
	parallel: number;
	spend: JudgeResult["spend"];
	models: string[];
}

export interface JudgementRun {
	id: string;
	questions: readonly Question[];
	/** Resolves when every question has finished. Never rejects. */
	done: Promise<Judgement>;
	/** The aggregate of what has finished so far. */
	snapshot(): Judgement;
	answers(): readonly Answer[];
	timing(): JudgementTiming;
}

function isAuditKey(from: string): boolean {
	return from.split(/,\s*/).some((key) => AUDITS.some((audit) => audit.id === key));
}

/** A pool: at most `limit` tasks in flight; with `warm`, the first one alone. */
function pool(limit: number, warm: boolean) {
	const waiting: (() => Promise<void>)[] = [];
	let running = 0;
	let warmed = !warm;
	let warming = false;
	const pump = () => {
		while (waiting.length > 0 && running < (warmed ? limit : warming ? 0 : 1)) {
			const task = waiting.shift() as () => Promise<void>;
			running++;
			if (!warmed) warming = true;
			void task().finally(() => {
				running--;
				if (!warmed) {
					warmed = true;
					warming = false;
				}
				pump();
			});
		}
	};
	return (task: () => Promise<void>) => {
		waiting.push(task);
		pump();
	};
}

export function startJudgement(delivery: Delivery, host: JudgementHost, options: JudgementOptions): JudgementRun {
	const started = host.now();
	const decomposition: DecomposeOptions = { judgement: options.id, ...(options.group !== undefined ? { group: options.group } : {}), ...(options.audits ? { audits: options.audits } : {}) };
	const scope = scopeOf(delivery, options.id, options.exhaustive === true);
	const auditQuestions = audits(delivery, decomposition);
	// Grows when the scope answer arrives: the requirement checks of a long ledger.
	const questions: Question[] = [...(scope ? [scope] : []), ...auditQuestions];
	const answers: Answer[] = [];
	const ownerRounds: Record<string, { n: number; from: string }[]> = {};
	const classified = new Set<string>();
	const limits = { fast: Math.max(1, Math.floor(options.parallel.fast)), deep: Math.max(1, Math.floor(options.parallel.deep)) };
	const pools = { fast: pool(limits.fast, options.warm === true), deep: pool(limits.deep, options.warm === true) };
	let inFlight = 0;
	let peak = 0;
	let ended: number | undefined;

	const snapshot = () => aggregate({ id: options.id, requirements: delivery.requirements, questions, answers, ownerRounds });

	const run = (question: Question): Promise<void> => new Promise<void>((resolve) => {
		const queued = host.now();
		pools[question.tier](async () => {
			const begun = host.now();
			const controller = new AbortController();
			let timedOut = false;
			const onAbort = () => controller.abort();
			if (options.signal.aborted) controller.abort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
			let timer: unknown;
			try {
				timer = host.setTimeout(() => {
					timedOut = true;
					controller.abort();
				}, Math.max(1, options.timeoutMs));
			} catch {
				timer = undefined;
			}
			inFlight++;
			peak = Math.max(peak, inFlight);
			let result: JudgeResult;
			try {
				// A cancelled judgement asks nothing more.
				result = options.signal.aborted
					? { dropped: [], error: "aborted", spend: { calls: 0, inputTokens: 0, outputTokens: 0 }, ms: 0 }
					: await host.ask(question, controller.signal, { queuedMs: begun - queued });
			} catch {
				result = { dropped: [], error: "judge failed", spend: { calls: 0, inputTokens: 0, outputTokens: 0 }, ms: host.now() - begun };
			} finally {
				inFlight--;
				options.signal.removeEventListener("abort", onAbort);
				try {
					if (timer !== undefined) host.clearTimer(timer);
				} catch {
					// Already fired.
				}
			}
			answers.push({
				key: question.key, type: question.type, subject: question.subject, tier: question.tier,
				state: result.output && !result.error ? "ok" : timedOut ? "timeout" : "failed",
				...(result.error ? { error: timedOut && result.error === "aborted" ? "timed out" : result.error } : {}),
				...(result.output ? { output: result.output } : {}),
				...(result.model ? { model: result.model } : {}),
				ms: result.ms, queuedMs: begun - queued, spend: result.spend,
				...(question.ids ? { ids: question.ids } : {}),
			});
			resolve();
		});
	});

	/** Ask who has to act for every gap not classified yet. */
	let round = 0;
	const classify = async (): Promise<void> => {
		if (options.ownerNeed === false || options.signal.aborted) return;
		// The evaluator's own findings stand: an audit already chose between "gap" and "owner".
		// Only gaps that come from requirement checks are sorted into the agent's and the owner's here.
		const open = snapshot().gaps.filter((gap) => !classified.has(gap.from) && !isAuditKey(gap.from));
		if (open.length === 0) return;
		const items = open.map((gap, i) => ({ n: i + 1, title: gap.title, purpose: gap.purpose, from: gap.from }));
		for (const item of items) classified.add(item.from);
		const question = ownerNeed(delivery, items, options.id, ++round);
		ownerRounds[question.key] = items.map((item) => ({ n: item.n, from: item.from }));
		await run(question);
	};

	const checks = (due: readonly DeliveryRequirement[]): Promise<void[]> => {
		const asked = requirementChecks(delivery, due, decomposition);
		questions.push(...asked);
		return Promise.all(asked.map(run));
	};

	const done = (async (): Promise<Judgement> => {
		// The scope question is the fast tier's first call: it warms the shared prefix and decides what is checked.
		const requirementsDone = scope
			? run(scope).then(() => {
				const answer = answers.find((a) => a.key === scope.key);
				const named = answer?.state === "ok" && Array.isArray(answer.output?.in_scope) ? (answer.output.in_scope as unknown[]).filter((id): id is string => typeof id === "string") : undefined;
				return checks(dueRequirements(delivery, { asked: true, ...(named ? { ids: named } : {}) }));
			})
			: checks(dueRequirements(delivery, { asked: false }, options.exhaustive === true));
		const stage1 = Promise.all([requirementsDone, ...auditQuestions.map(run)]);
		let early: Promise<void> | undefined;
		let timer: unknown;
		if (options.ownerNeedAfterMs !== undefined && options.ownerNeed !== false) {
			try {
				timer = host.setTimeout(() => {
					early = classify();
				}, Math.max(1, options.ownerNeedAfterMs));
			} catch {
				timer = undefined;
			}
		}
		await stage1;
		try {
			if (timer !== undefined) host.clearTimer(timer);
		} catch {
			// Already fired.
		}
		if (early) await early;
		await classify();
		ended = host.now();
		return snapshot();
	})().catch(() => snapshot());

	return {
		id: options.id,
		questions,
		done,
		snapshot,
		answers: () => answers,
		timing: () => ({
			wallMs: (ended ?? host.now()) - started,
			calls: answers.reduce((sum, a) => sum + a.spend.calls, 0),
			parallel: peak,
			spend: answers.reduce((sum, a) => ({ calls: sum.calls + a.spend.calls, inputTokens: sum.inputTokens + a.spend.inputTokens, outputTokens: sum.outputTokens + a.spend.outputTokens }), { calls: 0, inputTokens: 0, outputTokens: 0 }),
			models: [...new Set(answers.map((a) => a.model).filter((m): m is string => !!m))],
		}),
	};
}

/** A short random judgement id (`j` + 6 base-36 characters). */
export function judgementId(random: () => number = Math.random): string {
	let out = "j";
	for (let i = 0; i < 6; i++) out += Math.floor(random() * 36).toString(36);
	return out;
}
