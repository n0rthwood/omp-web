import { NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getWebUserOrSynthetic } from "@/lib/web-auth-context";
import { getVoiceStudioConfig } from "@/lib/voice-config-store";
import { NO_STORE, UPSTREAM_TIMEOUT_MS, upstreamErrorBody, voiceError } from "@/lib/voice-transcribe";

export const dynamic = "force-dynamic";

/** End-of-session polish accepts at most this many characters of transcript. */
const MAX_POLISH_TEXT_CHARS = 20_000;

/**
 * POST /api/voice/polish — final LLM polish of a dictation transcript
 * (#193 realtime voice). Accepts {text, language?}, forwards it to the
 * runtime-configured Voice Studio service with the service key, and passes
 * the upstream JSON body ({text, raw, polished, timing?}) through verbatim.
 * Open to every authenticated user.
 *
 * Error shape follows the other voice routes: 503 when Voice Studio is not
 * configured, 400 for a bad body, 502 when the upstream fails (network,
 * non-200, non-JSON).
 *
 * LOCAL-ONLY surface: deliberately NOT in the fleet proxy allow-list
 * (lib/machines/proxy-allowlist.ts) — the service key lives only on this
 * host and never appears in a response.
 */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return voiceError(403, "Untrusted API request");
  const user = await getWebUserOrSynthetic(req);
  if (!user) return voiceError(401, "Authentication required");

  // Runtime-configured backend only (issue #193): hot read, no restart.
  const studio = getVoiceStudioConfig();
  if (!studio) return voiceError(503, "Voice Studio is not configured.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return voiceError(400, "Expected a JSON body with a `text` field.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return voiceError(400, "Expected a JSON body with a `text` field.");
  }
  const fields = body as { text?: unknown; language?: unknown };
  const text = fields.text;
  if (typeof text !== "string" || text.trim() === "") {
    return voiceError(400, "`text` must be a non-empty string.");
  }
  if (text.length > MAX_POLISH_TEXT_CHARS) {
    return voiceError(400, `\`text\` exceeds the ${MAX_POLISH_TEXT_CHARS}-character limit.`);
  }
  const language =
    typeof fields.language === "string" && fields.language.trim() !== ""
      ? fields.language.trim()
      : undefined;

  let response: Response;
  try {
    response = await fetch(`${studio.url.replace(/\/$/, "")}/api/polish`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studio.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(language ? { text, language } : { text }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    return NextResponse.json(upstreamErrorBody(error, "Voice Studio"), {
      status: 502,
      headers: NO_STORE,
    });
  }

  if (!response.ok) {
    return voiceError(502, `Voice Studio returned HTTP ${response.status}.`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return voiceError(502, "Voice Studio returned a non-JSON response.");
  }
  return NextResponse.json(payload, { headers: NO_STORE });
}
