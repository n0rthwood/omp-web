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
	parseSmartTodoAnswerBody, SmartTodoAnswerValidationError, stateThreadVersion,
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
		const snapshot = await readNewestSmartTodo(filePath);
		if (!snapshot?.state || typeof snapshot.state !== "object") {
			return NextResponse.json({ error: "No Smart TODO state for this session" }, { status: 404 });
		}
		const snapshotState = snapshot.state as Record<string, unknown>;
		const decision = findSmartTodoDecision(snapshotState, parsed.decisionId);
		if (!decision) {
			return NextResponse.json({ error: `Unknown owner decision: ${parsed.decisionId}` }, { status: 404 });
		}
		const ownerMessageId = parsed.ownerMessageId ?? parsed.inputEventId;
		// Idempotency first: a re-delivered inputEventId whose thread
		// message is already committed returns that commit, even though
		// the decision has since moved on to waiting_agent / resolved.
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
		if (parsed.branchId !== undefined && typeof snapshotState.branchId === "string"
			&& snapshotState.branchId && snapshotState.branchId !== parsed.branchId) {
			return NextResponse.json({ error: `branchId mismatch for ${parsed.decisionId}` }, { status: 409 });
		}
		if (parsed.goalId !== undefined && typeof snapshotState.goalId === "string"
			&& snapshotState.goalId && snapshotState.goalId !== parsed.goalId) {
			return NextResponse.json({ error: `goalId mismatch for ${parsed.decisionId}` }, { status: 409 });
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

async function answerResponse(result: unknown, parsed: SmartTodoAnswerBody, filePath: string): Promise<NextResponse> {
	if (typeof result === "object" && result !== null && !Array.isArray(result)
		&& "handled" in result && result.handled === false) {
		return NextResponse.json({ error: `Smart TODO did not handle the answer for ${parsed.decisionId}` }, { status: 422 });
	}
	const data: Record<string, unknown> = {
		decisionId: parsed.decisionId,
		handled: true,
		inputEventId: parsed.inputEventId,
	};
	const host = typeof result === "object" && result !== null && !Array.isArray(result) ? result as Record<string, unknown> : {};
	if (typeof host.threadMessageId === "string" && host.threadMessageId) data.threadMessageId = host.threadMessageId;
	if (typeof host.threadMessageSeq === "number" && Number.isFinite(host.threadMessageSeq)) data.threadMessageSeq = Math.floor(host.threadMessageSeq);
	if (typeof host.threadVersion === "number" && Number.isFinite(host.threadVersion)) data.threadVersion = Math.floor(host.threadVersion);
	if (data.threadMessageId === undefined) {
		// The host may have committed without echoing the thread id: read
		// the authoritative snapshot once and report the committed message.
		try {
			const snapshot = await readNewestSmartTodo(filePath);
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
			// Best-effort enrichment only; the host accepted the command.
		}
	}
	return NextResponse.json({ success: true, data });
}
