import { NextResponse } from "next/server";

/**
 * Shared pieces of the voice HTTP APIs (#174/#193), split out of the route
 * modules because Next.js route files may only export HTTP-method handlers and
 * route config — the helpers live here so tests (and any future reuse) can
 * import them without tripping the route-type check.
 */

export const NO_STORE = { "Cache-Control": "no-store" };

/** Hard cap on the uploaded recording (the multipart frame the client sends). */
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

/** Upstream (LiteLLM transcription / Voice Studio polish) whole-call bound. */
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

/**
 * Maps an upstream fetch failure (timeout, network, DNS) onto the 502 shape.
 * `label` names the upstream in the returned message (default: transcription).
 */
export function upstreamErrorBody(
  error: unknown,
  label = "Transcription upstream",
): { error: { message: string } } {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return { error: { message: `${label} timed out.` } };
    }
    return { error: { message: `${label} request failed: ${error.message}` } };
  }
  return { error: { message: `${label} request failed.` } };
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

