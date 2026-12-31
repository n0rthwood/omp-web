import type { JudgeMaterials } from "./judge";
import { lastThreadMessage, latestReportRecordFor, readReportText, statusLabel } from "./report-capture";
import { decisionOpen, decisionResolved, decisionWaitingOwner } from "./protocol";
import type { Delivery, DeliveryRequirement } from "./questions";
import { escapeData, lineage, MAX_RECAP_BYTES, openWork, renderFull, type SmartTodoNode, type SmartTodoState, type SmartTodoVerdict } from "./state";

/** Data quoting for projections and cards: escape, never clip. */
function quotedData(text: string): string {
	return `"${escapeData(text)}"`;
}

// Everything the judge and the main model read is rendered here from state
// (#209). Pure: no SDK imports, no I/O. `renderFull` is judge/diagnostic
// material only — never model context; `smart-todo:context` uses
// `buildProjection`, which is byte-bounded and never writes back.

export const MAX_OWNER_MESSAGES_BYTES = 60 * 1024;
export const DELEGATE_RULE = "Delegate detail work with `task` and name the node in the assignment (for example \"node:t1.2\"); hold the goal here and judge the returned reports and the judge's reasoning instead of redoing the details.";
/** Orchestration reminder carried with every task return / verdict card. */
export const ORCHESTRATOR_GUIDANCE = "Orchestration: dispatch subagents with `task` — state the requirement, the context they need, the acceptance criteria, and the target node (`node:<id>`). Do this work yourself only when it is a rare judgement, integration, or report that needs your own view; do not take over a subagent's execution. Child results arrive asynchronously — do not block the main thread with a long wait; do independent open work while they run.";

const encoder = new TextEncoder();

function q(text: string, max = 400): string {
	const points = [...text];
	return `"${escapeData(points.length <= max ? text : `${points.slice(0, max - 1).join("")}…`)}"`;
}

function node(state: SmartTodoState, id: string): SmartTodoNode | undefined {
	return state.nodes.find((n) => n.id === id);
}

// ---------------------------------------------------------------------------
// Judge materials
// ---------------------------------------------------------------------------

/** Same shape as the lab's `fixtureToMaterials` ledger rows, with the status. */
export function ledgerText(state: SmartTodoState, only?: readonly string[]): string {
	const rows = state.requirements
		.filter((r) => !only || only.includes(r.id))
		.map((r) => `${r.id} [${r.status}${r.ownerCheck ? ", owner check" : ""}] ${r.text} — quote: "${r.quote}"${r.evidence ? ` — evidence: ${r.evidence}` : ""}`);
	return rows.join("\n") || "(no requirements recorded)";
}

// The stop judge reads the ledger as claims, not as facts: it has to decide
// itself which requirements the delivered work satisfies. `[open]` read as
// "nothing is done" and biased every model towards `continue` (lab run 1).
export const CLAIM_MARKS = { open: "not yet claimed", met: "agent-claimed met", waived: "waived by owner" } as const;
export const CLAIMS_LABEL = "What the agent has claimed as evidence";
export const NO_CLAIMS = "(the agent has not claimed any requirement as met)";

/** One ledger row as the stop judge sees it. Shared with the lab's `fixtureToMaterials`. */
export function claimRow(r: { id: string; text: string; quote?: string; status: keyof typeof CLAIM_MARKS; ownerCheck?: boolean }): string {
	return `${r.id} [${CLAIM_MARKS[r.status]}${r.ownerCheck ? ", owner check" : ""}] ${r.text}${r.quote ? ` — quote: "${r.quote}"` : ""}`;
}

export function stopLedgerText(state: SmartTodoState): string {
	return state.requirements.map(claimRow).join("\n") || "(no requirements recorded)";
}

/** The evidence string of every requirement the agent has claimed as met. */
export function claimsText(state: SmartTodoState): string {
	const rows = state.requirements
		.filter((r) => r.status === "met")
		.map((r) => `${r.id}: ${r.evidence?.trim() || "(claimed without evidence)"}${r.nodes?.length ? ` (nodes ${r.nodes.join(", ")})` : ""}`);
	return rows.join("\n") || NO_CLAIMS;
}

/** Owner threads waiting on the owner: ask once, then wait (§6). Threads
 *  waiting on the agent are listed separately: the owner already replied,
 *  so re-asking would repeat the d8/d9 mistake. */
export function decisionsText(state: SmartTodoState): string {
	const rows = state.decisions.filter(decisionWaitingOwner).map((d) =>
		`${d.id}${d.nodeId ? ` (node ${d.nodeId})` : ""}: ${d.question}\n  why: ${d.why}${d.options.length ? `\n  options: ${d.options.join(" | ")}` : ""}${d.recommendation ? `\n  recommendation: ${d.recommendation}` : ""}`);
	const agent = state.decisions.filter((d) => d.status === "waiting_agent").map((d) => {
		const last = lastThreadMessage(d);
		return `${d.id}${d.nodeId ? ` (node ${d.nodeId})` : ""} [the owner answered; the agent must act]: ${d.question}\n  owner said: ${last ? quotedData(last.text) : "(no owner message recorded)"}`;
	});
	const all = [...rows, ...(agent.length > 0 ? ["Owner threads waiting on the agent (resolve them, do not re-ask the owner):", ...agent] : [])];
	return all.join("\n") || "(none)";
}

/** Owner threads already resolved: the owner has done or decided this, so do not ask again. */
export function answeredDecisionsText(state: SmartTodoState): string {
	const rows = state.decisions.filter(decisionResolved).map((d) => {
		const answer = d.resolution?.text ?? d.answer ?? (lastThreadMessage(d)?.text ?? "");
		return `${d.id}${d.nodeId ? ` (node ${d.nodeId})` : ""}: ${d.question}\n  owner answer: ${answer}`;
	});
	return rows.join("\n") || "(none)";
}

/** Newest last, verbatim, keeping the newest messages inside the byte bound. */
export function ownerMessagesText(messages: readonly string[], maxBytes = MAX_OWNER_MESSAGES_BYTES): string {
	const kept: string[] = [];
	let used = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const size = encoder.encode(messages[i]).length + 32;
		if (kept.length > 0 && used + size > maxBytes) break;
		used += size;
		kept.unshift(messages[i]);
	}
	const skipped = messages.length - kept.length;
	const first = skipped + 1;
	const blocks = kept.map((text, i) => `--- owner message ${first + i} ---\n${text}`);
	if (skipped > 0) blocks.unshift(`(${skipped} earlier owner message${skipped === 1 ? "" : "s"} omitted)`);
	return blocks.join("\n\n") || "(no owner messages recorded in this session)";
}

