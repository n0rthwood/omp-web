import { NextResponse } from "next/server";
import { resolveSessionPath } from "@/lib/session-reader";
import { startRpcSession, getRpcSession, attachLiveHostIfExists } from "@/lib/rpc-manager";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { requireVisibleSession } from "@/lib/web-session-guard";
import { parseCookieValue } from "@/lib/web-auth-context";
import { parseUiLocale, UI_LOCALE_COOKIE } from "@/lib/i18n/types";

// POST /api/agent/[id] - Send a command to an existing session
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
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
  let commandType: string | undefined;
  let promptAccepted = false;

  try {
    const body = await req.json() as { type: string; [key: string]: unknown };
    commandType = typeof body.type === "string" ? body.type : undefined;

    // Fast path: already-running session
    const existing = getRpcSession(id);
    if (existing?.isAlive()) {
      const result = await existing.send(body);
      promptAccepted = body.type === "prompt";
      return NextResponse.json({ success: true, data: result });
    }

    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({
        error: "Session not found",
        ...(body.type === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 404 });
    }

    const uiLocale = parseUiLocale(parseCookieValue(req.headers.get("cookie"), UI_LOCALE_COOKIE));
    const { session } = await startRpcSession(id, filePath, undefined, uiLocale ? { locale: uiLocale } : {});
    const result = await session.send(body);
    promptAccepted = body.type === "prompt";

    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : String(error),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: 500 });
  }
}

// GET /api/agent/[id] - Get current agent state
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const blocked = await requireVisibleSession(req, id);
  if (blocked) return blocked;

  try {
    // Defect 2: re-attach a host that survived a web restart before giving up.
    const session = getRpcSession(id) ?? await attachLiveHostIfExists(id);
    if (!session || !session.isAlive()) {
      return NextResponse.json({ running: false });
    }

    // #99: snapshot END seq orders activePartial against the SSE boundary.
    const { state, hostSeq } = await session.getStateSnapshot();
    return NextResponse.json({ running: true, state, hostSeq });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
