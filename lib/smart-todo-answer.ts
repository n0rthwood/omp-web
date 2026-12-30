// Smart TODO v2 (design §6 / Appendix A.5): validation helpers for
// POST /api/sessions/[id]/smart-todo/answer. Kept outside the Next.js
// route module because a route file may only export its HTTP handlers
// and segment config.
//
// An answer is an owner message appended to a decision's thread, not a
// direct "answered" write: only `waiting_owner` decisions are answerable
// (`waiting_agent` is mid-judge/agent-work, `resolved` is closed), the
// request carries a stable `inputEventId` for idempotent re-delivery and
// an `expectedThreadSeq` the authoritative reducer compares atomically
// (stale seq → 409). The host forwards the owner source identity so the
// reducer records which owner input produced the thread message.

export class SmartTodoAnswerValidationError extends Error {
	constructor(message: string, public readonly status: number) {
		super(message);
		this.name = "SmartTodoAnswerValidationError";
	}
}

export interface SmartTodoAnswerBody {
	decisionId: string;
	answer: string;
	/** Stable owner-input identity; duplicate deliveries return the
	 *  originally committed thread message instead of appending again. */
	inputEventId: string;
	/** Last thread seq the client saw; a mismatch is a 409 conflict. */
	expectedThreadSeq?: number;
	/** Owner source message id recorded on the thread message; defaults
	 *  to `inputEventId` when the caller does not supply one. */
	ownerMessageId?: string;
	branchId?: string;
	goalId?: string;
}

function tokenField(value: unknown, name: string, maxLength: number): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new SmartTodoAnswerValidationError(`${name} must be a non-empty string`, 400);
	}
	const trimmed = value.trim();
	if (/\s/.test(trimmed)) {
		throw new SmartTodoAnswerValidationError(`${name} must be a single token`, 400);
	}
	if (trimmed.length > maxLength) {
		throw new SmartTodoAnswerValidationError(`${name} must be at most ${maxLength} characters`, 400);
	}
	return trimmed;
}

export function parseSmartTodoAnswerBody(body: unknown): SmartTodoAnswerBody {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new SmartTodoAnswerValidationError("Request body must be a JSON object", 400);
	}
	const raw = body as Record<string, unknown>;
	const decisionId = tokenField(raw.decisionId, "decisionId", 64);
	if (typeof raw.answer !== "string" || !raw.answer.trim()) {
		throw new SmartTodoAnswerValidationError("answer must be a non-empty string", 400);
	}
	const answer = raw.answer.trim();
	if (answer.length > 10000) {
		throw new SmartTodoAnswerValidationError("answer must be at most 10000 characters", 400);
	}
	const inputEventId = tokenField(raw.inputEventId, "inputEventId", 200);
	const parsed: SmartTodoAnswerBody = { decisionId, answer, inputEventId };
	if (raw.expectedThreadSeq !== undefined) {
		if (typeof raw.expectedThreadSeq !== "number" || !Number.isInteger(raw.expectedThreadSeq) || raw.expectedThreadSeq < 0) {
			throw new SmartTodoAnswerValidationError("expectedThreadSeq must be a non-negative integer", 400);
		}
		parsed.expectedThreadSeq = raw.expectedThreadSeq;
	}
	if (raw.ownerMessageId !== undefined) parsed.ownerMessageId = tokenField(raw.ownerMessageId, "ownerMessageId", 200);
	if (raw.branchId !== undefined) parsed.branchId = tokenField(raw.branchId, "branchId", 200);
	if (raw.goalId !== undefined) parsed.goalId = tokenField(raw.goalId, "goalId", 200);
	return parsed;
}

/** The decision in the newest journal state, or null when there is no
 *  Smart TODO state / no such decision. */
export function findSmartTodoDecision(
	state: unknown,
	decisionId: string,
): Record<string, unknown> | null {
	if (typeof state !== "object" || state === null || Array.isArray(state)) return null;
	if (!("decisions" in state)) return null;
	const decisions: unknown = state.decisions;
	if (!Array.isArray(decisions)) return null;
	const found = decisions.find(
		(d): d is Record<string, unknown> =>
			typeof d === "object" && d !== null && !Array.isArray(d) && "id" in d && d.id === decisionId,
	);
	return found ?? null;
}

export type SmartTodoDecisionStatus =
	| "waiting_owner"
	| "waiting_agent"
	| "resolved"
	| "open"
	| "answered"
	| "unknown";

/** v3 thread statuses, plus the legacy v1/v2 `open`/`answered` spellings
 *  (a raw v2 journal has not been migrated by the plugin yet). */
export function decisionStatus(decision: Record<string, unknown>): SmartTodoDecisionStatus {
	const status = decision.status;
	return status === "waiting_owner" || status === "waiting_agent" || status === "resolved"
		|| status === "open" || status === "answered" ? status : "unknown";
}

/** Only a decision waiting on the owner (or its legacy `open` spelling)
 *  accepts a new answer. `waiting_agent` is mid-judgement and `resolved`
 *  (or legacy `answered`) is closed: both are 409s, never re-answered. */
export function isAnswerableDecision(decision: Record<string, unknown>): boolean {
	const status = decisionStatus(decision);
	return status === "waiting_owner" || status === "open";
}

export function threadMessages(decision: Record<string, unknown>): Record<string, unknown>[] {
	return Array.isArray(decision.thread)
		? decision.thread.filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null && !Array.isArray(m))
		: [];
}

/** The last committed thread seq the client should have seen (0 when the
 *  thread is empty or the snapshot predates threads). */
export function decisionThreadSeq(decision: Record<string, unknown>): number {
	let max = 0;
	for (const message of threadMessages(decision)) {
		if (typeof message.seq === "number" && Number.isFinite(message.seq) && message.seq > max) max = Math.floor(message.seq);
	}
	return max;
}

export function threadMessageIdFor(decisionId: string, seq: number): string {
	return `${decisionId}:${seq}`;
}

/** The thread message previously committed for this owner input, matched
 *  by the owner source identity recorded as thread `evidence` (the
 *  reducer stores `ownerMessageId` there). Null when not yet committed. */
export function findCommittedAnswer(
	decision: Record<string, unknown>,
	inputEventId: string,
	ownerMessageId?: string,
): { threadMessageId: string; threadMessageSeq: number; text: string } | null {
	const keys = new Set([inputEventId, ...(ownerMessageId ? [ownerMessageId] : [])]);
	for (const message of threadMessages(decision)) {
		if (typeof message.evidence === "string" && keys.has(message.evidence)
			&& typeof message.seq === "number" && Number.isFinite(message.seq)) {
			return {
				threadMessageId: threadMessageIdFor(String(decision.id ?? ""), Math.floor(message.seq)),
				threadMessageSeq: Math.floor(message.seq),
				text: typeof message.text === "string" ? message.text : "",
			};
		}
	}
	return null;
}

/** The v3 thread version counter, when the snapshot carries one. */
export function stateThreadVersion(state: unknown): number | undefined {
	if (typeof state !== "object" || state === null || Array.isArray(state)) return undefined;
	const versions = (state as Record<string, unknown>).versions;
	if (typeof versions !== "object" || versions === null || Array.isArray(versions)) return undefined;
	const value = (versions as Record<string, unknown>).threadVersion;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}