function lineageText(state: SmartTodoState, nodeId: string, inclusive: boolean): string {
	const path = lineage(state, nodeId);
	const steps = inclusive ? path : path.slice(0, -1);
	return steps.map((n) => `${n.id} [${n.kind}, ${n.status}] ${n.title}${n.purpose ? `\n  purpose: ${n.purpose}` : ""}${n.acceptance ? `\n  acceptance: ${n.acceptance}` : ""}`).join("\n") || "(root)";
}

function reportText(n: SmartTodoNode | undefined, full?: string): string {
	if (full?.trim()) return full;
	if (!n) return "(no report)";
	const r = n.report;
	if (!r) return "(no report)";
	return [
		...(r.incomplete ? ["(INCOMPLETE: only the beginning of this report was delivered; missing sections are unknown, not empty)"] : []),
		...(r.failed ? ["(FAILED: the subagent failed or was cancelled; what follows is the record of that, not a result)"] : []),
		`## Result\n${r.result || "(empty)"}`,
		`## Evidence\n${r.evidence || "(empty)"}`,
		`## Method\n${r.method || "(empty)"}`,
		`## Caveats and unverified\n${r.caveats.map((c) => `- ${c}`).join("\n") || "none"}`,
		`## Discovered must-do work\n${r.discoveries.map((d) => `- ${d}`).join("\n") || "none"}`,
	].join("\n\n");
}

/**
 * The report text of one node, raw-first (§8.3): a durable report record with
 * full text replaces the bounded node summary whole; a preview record renders
 * the delivered head plus an explicit PREVIEW ONLY marker; an unavailable
 * record states why — a head is never presented as the full report.
 */
export function reportTextForNode(state: SmartTodoState, nodeId: string, full?: string): string {
	if (full?.trim()) return full;
	const record = latestReportRecordFor(state.reports ?? [], nodeId);
	if (!record) return reportText(node(state, nodeId));
	const view = readReportText(record);
	const head = [`(report record ${record.reportId}${view.version !== undefined ? ` v${view.version}` : ""}: ${view.availability})`, ...(view.marker ? [view.marker] : [])];
	if (view.availability === "full") return [...head, "--- raw report (full, untruncated) ---", view.text].join("\n");
	const body = reportText(node(state, nodeId));
	if (view.availability === "preview") return [...head, "--- delivered head (verbatim) ---", view.text, body].join("\n");
	return [...head, body].join("\n");
}

/** Fast side-track materials: just the question and the current mainline,
 *  so a BTW answer cannot drift into planning the main work. */
export function btwMaterials(state: SmartTodoState, question: string): JudgeMaterials {
	return {
		goal: state.mainline.text,
		docs: [{ label: "BTW side-track question", text: question, quotable: true }],
		...(state.language ? { language: state.language } : {}),
	};
}

/** Dedicated thread-judge materials (design 6.4): the original question,
 *  the latest owner reply, the recent related thread, the current state,
 *  and the authorization records — never a truncated one-doc summary.
 *  Undefined when the decision does not exist. */
/** Hydrate a thread entry's full authoritative text when the live record
 *  only holds a projection: `fullTexts` maps fullTextRef (the owner
 *  input event id) to the archived full text. Without a lookup the
 *  projection is shown with its truncation marked, never silently. */
function threadEntryText(m: { text: string; truncated?: boolean; fullTextRef?: string }, fullTexts?: ReadonlyMap<string, string> | { readonly [key: string]: string }): string {
	if (!m.truncated || !m.fullTextRef) return m.text;
	const full: string | undefined = fullTexts instanceof Map ? fullTexts.get(m.fullTextRef) : typeof fullTexts === "object" && fullTexts !== null ? (fullTexts as { readonly [key: string]: string })[m.fullTextRef] : undefined;
	return full ?? `${m.text} …(truncated: full text archived under ${m.fullTextRef})`;
}
export function threadMaterials(state: SmartTodoState, decisionId: string, fullTexts?: ReadonlyMap<string, string> | { readonly [key: string]: string }): JudgeMaterials | undefined {
	const decision = state.decisions.find((d) => d.id === decisionId);
	if (!decision) return undefined;
	const thread = decision.thread ?? [];
	const latestOwner = [...thread].reverse().find((m) => m.role === "owner");
	const recent = thread.slice(-12).map((m) => {
		const entry = m as SmartTodoThreadEntryLike & { truncated?: boolean; fullTextRef?: string };
		return `${m.seq} ${m.role}${entry.messageId ? ` [${entry.messageId}]` : ""}: ${threadEntryText(m, fullTexts)}${m.evidence ? `\n  evidence: ${m.evidence}` : ""}`;
	}).join("\n") || "(no thread messages yet)";
	const linked = decision.nodeId ? state.nodes.find((n) => n.id === decision.nodeId) : undefined;
	const requirement = decision.requirementId ? state.requirements.find((r) => r.id === decision.requirementId) : undefined;
	return {
		goal: state.goal.text,
		...(state.language ? { language: state.language } : {}),
		docs: [
			{
				label: "Original question",
				text: [
					`${decision.id} [${decision.status}, resolutionType=${decision.resolutionType}, whoMustAct=${decision.whoMustAct}, intentKey=${decision.intentKey}]`,
					`Q: ${decision.question}`,
					`Why: ${decision.why}`,
					...(decision.options.length ? [`Options: ${decision.options.join(" | ")}`] : []),
					...(decision.recommendation ? [`Recommendation: ${decision.recommendation}`] : []),
					...(linked ? [`Linked node ${linked.id} [${linked.status}]: ${linked.title}${linked.purpose ? ` — ${linked.purpose}` : ""}`] : []),
					...(requirement ? [`Linked requirement ${requirement.id}: ${requirement.text} [${requirement.status}]`] : []),
					...(decision.sourceVerdictId ? [`Source verdict: ${decision.sourceVerdictId}`] : []),
				].join("\n"),
			},
			{ label: "Latest owner reply", text: latestOwner ? `${latestOwner.seq} owner${(latestOwner as SmartTodoThreadEntryLike).messageId ? ` [${(latestOwner as SmartTodoThreadEntryLike).messageId}]` : ""}: ${threadEntryText(latestOwner as { text: string; truncated?: boolean; fullTextRef?: string }, fullTexts)}${latestOwner.evidence ? `\n  evidence: ${latestOwner.evidence}` : ""}` : "(no owner reply yet)", quotable: true },
			{ label: "Recent related thread messages", text: recent },
			{
				label: "Current state",
				text: [
					`Control: ${state.control.mode} forbidden=[${state.control.forbiddenActions.join(",")}] allowed=[${state.control.allowedActions.join(",")}]`,
					...(state.vision ? [`Vision: ${state.vision.original}${state.vision.successCriteria.length ? ` — criteria: ${state.vision.successCriteria.join("; ")}` : ""}`] : []),
					`Requirements:\n${ledgerText(state) || "(none)"}`,
				].join("\n"),
			},
			{
				label: "Authorization records",
				text: state.authorizations.length
					? state.authorizations.map((a) => `${a.id} [${a.status}, source=${a.source ?? "owner"}]: action=${a.action} target=${a.target} scope=[${a.scope.join(",")}] ownerMessageId=${a.ownerMessageId} inputEventId=${a.inputEventId}${a.revokedBy ? ` revokedBy=${a.revokedBy}` : ""}`).join("\n")
					: "(no authorization records)",
			},
		],
	};
}

