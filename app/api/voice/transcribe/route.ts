import { NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getWebUserOrSynthetic } from "@/lib/web-auth-context";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** Hard cap on the uploaded recording (the multipart frame the client sends). */
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

export const DEFAULT_TRANSCRIBE_URL = "http://172.30.3.109:4010/v1/audio/transcriptions";
export const DEFAULT_VOICE_MODEL = "dictate-polish";

/** Upstream LiteLLM can take a while on long recordings; bound the whole call. */
const UPSTREAM_TIMEOUT_MS = 90_000;

/**
 * POST /api/voice/transcribe — voice input for the chat composer (#174).
 * Accepts multipart/form-data with an `audio` file (webm/opus blob from
 * MediaRecorder) and an optional `language` text field, forwards them to the
 * LiteLLM dictate endpoint with model (+ language) and a Bearer key, and
 * returns only the `text` field of the OpenAI transcription response.
 *
 * Error shape is frozen for the client: {"error":{"message":"..."}} with
 * 503 when unconfigured, 502 when the upstream fails, 413 when the upload
 * exceeds MAX_UPLOAD_BYTES.
 *
 * LOCAL-ONLY surface (like web-me/machines): plain relative URL on the
 * client, never lib/api-path.ts, and deliberately NOT in the fleet proxy
 * allow-list (lib/machines/proxy-allowlist.ts) — the API key lives only on
 * the gateway. proxy.ts already gates /api/* (trust + auth); the guards below
 * are defense in depth, same as the other local-only routes.
 */

/** Contract-shaped error response. */
export function voiceError(status: number, message: string): NextResponse {
  return NextResponse.json({ error: { message } }, { status, headers: NO_STORE });
}

/** 413 guard: an error response when the upload exceeds the cap, else null. */
export function uploadSizeGuard(size: number): NextResponse | null {
  if (!Number.isFinite(size) || size <= MAX_UPLOAD_BYTES) return null;
  return voiceError(413, `Audio upload exceeds the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB limit.`);
}

/** Maps an upstream fetch failure (timeout, network, DNS) onto the 502 shape. */
export function upstreamErrorBody(error: unknown): { error: { message: string } } {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return { error: { message: "Transcription upstream timed out." } };
    }
    return { error: { message: `Transcription upstream request failed: ${error.message}` } };
  }
  return { error: { message: "Transcription upstream request failed." } };
}

/**
 * Pulls `text` out of the OpenAI transcription response. Missing or
 * non-string values yield "" — the contract allows an empty transcript.
 */
export function extractTranscriptText(payload: unknown): string {
  if (payload !== null && typeof payload === "object" && "text" in payload) {
    const text = payload.text; // unknown after `in` narrowing
    if (typeof text === "string") return text;
  }
  return "";
}

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return voiceError(403, "Untrusted API request");
  const user = await getWebUserOrSynthetic(req);
  if (!user) return voiceError(401, "Authentication required");

  const apiKey = process.env.OMP_WEB_VOICE_API_KEY;
  if (!apiKey) {
    return voiceError(503, "Voice transcription is not configured (OMP_WEB_VOICE_API_KEY is missing).");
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

  const url = process.env.OMP_WEB_VOICE_TRANSCRIBE_URL || DEFAULT_TRANSCRIBE_URL;
  const model = process.env.OMP_WEB_VOICE_MODEL || DEFAULT_VOICE_MODEL;

  const upstreamForm = new FormData();
  const name = audio instanceof File && audio.name ? audio.name : "audio.webm";
  upstreamForm.append("audio", audio, name);
  upstreamForm.append("model", model);
  if (language) upstreamForm.append("language", language);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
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
