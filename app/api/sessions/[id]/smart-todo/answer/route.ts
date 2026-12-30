import { NextResponse } from "next/server";
import { getRpcSession, startRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";
import { readNewestSmartTodo } from "@/lib/smart-todo-journal";
import { requireVisibleSession } from "@/lib/web-session-guard";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { parseCookieValue } from "@/lib/web-auth-context";
import { parseUiLocale, UI_LOCALE_COOKIE } from "@/lib/i18n/types";

// #212: POST an owner's answer to an open Smart TODO decision. Unlike the
// old `/smart-todo answer` prefill, this is a dedicated, validated command:
// shape errors are 400s, unknown decisions 404, already-answered decisions
// 409, and success only after the session host accepted the command (the
// host then broadcasts `smart-todo:state-changed` so panels refetch at once
// and the plugin records the answer / resumes where appropriate).

export class SmartTodoAnswerValidationError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "SmartTodoAnswerValidationError";
  }
}

export function parseSmartTodoAnswerBody(body: unknown): { decisionId: string; answer: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new SmartTodoAnswerValidationError("Request body must be a JSON object", 400);
  }
  const { decisionId, answer } = body as { decisionId?: unknown; answer?: unknown };
  if (typeof decisionId !== "string" || !decisionId.trim()) {
    throw new SmartTodoAnswerValidationError("decisionId must be a non-empty string", 400);
  }
  const id = decisionId.trim();
  if (/\s/.test(id)) {
    throw new SmartTodoAnswerValidationError("decisionId must be a single token", 400);
  }
  if (typeof answer !== "string" || !answer.trim()) {
    throw new SmartTodoAnswerValidationError("answer must be a non-empty string", 400);
  }
  const text = answer.trim();
  if (text.length > 10000) {
    throw new SmartTodoAnswerValidationError("answer must be at most 10000 characters", 400);
  }
  return { decisionId: id, answer: text };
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

  let parsed: { decisionId: string; answer: string };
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
    // Pre-validate against the newest journal state so duplicate / unknown
    // answers fail loudly here instead of being silently swallowed by the
    // extension's notify-only error path. The plugin still guards the race.
    const snapshot = await readNewestSmartTodo(filePath);
    if (!snapshot?.state) {
      return NextResponse.json({ error: "No Smart TODO state for this session" }, { status: 404 });
    }
    const decision = findSmartTodoDecision(snapshot.state, parsed.decisionId);
    if (!decision) {
      return NextResponse.json({ error: `Unknown owner decision: ${parsed.decisionId}` }, { status: 404 });
    }
    if (decision.status !== "open") {
      return NextResponse.json({ error: `Owner decision ${parsed.decisionId} is already answered` }, { status: 409 });
    }

    const existing = getRpcSession(id);
    if (existing?.isAlive()) {
      const result = await existing.send({ type: "smart_todo_answer", decisionId: parsed.decisionId, answer: parsed.answer });
      return answerResponse(result, parsed.decisionId);
    }
    const uiLocale = parseUiLocale(parseCookieValue(req.headers.get("cookie"), UI_LOCALE_COOKIE));
    const { session } = await startRpcSession(id, filePath, undefined, uiLocale ? { locale: uiLocale } : {});
    const result = await session.send({ type: "smart_todo_answer", decisionId: parsed.decisionId, answer: parsed.answer });
    return answerResponse(result, parsed.decisionId);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

function answerResponse(result: unknown, decisionId: string): NextResponse {
  if (typeof result === "object" && result !== null && !Array.isArray(result)
    && "handled" in result && result.handled === false) {
    return NextResponse.json({ error: `Smart TODO did not handle the answer for ${decisionId}` }, { status: 422 });
  }
  return NextResponse.json({ success: true, data: { decisionId, handled: true } });
}