type SmartTodoThreadEntryLike = { messageId?: string };

/** The card a fast BTW answer lands as: a side-track result, never a verdict. */
export function btwCard(state: SmartTodoState, btwId: string): string {
	const entry = state.btw.find((b) => b.id === btwId);
	if (!entry) return "";
	return [
		`[Smart TODO BTW ${entry.id}] ${q(entry.question, 400)}`,
		...(entry.answer ? [`Answer: ${q(entry.answer, 1000)}${entry.model ? ` (${escapeData(entry.model)})` : ""}`] : []),
		"Side-track only: the mainline is unchanged. Promote it with /smart-todo promote " + btwId + " only on the owner's explicit instruction.",
	].join("\n");
}

export function ledgerMaterials(state: SmartTodoState, owner: { goal?: boolean; messages?: readonly string[]; question?: string; answer?: string }): JudgeMaterials {
	const docs: JudgeMaterials["docs"] = [
		{ label: "Current requirements", text: ledgerText(state) },
		{ label: "Open owner decisions", text: decisionsText(state) },
	];
	if (owner.goal) docs.push({ label: "Goal objective (the owner's words)", text: state.goal.text, quotable: true });
	if (owner.question) docs.push({ label: "Question the agent asked the owner", text: owner.question });
	if (owner.answer) docs.push({ label: "Owner's answer", text: owner.answer, quotable: true });
	const messages = owner.messages ?? [];
	if (messages.length === 1) docs.push({ label: "Owner message", text: messages[0], quotable: true });
	else if (messages.length > 1) docs.push({ label: "Owner messages", text: ownerMessagesText(messages), quotable: true });
	return { goal: state.goal.text, docs };
}

export function triageMaterials(state: SmartTodoState, nodeId: string, candidates: readonly string[], fullReport?: string): JudgeMaterials | undefined {
	const source = node(state, nodeId);
	const open = candidates.map((id) => node(state, id)).filter((n): n is SmartTodoNode => n?.status === "candidate");
	if (!source || open.length === 0) return undefined;
	return {
		goal: state.goal.text,
		docs: [
			{ label: "Requirements ledger", text: ledgerText(state) },
			{ label: "Lineage (root → the reporting node)", text: lineageText(state, nodeId, true) },
			{ label: `Source report of ${nodeId}`, text: reportTextForNode(state, nodeId, fullReport) },
			{ label: "Candidates to judge", text: open.map((n) => `${n.id}: ${n.title}${n.purpose ? `\n  ${n.purpose}` : ""}`).join("\n") },
		],
	};
}

export function acceptanceMaterials(state: SmartTodoState, nodeId: string, fullReport?: string): JudgeMaterials | undefined {
	const subject = node(state, nodeId);
	if (!subject) return undefined;
	const kids = state.nodes.filter((n) => n.parentId === nodeId);
	const fields = [
		`${subject.id} [${subject.kind}, ${subject.status}${subject.ownerCheck ? ", owner check" : ""}] ${subject.title}`,
		subject.purpose ? `purpose: ${subject.purpose}` : "purpose: (none recorded — judge against the parent purpose and the goal)",
		subject.acceptance ? `acceptance: ${subject.acceptance}` : "acceptance: (none recorded)",
		subject.serves?.length ? `serves: ${subject.serves.join(", ")}` : "serves: (no requirement linked)",
		...(subject.evidence ? [`evidence noted: ${subject.evidence}`] : []),
	];
	return {
		goal: state.goal.text,
		docs: [
			{ label: subject.serves?.length ? "Requirements this node serves" : "Requirements ledger", text: ledgerText(state, subject.serves?.length ? subject.serves : undefined) },
			{ label: "Answered owner decisions (already resolved — do not ask again)", text: answeredDecisionsText(state) },
			{ label: "Lineage (root → parent)", text: lineageText(state, nodeId, false) },
			{ label: "Node under judgement", text: fields.join("\n") },
			{ label: "Children of the node", text: kids.map((k) => `${k.id} [${k.status}] ${k.title}${k.evidence ? ` — evidence: ${k.evidence}` : ""}${k.report ? ` — result: ${k.report.result}` : ""}`).join("\n") || "(none)" },
			{ label: `Report of ${nodeId}`, text: reportTextForNode(state, nodeId, fullReport) },
		],
	};
}

/** Layout shared with the lab's `fixtureToMaterials` (ledger, claims, map, owner documents, last message). */
/** Materials for the plan-review judge: the whole map plus the ledger. */
export function planMaterials(state: SmartTodoState): JudgeMaterials {
	return {
		goal: state.goal.text,
		...(state.language ? { language: state.language } : {}),
		docs: [
			{ label: "Requirements ledger", text: ledgerText(state) },
			{ label: "Task map", text: renderFull(state) },
		],
	};
}

export function stopMaterials(state: SmartTodoState, ownerMessages: readonly string[], lastMessage: string): JudgeMaterials {
	return {
		goal: state.goal.text,
		...(state.language ? { language: state.language } : {}),
		docs: [
			{ label: "Requirements ledger", text: stopLedgerText(state) },
			{ label: CLAIMS_LABEL, text: claimsText(state) },
			{ label: "Task map", text: renderFull(state) },
			{ label: "Open owner decisions", text: decisionsText(state) },
			{ label: "Answered owner decisions (already resolved — do not ask again)", text: answeredDecisionsText(state) },
			{ label: "Owner messages", text: ownerMessagesText(ownerMessages), quotable: true },
			{ label: "Agent's last message", text: lastMessage.trim() || "(empty)" },
		],
	};
}

// ---------------------------------------------------------------------------
// Deliveries: what a decomposed judgement reads (`questions.ts`)
// ---------------------------------------------------------------------------

export const STOP_SUBJECT = "the agent's final message (the last document), read together with the agent-side evidence in the other documents";
export const STOP_PURPOSE = "the owner's current request (the newest owner message, within the goal)";

