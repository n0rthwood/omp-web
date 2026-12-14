import { NextResponse } from "next/server";
import { listAllSessions } from "@/lib/session-reader";
import { readSessionLatencyStats } from "@/lib/session-history";
import {
  combineLatencySummaries,
  combineModelSummaries,
  type SessionLatencyResponse,
  type SessionLatencySlice,
} from "@/lib/session-latency";
import { getWebUserOrSynthetic } from "@/lib/web-auth-context";
import { filterVisibleSessions } from "@/lib/web-visibility";

export const dynamic = "force-dynamic";

/**
 * GET /api/session-latency — journal-derived turn latency (issue #186).
 *
 * Scopes (first match wins):
 *   ?sessionId=<id>     one session: per-turn detail plus its summary/byModel.
 *   ?projectRoot=<path> every session in that project (worktrees grouped).
 *   ?cwd=<path>         the project containing that cwd (same grouping).
 *   (none)              global: every visible session.
 *
 * Statistics come only from journal timing fields via
 * readSessionLatencyStats (stat-cached per journal); stats.db is never read.
 * Unknown sessionId is a 404; an empty project scope is a valid empty result.
 */
export async function GET(req: Request) {
  try {
    // Middleware rejects unauthenticated requests; the null check is defense
    // in depth for direct route invocation (same posture as /api/sessions).
    const user = await getWebUserOrSynthetic(req);
    if (!user) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      );
    }

    const params = new URL(req.url).searchParams;
    const sessionId = params.get("sessionId");
    const cwd = params.get("cwd");
    const projectRoot = params.get("projectRoot");

    const all = filterVisibleSessions(user, await listAllSessions());
    let scope: SessionLatencyResponse["scope"];
    let targets: typeof all;
    if (sessionId) {
      const session = all.find((s) => s.id === sessionId);
      if (!session) {
        return NextResponse.json(
          { error: "Session not found" },
          { status: 404, headers: { "Cache-Control": "no-store" } },
        );
      }
      scope = "session";
      targets = [session];
    } else if (projectRoot) {
      scope = "project";
      targets = all.filter((s) => (s.projectRoot ?? s.cwd) === projectRoot);
    } else if (cwd) {
      scope = "project";
      const root = all.find((s) => s.cwd === cwd)?.projectRoot ?? cwd;
      targets = all.filter((s) => (s.projectRoot ?? s.cwd) === root);
    } else {
      scope = "global";
      targets = all;
    }

    const slices: SessionLatencySlice[] = [];
    let turns: SessionLatencyResponse["turns"] = null;
    // Sequential: each read opens one journal handle (held only synchronously
    // inside the reader) and repeat calls hit the stat-keyed memo.
    for (const session of targets) {
      if (!session.path) continue;
      const stats = await readSessionLatencyStats(session.path);
      if (!stats) continue;
      if (scope === "session") turns = stats.turns;
      slices.push({
        sessionId: session.id,
        cwd: session.cwd,
        projectRoot: session.projectRoot ?? null,
        summary: stats.summary,
        byModel: stats.byModel,
      });
    }

    const first = targets[0];
    const body: SessionLatencyResponse = {
      scope,
      sessionId: scope === "session" ? sessionId : null,
      cwd: cwd ?? (scope === "session" ? first?.cwd ?? null : null),
      projectRoot: projectRoot
        ?? (scope === "project" ? first?.projectRoot ?? cwd ?? null : null),
      summary: combineLatencySummaries(slices.map((s) => s.summary)),
      byModel: combineModelSummaries(slices.map((s) => s.byModel)),
      turns,
      sessions: slices,
      generatedAt: Date.now(),
    };
    return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
