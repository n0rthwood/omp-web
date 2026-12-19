import { NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getWebUserOrSynthetic } from "@/lib/web-auth-context";
import { getVoiceStandardConfig } from "@/lib/voice-config-store";
import {
  NO_STORE,
  UPSTREAM_TIMEOUT_MS,
  extractTranscriptText,
  uploadSizeGuard,
  upstreamErrorBody,
  voiceError,
} from "@/lib/voice-transcribe";

export const dynamic = "force-dynamic";

/**
 * POST /api/voice/transcribe — standard voice input for the chat composer
 * (#174). Accepts multipart/form-data with an `audio` file (webm/opus blob
 * from MediaRecorder) and an optional `language` text field, forwards them to
 * the runtime-configured OpenAI-compatible transcription endpoint with model
 * (+ language) and a Bearer key, and returns only the `text` field of the
 * upstream response.
 *
 * The endpoint/model/key come exclusively from the runtime Voice config
 * (lib/voice-config-store.ts, issue #193 — Settings → Voice): no env vars,
 * no hardcoded defaults. Unconfigured means a clear 503.
 *
 * Error shape is frozen for the client: {"error":{"message":"..."}} with
 * 503 when unconfigured, 502 when the upstream fails, 413 when the upload
 * exceeds MAX_UPLOAD_BYTES (lib/voice-transcribe.ts — Next.js route modules
 * may only export handlers + route config, so the helpers live there).
 *
 * LOCAL-ONLY surface (like web-me/machines): plain relative URL on the
 * client, never lib/api-path.ts, and deliberately NOT in the fleet proxy
 * allow-list (lib/machines/proxy-allowlist.ts) — the API key lives only on
 * the gateway. proxy.ts already gates /api/* (trust + auth); the guards below
 * are defense in depth, same as the other local-only routes.
 */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return voiceError(403, "Untrusted API request");
  const user = await getWebUserOrSynthetic(req);
  if (!user) return voiceError(401, "Authentication required");

  // Runtime-configured backend only (issue #193): hot read, no restart.
  const standard = getVoiceStandardConfig();
  if (!standard) {
    return voiceError(503, "Voice transcription is not configured (set the Voice backend in Settings → Voice).");
  }

  // Cheap reject before buffering an oversized declared body.
  const declaredLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > 0) {
    const declaredGuard = uploadSizeGuard(declaredLength);
    if (declaredGuard) return declaredGuard;
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return voiceError(400, "Expected a multipart/form-data body with an `audio` file field.");
  }

  const audio = form.get("audio");
  if (!(audio instanceof Blob) || audio.size === 0) {
    return voiceError(400, "Missing `audio` file field.");
  }
  const sizeGuard = uploadSizeGuard(audio.size);
  if (sizeGuard) return sizeGuard;

  const languageRaw = form.get("language");
  const language = typeof languageRaw === "string" && languageRaw.trim() !== "" ? languageRaw.trim() : undefined;

  const upstreamForm = new FormData();
  const name = audio instanceof File && audio.name ? audio.name : "audio.webm";
  // OpenAI-compatible transcription endpoints expect the file field named
  // `file`; the client-facing field stays `audio` per the frozen contract.
  upstreamForm.append("file", audio, name);
  upstreamForm.append("model", standard.model);
  if (language) upstreamForm.append("language", language);

  let response: Response;
  try {
    response = await fetch(standard.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${standard.key}` },
      body: upstreamForm,
      // #61 trap: Bun's fetch reads HTTP_PROXY/HTTPS_PROXY once at process
      // start and ignores NO_PROXY, which would hijack this LAN call. The
      // production unit (5010.env + omp-web.service) sets no proxy vars, so
      // the request goes direct; if that ever changes, move this call to
      // node:http like lib/restart-service.ts does.
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    return NextResponse.json(upstreamErrorBody(error), { status: 502, headers: NO_STORE });
  }

  if (!response.ok) {
    return voiceError(502, `Transcription upstream returned HTTP ${response.status}.`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return voiceError(502, "Transcription upstream returned a non-JSON response.");
  }

  return NextResponse.json({ text: extractTranscriptText(payload) }, { headers: NO_STORE });
}