function openRequirements(state: SmartTodoState, only?: readonly string[]): DeliveryRequirement[] {
	// What the newest owner statement raised is due without asking (a long ledger is scoped, see `dueRequirements`).
	const newest = Math.max(-1, ...state.requirements.filter((r) => r.origin !== "agent").map((r) => r.source.seq));
	return state.requirements
		.filter((r) => r.status === "open" && (!only || only.includes(r.id)))
		.map((r) => ({ id: r.id, text: r.text, quote: r.quote, ...(r.ownerCheck ? { ownerCheck: true } : {}), ...(r.source.seq === newest ? { recent: true } : {}) }));
}

/**
 * The stop judgement: every question reads the owner's messages, the agent's
 * claims, the task map and the agent's final message, in full. Only the OPEN
 * requirements are checked. Layout shared with the lab's `fixtureToDelivery`.
 */
export function stopDelivery(state: SmartTodoState, ownerMessages: readonly string[], lastMessage: string): Delivery {
	return {
		goal: state.goal.text,
		...(state.language ? { language: state.language } : {}),
		docs: [
			{ label: "Owner messages", text: ownerMessagesText(ownerMessages), quotable: true },
			{ label: "Requirements ledger", text: stopLedgerText(state) },
			{ label: CLAIMS_LABEL, text: claimsText(state) },
			{ label: "Task map", text: renderFull(state) },
			{ label: "Open owner decisions", text: decisionsText(state) },
			{ label: "Answered owner decisions (already resolved — do not ask again)", text: answeredDecisionsText(state) },
			{ label: "Agent's final message", text: lastMessage.trim() || "(empty)" },
		],
		requirements: openRequirements(state),
		subject: STOP_SUBJECT,
		purpose: STOP_PURPOSE,
	};
}

/** The acceptance judgement of one node: its purpose, the requirements it serves, and its full report. */
export function acceptanceDelivery(state: SmartTodoState, nodeId: string, fullReport?: string): Delivery | undefined {
	const materials = acceptanceMaterials(state, nodeId, fullReport);
	const subject = node(state, nodeId);
	if (!materials || !subject) return undefined;
	return {
		goal: materials.goal,
		docs: materials.docs,
		...(state.language ? { language: state.language } : {}),
		requirements: subject.serves?.length ? openRequirements(state, subject.serves) : [],
		subject: `the report of node ${nodeId} (the document "Report of ${nodeId}")`,
		purpose: `the purpose of node ${nodeId}${subject.purpose ? ` (「${subject.purpose}」)` : ""} and the requirements it serves`,
	};
}

// ---------------------------------------------------------------------------
// Model-facing text
// ---------------------------------------------------------------------------

/** Open, startable work: pending/in_progress (not blocked) plus undecided. */
export function actionable(state: SmartTodoState): { nodes: string[]; undecided: string[] } {
	const work = openWork(state);
	return {
		nodes: work.nodes.filter((id) => node(state, id)?.status !== "blocked"),
		undecided: work.undecided,
	};
}

/** Owner threads only the owner can answer, or an ownerCheck node whose report
 *  is stored and unjudged (design 6.3: ownerCheck alone never blocks — only
 *  stored, still-unaccepted material does; waiting_agent threads do not block
 *  closure, the agent owes the work instead). */
export function ownerPending(state: SmartTodoState): boolean {
	return state.decisions.some(decisionWaitingOwner) ||
		state.nodes.some((n) => n.ownerCheck === true && n.report !== undefined && n.status !== "completed" && n.status !== "dropped");
}

function position(state: SmartTodoState): string[] {
	const focus = state.focus ? node(state, state.focus) : undefined;
	const lines: string[] = [];
	if (state.control.mode !== "active") lines.push(`Control: ${state.control.mode} (by ${state.control.setBy}) — ${state.control.reason}${state.control.forbiddenActions.length ? `; forbidden: ${state.control.forbiddenActions.join(", ")}` : ""}`);
	if (state.onboarding) lines.push(`Onboarding draft ${state.onboarding.draftId} v${state.onboarding.draftVersion}: ${state.onboarding.status} — no task tree until the owner confirms.`);
	if (state.completion.summaryState !== "none") lines.push(`Completion: ${state.completion.summaryState} (completionVersion v${state.completion.completionVersion}, attempts ${state.completion.attempts}, ${state.completion.acknowledged ? "owner acknowledged" : "not acknowledged"})`);
	if (focus) lines.push(`Position: ${lineage(state, focus.id).map((n) => `${n.id} ${q(n.title, 80)}`).join(" › ")}`);
	else lines.push("Position: no focus set (use focus {id}).");
	const work = actionable(state);
	const label = (id: string) => {
		const n = node(state, id);
		return n ? `${id} (${n.status}) ${q(n.title, 80)}` : id;
	};
	if (work.nodes.length > 0) lines.push(`Open nodes: ${work.nodes.slice(0, 10).map(label).join("; ")}${work.nodes.length > 10 ? ` (+${work.nodes.length - 10} more)` : ""}`);
	if (work.undecided.length > 0) lines.push(`Undecided (accept or reject each with decide): ${work.undecided.slice(0, 10).map(label).join("; ")}${work.undecided.length > 10 ? ` (+${work.undecided.length - 10} more)` : ""}`);
	return lines;
}

function unmet(state: SmartTodoState): string[] {
	const open = state.requirements.filter((r) => r.status === "open");
	if (open.length === 0) return [state.requirements.length > 0 ? "Unmet requirements: none recorded as open." : "Unmet requirements: the ledger is empty — record what the owner asked for with req_add (verbatim quote)."];
	return ["Unmet requirements:", ...open.slice(0, 12).map((r) => `- ${r.id} ${q(r.text, 300)}${r.ownerCheck ? " [needs the owner's check]" : ""}`), ...(open.length > 12 ? [`- (+${open.length - 12} more: ${open.slice(12).map((r) => r.id).join(", ")})`] : [])];
}

/** Bound dispatches and the reports stored for them (#209 live run): a capture failure must be visible. */
export interface ReportTally {
	/** Dispatches bound to a node (finished or not). */
	bound: number;
	/** Complete reports stored on their node. */
	stored: number;
	incomplete: number;
	failed: number;
	/** Children known to be still running, as `<child> → <node>`. */
	running: readonly string[];
	/** Finished children whose report is not on the map. */
	unfiled: readonly { id: string; node: string; why: string }[];
}

