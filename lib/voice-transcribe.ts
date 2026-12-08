import { NextResponse } from "next/server";

/**
 * Shared pieces of POST /api/voice/transcribe (#174), split out of the route
 * module because Next.js route files may only export HTTP-method handlers and
 * route config — the helpers live here so tests (and any future reuse) can
 * import them without tripping the route-type check.
 */

export const NO_STORE = { "Cache-Control": "no-store" };

/** Hard cap on the uploaded recording (the multipart frame the client sends). */
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

export const DEFAULT_TRANSCRIBE_URL = "http://172.30.3.109:4010/v1/audio/transcriptions";
export const DEFAULT_VOICE_MODEL = "dictate-polish";

/** Upstream LiteLLM can take a while on long recordings; bound the whole call. */
export const UPSTREAM_TIMEOUT_MS = 90_000;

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
