import { NextResponse } from "next/server";
import { getRpcSession, startRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";
import { readNewestSmartTodo } from "@/lib/smart-todo-journal";
import { requireVisibleSession } from "@/lib/web-session-guard";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { parseCookieValue } from "@/lib/web-auth-context";
import { parseUiLocale, UI_LOCALE_COOKIE } from "@/lib/i18n/types";
import {
	decisionStatus, decisionThreadSeq, findCommittedAnswer, findSmartTodoDecision, isAnswerableDecision,
	parseSmartTodoAnswerBody, requireAnswerScope, SmartTodoAnswerValidationError, stateScope, stateThreadVersion,
} from "@/lib/smart-todo-answer";
import type { SmartTodoAnswerBody } from "@/lib/smart-todo-answer";

// Smart TODO v2 owner-thread answers (design §6 / Appendix A.5). An
// answer is appended to a decision's thread, never a direct "answered"
// write: only `waiting_owner` decisions are answerable (`waiting_agent` /
// `resolved` are 409s), a re-delivered `inputEventId` returns the
// originally committed thread message without a duplicate append, and a
// stale `expectedThreadSeq` is a 409 conflict. Shape errors are 400s,
// unknown decisions 404, and success reports the committed thread
// message id and thread version. The session host then broadcasts
// `smart-todo:state-changed` so panels refetch at once.

export async function POST(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	if (!isApiRequestAllowed(req)) {
		return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
	}
	if (!hasJsonContentType(req)) {
		return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
	}
	const { id } = await params;
	const blocked = await requireVisibleSession(req, id);
	if (blocked) return blocked;

	let parsed: SmartTodoAnswerBody;
	try {
		parsed = parseSmartTodoAnswerBody(await req.json().catch(() => null));
	} catch (error) {
		if (error instanceof SmartTodoAnswerValidationError) {
			return NextResponse.json({ error: error.message }, { status: error.status });
		}
		return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	try {
		const filePath = getRpcSession(id)?.sessionFile || await resolveSessionPath(id);
		if (!filePath) {
			return NextResponse.json({ error: "Session not found" }, { status: 404 });
		}
		// Pre-validate against the newest journal state so duplicate /
		// unknown / stale answers fail loudly here instead of being
		// silently swallowed by the extension's notify-only error path.
		// The authoritative reducer re-checks atomically on commit.
		// Branch-scoped read (BLOCKER 20): when the answer names a
		// branch, only that branch's snapshot may pre-validate it. A
		// scoped miss falls back to the unscoped snapshot so the
		// scope checks below answer 409 (mismatch) rather than 404.
		let snapshot = await readNewestSmartTodo(filePath, parsed.branchId ? { branchId: parsed.branchId } : undefined);
		if ((!snapshot?.state || typeof snapshot.state !== "object") && parsed.branchId) snapshot = await readNewestSmartTodo(filePath);
		if (!snapshot?.state || typeof snapshot.state !== "object") {
			return NextResponse.json({ error: "No Smart TODO state for this session" }, { status: 404 });
		}
		const snapshotState = snapshot.state as Record<string, unknown>;
		try {
			requireAnswerScope(parsed, snapshotState);
		} catch (error) {
			if (error instanceof SmartTodoAnswerValidationError) {
				return NextResponse.json({ error: error.message }, { status: error.status });
			}
			throw error;
		}
		const decision = findSmartTodoDecision(snapshotState, parsed.decisionId);
		if (!decision) {
			return NextResponse.json({ error: `Unknown owner decision: ${parsed.decisionId}` }, { status: 404 });
		}
		// Scope BEFORE idempotency (BLOCKER 19): a duplicate delivery is
		// only a duplicate for the exact branch/goal it was written
		// against. A stale tab on a replacement goal gets a 409, never
		// the previous goal's committed message.
		const scope = stateScope(snapshotState);
		// Migrated v2 states use the canonical migration identity, not
		// real scope: skip the strict identity blocks (BLOCKER 19);
		// requireAnswerScope above already tolerated them.
		const migrated = snapshotState.migratedFromV2 === true;
		if (!migrated && parsed.branchId !== undefined && !scope.branchId) {
			return NextResponse.json({ error: `branchId has no matching state identity for ${parsed.decisionId}`, conflict: { decisionId: parsed.decisionId, inputEventId: parsed.inputEventId, reason: "state carries no branch identity" } }, { status: 409 });
		}
		if (!migrated && parsed.goalId !== undefined && !scope.goalId) {
			return NextResponse.json({ error: `goalId has no matching state identity for ${parsed.decisionId}`, conflict: { decisionId: parsed.decisionId, inputEventId: parsed.inputEventId, reason: "state carries no goal identity" } }, { status: 409 });
		}
		if (!migrated && scope.branchId !== undefined && parsed.branchId === undefined) {
			return NextResponse.json({ error: `branchId is required for ${parsed.decisionId}: state is branch-scoped`, conflict: { decisionId: parsed.decisionId, inputEventId: parsed.inputEventId, reason: "missing branchId" } }, { status: 409 });
		}
		if (!migrated && scope.goalId !== undefined && parsed.goalId === undefined) {
			return NextResponse.json({ error: `goalId is required for ${parsed.decisionId}: state is goal-scoped`, conflict: { decisionId: parsed.decisionId, inputEventId: parsed.inputEventId, reason: "missing goalId" } }, { status: 409 });
		}
		if (!migrated && parsed.branchId !== undefined && scope.branchId && scope.branchId !== "v2-migration" && scope.branchId !== parsed.branchId) {
			return NextResponse.json({ error: `branchId mismatch for ${parsed.decisionId}`, conflict: { decisionId: parsed.decisionId, inputEventId: parsed.inputEventId, reason: "branchId mismatch", stateBranchId: scope.branchId } }, { status: 409 });
		}
		if (!migrated && parsed.goalId !== undefined && scope.goalId && scope.goalId !== parsed.goalId) {
			return NextResponse.json({ error: `goalId mismatch for ${parsed.decisionId}`, conflict: { decisionId: parsed.decisionId, inputEventId: parsed.inputEventId, reason: "goalId mismatch", stateGoalId: scope.goalId } }, { status: 409 });
		}
		const ownerMessageId = parsed.ownerMessageId ?? parsed.inputEventId;
		// Idempotency, scope-verified: a re-delivered inputEventId whose
		// thread message is already committed returns that commit, even
		// though the decision has since moved on to waiting_agent /
		// resolved.
		const committed = findCommittedAnswer(decision, parsed.inputEventId, ownerMessageId);
		if (committed) {
			const threadVersion = stateThreadVersion(snapshotState);
			return NextResponse.json({
				success: true,
				data: {
					decisionId: parsed.decisionId,
					handled: true,
					duplicate: true,
					inputEventId: parsed.inputEventId,
					...committed,
					...(threadVersion !== undefined ? { threadVersion } : {}),
				},
			});
		}
		if (!isAnswerableDecision(decision)) {
			const status = decisionStatus(decision);
			const error = status === "waiting_agent"
				? `Owner decision ${parsed.decisionId} is waiting on the agent, not the owner`
				: status === "resolved"
					? `Owner decision ${parsed.decisionId} is already resolved`
					: status === "answered"
						? `Owner decision ${parsed.decisionId} is already answered`
						: `Owner decision ${parsed.decisionId} is not waiting for an owner answer`;
			return NextResponse.json({ error }, { status: 409 });
		}
		if (parsed.expectedThreadSeq !== undefined && parsed.expectedThreadSeq !== decisionThreadSeq(decision)) {
			return NextResponse.json({
				error: `Stale expectedThreadSeq for ${parsed.decisionId}: expected ${decisionThreadSeq(decision)}`,
			}, { status: 409 });
		}

		const command = {
			type: "smart_todo_answer",
			decisionId: parsed.decisionId,
			answer: parsed.answer,
			inputEventId: parsed.inputEventId,
			ownerMessageId,
			...(parsed.expectedThreadSeq !== undefined ? { expectedThreadSeq: parsed.expectedThreadSeq } : {}),
			...(parsed.branchId !== undefined ? { branchId: parsed.branchId } : {}),
			...(parsed.goalId !== undefined ? { goalId: parsed.goalId } : {}),
		};
		const existing = getRpcSession(id);
		if (existing?.isAlive()) {
			const result = await existing.send(command);
			return answerResponse(result, parsed, filePath);
		}
		const uiLocale = parseUiLocale(parseCookieValue(req.headers.get("cookie"), UI_LOCALE_COOKIE));
		const { session } = await startRpcSession(id, filePath, undefined, uiLocale ? { locale: uiLocale } : {});
		const result = await session.send(command);
		return answerResponse(result, parsed, filePath);
	} catch (error) {
		return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}

/** Map a host reducer failure onto the HTTP status the panel acts on:
 *  conflicts (stale seq, wrong scope, not waiting on the owner) are 409s,
 *  validation failures are 400s, anything else uncommitted is a 422. */
function hostFailureStatus(message: string): number {
	return /stale|conflict|mismatch|waiting|already/i.test(message) ? 409
		: /must|invalid|required|non-empty|token/i.test(message) ? 400 : 422;
}

async function answerResponse(result: unknown, parsed: SmartTodoAnswerBody, filePath: string): Promise<NextResponse> {
	const host = typeof result === "object" && result !== null && !Array.isArray(result) ? result as Record<string, unknown> : {};
	if (host.handled === false) {
		return NextResponse.json({ error: `Smart TODO did not handle the answer for ${parsed.decisionId}` }, { status: 422 });
	}
	if (host.committed === false) {
		const message = typeof host.error === "string" && host.error ? host.error : `Smart TODO did not commit an answer for ${parsed.decisionId}`;
		// Structured conflict code from the host (BLOCKER 19): a host
		// conflict is a 409 by code, never by matching its wording —
		// a resolved concurrent answer must not degrade to a 400/422.
		const hostConflict = typeof host.conflict === "object" && host.conflict !== null && !Array.isArray(host.conflict) ? host.conflict as Record<string, unknown> : undefined;
		const conflictCode = typeof hostConflict?.code === "string" && hostConflict.code ? hostConflict.code : undefined;
		const status = conflictCode && conflictCode !== "uncommitted" ? 409 : hostFailureStatus(message);
		const conflict = status === 409 ? { decisionId: parsed.decisionId, inputEventId: parsed.inputEventId, ...(parsed.branchId ? { branchId: parsed.branchId } : {}), ...(parsed.goalId ? { goalId: parsed.goalId } : {}), ...(parsed.expectedThreadSeq !== undefined ? { expectedThreadSeq: parsed.expectedThreadSeq } : {}), reason: message, ...(hostConflict ? hostConflict : {}) } : undefined;
		return NextResponse.json({ error: message, ...(conflict ? { conflict } : {}) }, { status });
	}
	const data: Record<string, unknown> = {
		decisionId: parsed.decisionId,
		handled: true,
		inputEventId: parsed.inputEventId,
	};
	if (host.duplicate === true) data.duplicate = true;
	if (typeof host.threadMessageId === "string" && host.threadMessageId) data.threadMessageId = host.threadMessageId;
	if (typeof host.threadMessageSeq === "number" && Number.isFinite(host.threadMessageSeq)) data.threadMessageSeq = Math.floor(host.threadMessageSeq);
	if (typeof host.threadVersion === "number" && Number.isFinite(host.threadVersion)) data.threadVersion = Math.floor(host.threadVersion);
	if (data.threadMessageId === undefined) {
		// The host verified the commit but echoed no id: re-read the
		// authoritative snapshot once and report the committed message.
			try {
				const snapshot = await readNewestSmartTodo(filePath, parsed.branchId ? { branchId: parsed.branchId } : undefined);
				if (snapshot?.state) {
				const decision = findSmartTodoDecision(snapshot.state, parsed.decisionId);
				const committed = decision
					? findCommittedAnswer(decision, parsed.inputEventId, parsed.ownerMessageId ?? parsed.inputEventId)
					: null;
				if (committed) {
					data.threadMessageId = committed.threadMessageId;
					data.threadMessageSeq = committed.threadMessageSeq;
					const threadVersion = stateThreadVersion(snapshot.state);
					if (threadVersion !== undefined) data.threadVersion = threadVersion;
				}
			}
		} catch {
			// Fall through to the uncommitted check below.
		}
	}
	// Success only when the committed thread message actually exists.
	// A handled-but-uncommitted host result (reducer rejected, extension
	// error swallowed by its own handler) is never a 200.
	if (data.threadMessageId === undefined || data.threadMessageSeq === undefined) {
		return NextResponse.json({
			error: `Smart TODO did not commit an answer for ${parsed.decisionId}`,
		}, { status: 422 });
	}
	return NextResponse.json({ success: true, data });
}