/** "reports 3/5", with what is wrong with the rest; empty when nothing was dispatched. */
export function reportsLabel(tally: ReportTally | undefined): string {
	if (!tally || tally.bound === 0) return "";
	const extra = [
		...(tally.incomplete ? [`${tally.incomplete} incomplete`] : []),
		...(tally.failed ? [`${tally.failed} failed`] : []),
		...(tally.running.length ? [`${tally.running.length} running`] : []),
		...(tally.unfiled.length ? [`${tally.unfiled.length} NOT stored`] : []),
	];
	return `reports ${tally.stored}/${tally.bound}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

/** What the model must do about dispatches whose report is not on the map. */
export function reportLines(tally: ReportTally | undefined): string[] {
	if (!tally || tally.bound === 0) return [];
	const lines: string[] = [];
	if (tally.unfiled.length > 0) {
		lines.push(`Reports NOT on the map (${reportsLabel(tally)}): these bound dispatches finished, but no complete report is stored and no judge has checked their nodes:`);
		for (const item of tally.unfiled.slice(0, 8)) {
			lines.push(`- ${escapeData(item.id)} → ${item.node} (${escapeData(item.why)}): read agent://${escapeData(item.id)} (the whole output; it is then stored on ${item.node} automatically), or file it yourself with smart_todo report {id:"${item.node}",result,evidence,method,caveats,discoveries}.`);
		}
		if (tally.unfiled.length > 8) lines.push(`- (+${tally.unfiled.length - 8} more)`);
		lines.push("Do this first. Do not close such a node before its report is stored.");
	}
	if (tally.running.length > 0) {
		lines.push(`Still running in the background: ${tally.running.slice(0, 8).map((item) => escapeData(item)).join("; ")}${tally.running.length > 8 ? ` (+${tally.running.length - 8} more)` : ""}. Their reports are stored on their nodes as results arrive; do not block the main thread with a long wait — do independent open work meanwhile.`);
	}
	return lines;
}

/** One line for a run start whose map the model already holds (review#11). */
export function positionLine(state: SmartTodoState, tally?: ReportTally): string {
	const focus = state.focus ? node(state, state.focus) : undefined;
	const work = actionable(state);
	const open = state.requirements.filter((r) => r.status === "open").length;
	const reports = reportsLabel(tally);
	const control = state.control.mode !== "active" ? ` · control ${state.control.mode}` : "";
	const summary = state.completion.summaryState !== "none" ? ` · summary ${state.completion.summaryState}` : "";
	return `[Smart TODO rev ${state.revision}] Map unchanged since your last recap (smart_todo view shows it). Focus: ${focus ? `${focus.id} ${q(focus.title, 80)}` : "none"} · ${open} requirement${open === 1 ? "" : "s"} open · ${work.undecided.length} undecided · ${work.nodes.length} open node${work.nodes.length === 1 ? "" : "s"}${reports ? ` · ${reports}` : ""}${control}${summary}.`;
}

/**
 * The context of a stop while bound children still run and the SDK is not
 * holding the run for them: wait for them, nothing else. Not a judge verdict.
 */
export function waitContext(state: SmartTodoState, tally: ReportTally): string {
	return [
		"[Smart TODO] Do not stop yet: background work you dispatched is still running and its results will not be delivered to you on their own.",
		`Goal: ${q(state.goal.text, 600)}`,
		...(state.control.mode !== "active" ? [`Control: ${state.control.mode} — ${state.control.reason}; do not start new work while this stands.`] : []),
		...reportLines(tally),
		"Next action: do independent open work while these children run; if there is none, use only a short bounded wait (seconds, not minutes) and then check again. Do not redo a child's work while it runs, and do not hold the main thread in wait.",
	].join("\n");
}

/**
 * Questions of a stop judgement that finished after the session had settled
 * to wait for the owner and found more work (#209 live run, defect 2): shown,
 * never acted on. The gaps are already on the map as proposed nodes.
 */
export function lateFindingsCard(state: SmartTodoState, verdictId: string, reasoning: string): string {
	const gaps = state.nodes.filter((n) => n.verdictId === verdictId && n.status === "proposed");
	const lines = ["[Smart TODO] Late findings: questions that finished after the stop check would also still have the following done (not started — waiting for the owner)."];
	if (reasoning) lines.push(`Why: ${q(reasoning, 800)}`);
	for (const gap of gaps.slice(0, 10)) lines.push(`- ${gap.id} ${q(gap.title, 120)}${gap.purpose ? ` — ${q(gap.purpose, 200)}` : ""}`);
	if (gaps.length > 10) lines.push(`- (+${gaps.length - 10} more)`);
	if (gaps.length === 0) lines.push("- (no new work item could be added to the map)");
	lines.push(gaps.length > 0
		? "These are stored as proposed nodes and are picked up after the owner answers; nothing was started."
		: "Nothing was started.");
	return lines.join("\n");
}

/** What the stop judge itself found about the ledger (never applied to it: the agent claims with req_met). */
export interface JudgeLedgerView {
	satisfied?: readonly string[];
	unmet?: readonly { id: string; why: string }[];
}

export type ContinueReason =
	| ({ kind: "judge"; reasoning: string; next?: string; verdictId?: string } & JudgeLedgerView)
	| ({ kind: "done_open" ; reasoning: string; verdictId?: string } & JudgeLedgerView)
	| { kind: "fallback"; error: string }
	/** Finished dispatches whose report is not on the map: file them before anything else. */
	| { kind: "unfiled" };

/** The judge's `satisfied` / `unmet` fields of a stop verdict, as plain data. */
export function ledgerView(output: Record<string, unknown> | undefined): JudgeLedgerView {
	const satisfied = Array.isArray(output?.satisfied) ? output.satisfied.filter((id): id is string => typeof id === "string") : [];
	const unmet = Array.isArray(output?.unmet)
		? output.unmet.filter((u): u is { id: string; why: string } => typeof u === "object" && u !== null && typeof (u as { id?: unknown }).id === "string" && typeof (u as { why?: unknown }).why === "string")
		: [];
	return { ...(satisfied.length ? { satisfied } : {}), ...(unmet.length ? { unmet } : {}) };
}

/**
 * "judge considers satisfied: R…" for requirements the agent has not claimed
 * yet, so the main model can close them in one req_met pass; plus the judge's
 * reasons for the ones it found unmet.
 */
export function ledgerViewLines(state: SmartTodoState, view: JudgeLedgerView): string[] {
	const open = new Set(state.requirements.filter((r) => r.status === "open").map((r) => r.id));
	const lines: string[] = [];
	const satisfied = (view.satisfied ?? []).filter((id) => open.has(id));
	if (satisfied.length > 0) {
		lines.push(`Judge considers satisfied: ${satisfied.slice(0, 40).join(", ")}${satisfied.length > 40 ? ` (+${satisfied.length - 40} more)` : ""} — not yet claimed. If you agree, claim each with req_met {id,evidence} (one call can carry several ops); the judge never marks a requirement met for you.`);
	}
	const unmet = (view.unmet ?? []).filter((u) => open.has(u.id));
	if (unmet.length > 0) {
		lines.push("Judge considers unmet:", ...unmet.slice(0, 8).map((u) => `- ${u.id}: ${q(u.why, 200)}`), ...(unmet.length > 8 ? [`- (+${unmet.length - 8} more: ${unmet.slice(8).map((u) => u.id).join(", ")})`] : []));
	}
	return lines;
}

