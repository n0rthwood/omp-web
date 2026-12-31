import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";
import { emptyHistory, readNewestSmartTodo } from "@/lib/smart-todo-journal";
import { requireVisibleSession } from "@/lib/web-session-guard";
import { isApiRequestAllowed } from "@/lib/request-security";

// #209: GET the session's newest Smart TODO state for the persistent panel.
// Read-only and journal-only: the path comes from the already-registered
// wrapper or the server-side id resolution, and nothing here attaches to a
// session host (an attach would reset its idle reaper on every panel refresh).
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  const { id } = await params;
  const blocked = await requireVisibleSession(req, id);
  if (blocked) return blocked;
  try {
    const filePath = getRpcSession(id)?.sessionFile || await resolveSessionPath(id);
    if (!filePath) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    // Branch-scoped when the client names one (BLOCKER 20); the
    // runtime and the journal reader then select the same snapshot.
    const branchId = new URL(req.url).searchParams.get("branchId") ?? undefined;
    const snapshot = await readNewestSmartTodo(filePath, branchId ? { branchId } : undefined);
    return NextResponse.json(snapshot ?? { state: null, running: [], verdictTimes: {}, earlierVerdicts: [], history: emptyHistory() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
