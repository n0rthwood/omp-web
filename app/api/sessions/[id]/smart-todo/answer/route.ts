import { NextResponse } from "next/server";
import { getRpcSession, startRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";
import { readNewestSmartTodo } from "@/lib/smart-todo-journal";
import { requireVisibleSession } from "@/lib/web-session-guard";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { parseCookieValue } from "@/lib/web-auth-context";
import { parseUiLocale, UI_LOCALE_COOKIE } from "@/lib/i18n/types";
import { findSmartTodoDecision, parseSmartTodoAnswerBody, SmartTodoAnswerValidationError } from "@/lib/smart-todo-answer";

// #212: POST an owner's answer to an open Smart TODO decision. Unlike the
// old `/smart-todo answer` prefill, this is a dedicated, validated command:
// shape errors are 400s, unknown decisions 404, already-answered decisions
// 409, and success only after the session host accepted the command (the
// host then broadcasts `smart-todo:state-changed` so panels refetch at once
// and the plugin records the answer / resumes where appropriate).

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