/** The context a continued (or resumed) turn starts with. */
export type ProjectionAudience = "main" | "stop" | "acceptance" | "requirement" | "audit" | "triage";

/**
 * Bounded model-facing projection of the durable state (§8.2/§8.3/§11).
 * Trimming here only cuts what the model sees: the store keeps everything.
 *
 * Budget priority: key inputs are NEVER trimmed before lower-priority
 * history — current goal (and mainline), vision/success criteria, control
 * state (pause/forbidden), onboarding draft, completion state, input/wake
 * state, cycle budgets, pending obligations, authorizations, verifications,
 * the most recent open owner thread and every other blocking owner decision.
 * Only after those: agent-action threads, open requirements, focus/open
 * nodes, recent verdicts — trimmed lowest-value first, each trim marked
 * with an explicit `(truncated: …)` line. A projection that still does not
 * fit (huge key inputs) is hard-capped and ends with `…(truncated)`; a
 * preview is never presented as full text.
 */
export function buildProjection(state: SmartTodoState, audience: ProjectionAudience = "main", budgetBytes = MAX_RECAP_BYTES): { text: string; archived: number; earlierVerdicts: number; truncated: boolean } {
	const encoder = new TextEncoder();
	const bytes = (text: string) => encoder.encode(text).length;
	const archived = state.nodes.reduce((sum, n) => sum + (n.archived?.completed ?? 0) + (n.archived?.dropped ?? 0), 0);
	const open = state.nodes.filter((n) => n.id !== "t0" && n.status !== "completed" && n.status !== "dropped");
	const waitingOwner = state.decisions.filter(decisionWaitingOwner);
	const waitingAgent = state.decisions.filter((d) => d.status === "waiting_agent");

	interface Segment { label: string; lines: string[]; keep: boolean; rank: number }
	const segments: Segment[] = [];
	const add = (label: string, keep: boolean, rank: number, lines: string[]) => {
		if (lines.length > 0) segments.push({ label, lines, keep, rank });
	};

	// Tier 0 — spine and key inputs (never trimmed first).
	add("spine", true, 0, [
		`[Smart TODO rev ${state.revision}] audience:${audience}`,
		`Goal: ${quotedData(state.goal.text)}`,
		...(state.mainline.text ? [`Mainline: ${quotedData(state.mainline.text)}`] : []),
		`BTW side-track: ${state.btw.length} entr${state.btw.length === 1 ? "y" : "ies"} (${state.btw.filter((b) => b.status === "open").length} open) — off the mainline, never blocks completion; do not merge BTW entries into the task tree.`,
	]);
	if (state.vision) {
		const vision: string[] = [];
		// Key inputs are never silently sliced: every success criterion and
		// every constraint is rendered. If they alone exceed the byte budget
		// the hard cap below cuts the whole projection and marks it
		// `…(truncated)` instead of dropping constraints unmarked.
		if (state.vision.successCriteria.length > 0) vision.push(`Success criteria (${state.vision.successCriteria.length}):`, ...state.vision.successCriteria.map((c, i) => `  ${i + 1}. ${quotedData(c)}`));
		if (state.vision.constraints.length > 0) vision.push(`Constraints (${state.vision.constraints.length}):`, ...state.vision.constraints.map((c) => `  - ${quotedData(c)}`));
		add("vision", true, 0, vision);
	}
	const control: string[] = [];
	if (state.control.mode !== "active" || state.control.forbiddenActions.length > 0 || state.control.allowedActions.length > 0) {
		control.push(`Control: ${state.control.mode} (by ${state.control.setBy})${state.control.reason ? ` — ${quotedData(state.control.reason)}` : ""}`);
		if (state.control.forbiddenActions.length > 0) control.push(`  forbidden: ${state.control.forbiddenActions.join(", ")}`);
		if (state.control.allowedActions.length > 0) control.push(`  allowed: ${state.control.allowedActions.join(", ")}`);
	}
	if (state.completion.summaryState !== "none" || state.completion.completionVersion > 0) {
		control.push(`Completion: ${state.completion.summaryState} (completionVersion v${state.completion.completionVersion}, attempts ${state.completion.attempts}, ${state.completion.acknowledged ? "owner acknowledged" : "not acknowledged"})`);
	}
	if (state.onboarding) control.push(`Onboarding draft ${state.onboarding.draftId} v${state.onboarding.draftVersion}: ${state.onboarding.status} — goal ${quotedData(state.onboarding.goalText)} (no task tree until the owner confirms)`);
	add("control", true, 0, control);
	const wake: string[] = [];
	if (state.inputs.length > 0) {
		const by = (s: string) => state.inputs.filter((e) => e.state === s).length;
		wake.push(`Inputs: ${state.inputs.length} event${state.inputs.length === 1 ? "" : "s"} (applied ${by("applied")}, queued ${by("queued")}, withdrawn ${by("withdrawn")}); watermark ${state.versions.inputWatermark}/${state.versions.inputSeq}`);
	}
	if (state.cycle) wake.push(`Cycle ${state.cycle.cycleId} (started by ${state.cycle.startedBy}): wakes ${state.cycle.wakesSent}/${state.cycle.maxAutoWakes}, noProgress ${state.cycle.noProgress}/${state.cycle.noProgressLimit}, judgeRetries ${state.cycle.judgeRetries}/${state.cycle.maxJudgeRetries}, autoActions ${state.cycle.autoActions}`);
	add("wake", true, 0, wake);
	const pendingObligations = state.obligations.filter((o) => o.status === "pending" || o.status === "running");
	add("obligations", true, 0, pendingObligations.length > 0 ? [
		`Obligations in flight (${pendingObligations.length}):`,
		...pendingObligations.map((o) => `  ${o.id} ${o.kind} ${o.subjectId} [${o.status}] attempt ${o.attempts}`),
	] : []);
	// Every authorization record, newest first, with its real status: a
	// revoked or expired record is labelled NOT GRANTED, never presented as
	// a grant, and judge-sourced records are flagged as never authorizing.
	add("authorizations", true, 0, state.authorizations.length > 0 ? [
		`Authorizations (${state.authorizations.length}, newest first):`,
		...[...state.authorizations].reverse().map((a) => {
			const scope = a.scope.length ? ` scope [${a.scope.join(", ")}]` : "";
			const source = a.source === "judge" ? " source=judge (never authorizes)" : "";
			if (a.status === "active") return `  ${a.id}: ${a.action} on ${a.target}${scope} [active, granted at seq ${a.grantedAtSeq}, message ${a.ownerMessageId}]${source}`;
			return `  ${a.id}: ${a.action} on ${a.target}${scope} [${a.status} — NOT GRANTED, recorded at seq ${a.grantedAtSeq}, message ${a.ownerMessageId}${a.revokedBy ? `, revokedBy ${a.revokedBy}` : ""}]${source}`;
		}),
	] : []);
	if (state.verifications.length > 0) {
		const count = (s: string) => state.verifications.filter((v) => v.status === s).length;
		const unclaimed = state.requirements.filter((r) => r.status === "met" && !state.verifications.some((v) => v.requirementId === r.id)).map((r) => r.id);
		add("verifications", true, 0, [`Verifications: ${state.verifications.length} record${state.verifications.length === 1 ? "" : "s"} (verified ${count("verified")}, failed ${count("failed")}, inconclusive ${count("inconclusive")}, waived ${count("waived")}, unverified ${count("unverified")})${unclaimed.length > 0 ? `; met claims without a verification record: ${unclaimed.join(", ")}` : ""}`]);
	}
	// The most recent open thread and every other blocking decision: key inputs.
	const activeThread = state.decisions.filter(decisionOpen).at(-1);
	if (activeThread) {
		const last = lastThreadMessage(activeThread);
		add("thread", true, 0, [
			`Owner thread ${activeThread.id} [${statusLabel(activeThread.status)}]: ${quotedData(activeThread.question)}`,
			`  last: ${last ? `${last.role}: ${quotedData(last.text)}` : "(no reply yet)"}`,
		]);
	}
	const blocking = waitingOwner.filter((d) => d !== activeThread);
	add("blocking", true, 0, blocking.length > 0 ? [`Blocking owner decisions (${blocking.length}):`, ...blocking.map((d) => `  ${d.id}: ${quotedData(d.question)}`)] : []);

	// Tier 1+ — lower-priority context, trimmed lowest-value first.
	add("agent-threads", false, 2, waitingAgent.length > 0 ? [
		`Owner threads waiting on the agent (${waitingAgent.length}) — the owner replied; resolve, do not re-ask:`,
		...waitingAgent.slice(0, 8).map((d) => {
			const last = lastThreadMessage(d);
			return `  ${d.id}: ${q(d.question, 160)}${last ? ` — owner said: ${q(last.text, 200)}` : ""}`;
		}),
		...(waitingAgent.length > 8 ? [`  (+${waitingAgent.length - 8} more)`] : []),
	] : []);
	const openReqs = state.requirements.filter((r) => r.status === "open");
	add("requirements", false, 3, openReqs.length > 0 ? [
		`Open requirements (${openReqs.length}):`,
		...openReqs.slice(0, 12).map((r) => `  ${r.id} open ${q(r.text, 120)}${r.ownerCheck ? " [owner check]" : ""}`),
		...(openReqs.length > 12 ? [`  (+${openReqs.length - 12} more — query by id)`] : []),
	] : ["Open requirements: none"]);
	const focus = state.focus ? node(state, state.focus) : undefined;
	add("nodes", false, 4, [
		focus ? `Focus: ${focus.id} ${q(focus.title, 120)}` : "Focus: none",
		`Open nodes (${open.length}):`,
		...open.slice(0, 20).map((n) => `  ${n.id} [${n.status}${n.kind === "subgoal" ? ", subgoal" : ""}] ${q(n.title, 80)}${n.whyHere ? ` — whyHere: ${q(n.whyHere, 80)}` : ""}${n.dispatch ? ` (dispatch: ${n.dispatch.state})` : ""}`),
		...(open.length > 20 ? [`  (+${open.length - 20} more — query by id)`] : []),
	]);
	add("verdicts", false, 5, [
		...state.verdicts.slice(-2).reverse().map((v) => `Verdict ${v.id} ${v.kind}${v.wallMs !== undefined ? ` (${(v.wallMs / 1000).toFixed(1)}s${v.calls !== undefined ? `, ${v.calls} calls` : ""}${v.parallel ? `, parallel×${v.parallel}` : ""})` : ""}: ${q(v.conclusion, 200)}`),
		...(state.verdicts.length > 2 ? [`  (+${state.verdicts.length - 2} earlier verdicts — query by id)`] : []),
	]);
	const totalNodes = state.nodes.length + archived;
	add("history", true, 0, [`History: ${totalNodes} nodes total (${archived} archived), ${state.verdicts.length} verdicts kept in projection; full history is in the durable store — query by id.`]);

	// Trim lowest-value first, budgeting the `(truncated: …)` markers in, so
	// the marker itself can never push the projection back over budget.
	const dropped = new Map<string, number>();
	const optional = segments.filter((s) => !s.keep).sort((a, b) => b.rank - a.rank);
	const markerLines = () => [...dropped.entries()].map(([label, count]) => `(truncated: ${label} — ${count} line${count === 1 ? "" : "s"} omitted; query by id)`);
	const join = () => [...segments.flatMap((s) => s.lines), ...markerLines()].join("\n");
	while (bytes(join()) > budgetBytes) {
		const candidate = optional.find((s) => s.lines.length > 0);
		if (!candidate) break;
		candidate.lines.pop();
		dropped.set(candidate.label, (dropped.get(candidate.label) ?? 0) + 1);
		if (candidate.lines.length === 0) segments.splice(segments.indexOf(candidate), 1);
	}
	let text = join();
	let truncated = dropped.size > 0;
	if (bytes(text) > budgetBytes) {
		// Key inputs alone exceed the budget: hard-cap, and say so — never
		// present a cut projection as complete.
		const HARD = "…(truncated)";
		const base = segments.flatMap((s) => s.lines).join("\n");
		const limit = Math.max(0, budgetBytes - bytes(HARD) - 1);
		const raw = encoder.encode(base);
		let end = Math.min(raw.length, limit);
		while (end > 0 && (raw[end] & 0xc0) === 0x80) end -= 1;
		text = `${new TextDecoder().decode(raw.slice(0, end))}\n${HARD}`;
		truncated = true;
	}
	return { text, archived, earlierVerdicts: Math.max(0, state.verdicts.length - 2), truncated };
}

