import { NextResponse } from "next/server";
import { existsSync } from "node:fs";
import { resolve } from "path";
import { getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed } from "@/lib/file-access";
import {
  ConversationConfigError,
  applyConversationConfig,
  readConversationConfig,
} from "@/lib/conversation-config";
import type { ConversationConfigSession } from "@/lib/conversation-config-types";
import { attachLiveHostIfExists, getRpcSession } from "@/lib/rpc-manager";
import { resolveSessionPath } from "@/lib/session-reader";
import { getPresetFromTools, type ToolEntry } from "@/lib/tool-presets";
import { requireVisibleSession } from "@/lib/web-session-guard";
import { getWebUserOrSynthetic } from "@/lib/web-auth-context";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import type { WebPlanModeInfo } from "@/lib/plan-mode-web";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

async function requireAllowedCwd(rawCwd: string | null | undefined): Promise<{ cwd: string } | { error: NextResponse }> {
  if (!rawCwd) return { error: NextResponse.json({ error: "cwd required" }, { status: 400, headers: NO_STORE }) };
  const cwd = resolve(rawCwd);
  const allowedRoots = await getAllowedFileRoots();
  // Ordering is deliberate (#186 follow-up): the string allow-list check
  // runs FIRST and answers identically (403) for existing and missing
  // foreign paths, so existence of unlisted paths is never leaked. Only
  // a path that IS allowed — e.g. a session cwd deleted after the session
  // was created, which stays in the roots — gets the explicit 404 below.
  // isExistingFilePathAllowed alone conflates "missing" with "outside"
  // (and drops stale roots), which is what produced the bare 403.
  if (!isFilePathAllowed(cwd, allowedRoots)) {
    return { error: NextResponse.json({ error: "Access denied" }, { status: 403, headers: NO_STORE }) };
  }
  if (!existsSync(cwd)) {
    return { error: NextResponse.json({ error: `cwd does not exist: ${cwd}` }, { status: 404, headers: NO_STORE }) };
  }
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { error: NextResponse.json({ error: "Access denied" }, { status: 403, headers: NO_STORE }) };
  }
  return { cwd };
}

async function requireAuthed(req: Request): Promise<NextResponse | null> {
  // Middleware rejects unauthenticated requests; the null check is defense
  // in depth for direct route invocation (same contract as the plan-mode
  // startup route).
  const user = await getWebUserOrSynthetic(req);
  if (!user) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: NO_STORE });
  }
  return null;
}

interface LiveSnapshot {
  model?: { id: string; provider: string } | null;
  thinkingLevel?: string | null;
  planMode?: WebPlanModeInfo | null;
}

/**
 * Live-session section of the snapshot: model/thinking/plan from the host's
 * `get_state`, tool preset from `get_tools`. A known-but-dead session
 * reports `live: false` with nulls — the editor must not apply
 * conversation changes to a host that is not answering.
 */
async function readSessionSection(sessionId: string): Promise<ConversationConfigSession | NextResponse> {
  const rpc = getRpcSession(sessionId) ?? await attachLiveHostIfExists(sessionId);
  if (rpc?.isAlive()) {
    const { state } = await rpc.getStateSnapshot() as { state: LiveSnapshot };
    let toolPreset: ConversationConfigSession["toolPreset"] = null;
    try {
      const tools = await rpc.send({ type: "get_tools" }) as ToolEntry[] | undefined;
      if (Array.isArray(tools)) toolPreset = getPresetFromTools(tools);
    } catch {
      // Tool preset is advisory in the snapshot; the composer re-reads it
      // through loadTools after any apply.
    }
    return {
      id: sessionId,
      live: true,
      model: state.model ? { provider: state.model.provider, modelId: state.model.id } : null,
      thinkingLevel: typeof state.thinkingLevel === "string" ? state.thinkingLevel : null,
      planMode: state.planMode ?? null,
      toolPreset,
    };
  }
  if (!await resolveSessionPath(sessionId)) {
    return NextResponse.json({ error: "Session not found" }, { status: 404, headers: NO_STORE });
  }
  return { id: sessionId, live: false, model: null, thinkingLevel: null, planMode: null, toolPreset: null };
}

function errorResponse(error: unknown): NextResponse {
  if (error instanceof ConversationConfigError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: NO_STORE });
  }
  return NextResponse.json(
    { error: error instanceof Error ? error.message : String(error) },
    { status: 500, headers: NO_STORE },
  );
}

// GET /api/conversation-config?cwd=<path>[&sessionId=<id>]
// Authoritative effective/global/project conversation configuration plus
// (when a sessionId is given) the live session's model/thinking/plan/tools.
export async function GET(req: Request) {
  const denied = await requireAuthed(req);
  if (denied) return denied;
  try {
    const url = new URL(req.url);
    const result = await requireAllowedCwd(url.searchParams.get("cwd"));
    if ("error" in result) return result.error;
    const sessionId = url.searchParams.get("sessionId");
    let session: ConversationConfigSession | null = null;
    if (sessionId) {
      const blocked = await requireVisibleSession(req, sessionId);
      if (blocked) return blocked;
      const section = await readSessionSection(sessionId);
      if (section instanceof NextResponse) return section;
      session = section;
    }
    return NextResponse.json(await readConversationConfig(result.cwd, session), { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

// PUT /api/conversation-config  body: { cwd, baseRevision, scope, defaults, sessionId? }
// Persists defaults at one layer with revision conflict protection (409 on
// a stale baseRevision) and answers with the fresh snapshot.
export async function PUT(req: Request) {
  const denied = await requireAuthed(req);
  if (denied) return denied;
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403, headers: NO_STORE });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415, headers: NO_STORE });
  }
  try {
    const body = await req.json() as {
      cwd?: string;
      baseRevision?: string;
      scope?: string;
      defaults?: unknown;
      sessionId?: string;
    };
    const result = await requireAllowedCwd(body.cwd ?? null);
    if ("error" in result) return result.error;
    if (typeof body.baseRevision !== "string" || !body.baseRevision) {
      return NextResponse.json({ error: "baseRevision required" }, { status: 400, headers: NO_STORE });
    }
    if (body.scope !== "global" && body.scope !== "project") {
      return NextResponse.json({ error: "Invalid scope" }, { status: 400, headers: NO_STORE });
    }
    let session: ConversationConfigSession | null = null;
    if (typeof body.sessionId === "string" && body.sessionId) {
      const blocked = await requireVisibleSession(req, body.sessionId);
      if (blocked) return blocked;
      const section = await readSessionSection(body.sessionId);
      if (section instanceof NextResponse) return section;
      session = section;
    }
    const snapshot = await applyConversationConfig(
      {
        cwd: result.cwd,
        baseRevision: body.baseRevision,
        scope: body.scope,
        defaults: body.defaults as ConversationConfigDefaults,
      },
      session,
    );
    return NextResponse.json(snapshot, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

type ConversationConfigDefaults = Parameters<typeof applyConversationConfig>[0]["defaults"];