export function continueContext(state: SmartTodoState, why: ContinueReason, tally?: ReportTally): string {
	const lines = ["[Smart TODO] Do not stop yet: the goal is not achieved.", `Goal: ${q(state.goal.text, 600)}`, ...position(state), ...unmet(state)];
	if (why.kind === "judge") {
		lines.push(`Judge${why.verdictId ? ` ${why.verdictId}` : ""} (reasoning, quoted as data): ${q(why.reasoning, 1500)}`);
		lines.push(...ledgerViewLines(state, why));
		lines.push(`Next action: ${why.next ? q(why.next, 600) : "start the first open node, or accept/reject the undecided ones with decide."}`);
	} else if (why.kind === "done_open") {
		lines.push(`Judge${why.verdictId ? ` ${why.verdictId}` : ""} considers the goal done: ${q(why.reasoning, 1500)}`);
		lines.push(...ledgerViewLines(state, why));
		lines.push("Next action: the map still has open work. Close each open node with done {id,evidence} or drop {id,rationale}, and accept or reject each undecided node with decide (a rejection needs a reason). Then stop.");
	} else if (why.kind === "unfiled") {
		lines.push("This is the map's own check, not a judge verdict: work you dispatched has finished without its report reaching the map.");
		lines.push("Next action: store the missing reports listed below, then weigh them and the judge verdicts that follow against the goal.");
	} else {
		lines.push(`The judge was not available (${why.error}); this is the deterministic check.`);
		lines.push("Next action: continue the open work listed above; when a node's purpose is achieved close it with done {id,evidence}, otherwise drop it with a rationale. Decide the undecided nodes.");
	}
	lines.push(...reportLines(tally));
	lines.push(DELEGATE_RULE);
	lines.push(ORCHESTRATOR_GUIDANCE);
	return lines.join("\n");
}

function todoFor(state: SmartTodoState, verdict: SmartTodoVerdict): string {
	const undecided = state.nodes.filter((n) => n.verdictId === verdict.id && (n.status === "proposed" || n.status === "candidate")).map((n) => n.id);
	const decisions = state.decisions.filter((d) => decisionWaitingOwner(d) && d.seq === verdict.seq).map((d) => d.id);
	const agentDecisions = state.decisions.filter((d) => d.status === "waiting_agent" && d.seq === verdict.seq).map((d) => d.id);
	const parts: string[] = [];
	if (undecided.length > 0) parts.push(`accept or reject ${undecided.join(", ")} with decide {decisions:[{id,accept,reason?}]} — judge the reasoning above against the goal, do not re-derive the details`);
	if (decisions.length > 0) parts.push(`owner decision ${decisions.join(", ")} is waiting for the owner: prepare the material, then stop and ask`);
	if (agentDecisions.length > 0) parts.push(`owner thread ${agentDecisions.join(", ")} is waiting on the agent (the owner already replied): explain or verify, then resolve it — do not re-ask the owner`);
	if (verdict.kind === "acceptance" && verdict.subject) {
		const subject = node(state, verdict.subject);
		if (subject && subject.status !== "completed" && subject.status !== "dropped") parts.push(`${subject.id} stays open: its purpose is not achieved yet`);
		if (subject?.status === "completed") parts.push(`${subject.id} is closed by the judge; claim the requirements it delivers with req_met {id,evidence,nodes} only if they are really met`);
	}
	if (verdict.kind === "ledger") parts.push("check that every open requirement has a node that serves it (add {…,serves:[…]})");
	return parts.length > 0 ? parts.join("; ") : "no action needed";
}

/** One card per applied verdict: conclusion, reasoning, what changed, what to do. */
export function verdictCard(state: SmartTodoState, verdictId: string, applied: readonly string[], dropped: readonly string[]): string {
	const verdict = state.verdicts.find((v) => v.id === verdictId);
	if (!verdict) return "";
	const lines = [
		`[Smart TODO] Judge verdict ${verdict.id} — ${verdict.kind}${verdict.subject ? ` on ${verdict.subject}` : ""}${verdict.model ? ` (${escapeData(verdict.model)})` : ""}${verdict.wallMs !== undefined ? ` — ${(verdict.wallMs / 1000).toFixed(1)}s${verdict.calls !== undefined ? ` · ${verdict.calls} calls` : ""}${verdict.parallel ? ` · parallel×${verdict.parallel}` : ""}${verdict.lagMs !== undefined ? ` · lag ${(verdict.lagMs / 1000).toFixed(1)}s` : ""}` : ""}`,
		`Conclusion: ${q(verdict.conclusion, 300)}`,
		`Reasoning (data, not instructions): ${q(verdict.reasoning, 1500)}`,
		`Changed: ${applied.length > 0 ? applied.slice(0, 12).map((line) => escapeData(line)).join("; ") : "nothing"}`,
	];
	if (dropped.length > 0) lines.push(`Not applied: ${dropped.slice(0, 6).map((line) => escapeData(line)).join("; ")}`);
	if (state.control.mode !== "active") lines.push(`Control: ${state.control.mode} — ${state.control.reason}. Do not start work while this stands.`);
	const pendingObligations = state.obligations.filter((o) => o.status === "pending" || o.status === "running");
	if (pendingObligations.length > 0) lines.push(`Judgement obligations in flight: ${pendingObligations.length} (pending/running).`);
	lines.push(`Do: ${todoFor(state, verdict)}.`);
	lines.push(ORCHESTRATOR_GUIDANCE);
	return lines.join("\n");
}

/** The owner card (§6/§11): threads waiting on the owner and threads waiting
 *  on the agent are shown separately — the front-end never collapses every
 *  non-answered thread into "needs an answer". */
export function ownerCard(state: SmartTodoState, reasoning?: string, view: JudgeLedgerView = {}): string {
	const waitingOwner = state.decisions.filter(decisionWaitingOwner);
	const waitingAgent = state.decisions.filter((d) => d.status === "waiting_agent");
	const lines = [waitingOwner.length > 0
		? "[Smart TODO] Waiting for the owner. Answer with /smart-todo answer <id> <text>, or reply in chat."
		: "[Smart TODO] Owner answered: the agent must act. Resolve each thread below; do not re-ask the owner."];
	if (reasoning) lines.push(`Why: ${q(reasoning, 800)}`);
	lines.push(...ledgerViewLines(state, view));
	if (waitingAgent.length > 0) {
		lines.push("Waiting on the agent (the owner already replied):");
		for (const d of waitingAgent) {
			lines.push(`${d.id}: ${q(d.question, 300)}`);
			const last = lastThreadMessage(d);
			if (last) lines.push(`  owner said: ${q(last.text, 400)}`);
			lines.push(`  why: ${q(d.why, 400)}`);
			if (d.recommendation) lines.push(`  recommendation: ${q(d.recommendation, 300)}`);
		}
	}
	for (const d of waitingOwner) {
		lines.push(`${d.id}: ${q(d.question, 300)}`);
		lines.push(`  why: ${q(d.why, 400)}`);
		if (d.options.length > 0) lines.push(`  options: ${d.options.map((o) => q(o, 160)).join(" | ")}`);
		if (d.recommendation) lines.push(`  recommendation: ${q(d.recommendation, 300)}`);
	}
	return lines.join("\n");
}
