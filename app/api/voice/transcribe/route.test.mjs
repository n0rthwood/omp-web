import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});

// Pure pieces only (error mapping, size guard, response extraction) — the
// fetch wiring itself is not mocked here; the contract shapes are frozen.
const route = await jiti.import("./route.ts");

test("route module exports the POST handler and force-dynamic", () => {
  assert.equal(typeof route.POST, "function");
  assert.equal(route.dynamic, "force-dynamic");
});

test("defaults match the frozen contract", () => {
  assert.equal(route.DEFAULT_TRANSCRIBE_URL, "http://172.30.3.109:4010/v1/audio/transcriptions");
  assert.equal(route.DEFAULT_VOICE_MODEL, "dictate-polish");
  assert.equal(route.MAX_UPLOAD_BYTES, 32 * 1024 * 1024);
});

test("uploadSizeGuard passes sizes up to the cap and rejects beyond it", async () => {
  assert.equal(route.uploadSizeGuard(0), null);
  assert.equal(route.uploadSizeGuard(route.MAX_UPLOAD_BYTES), null);

  const tooBig = route.uploadSizeGuard(route.MAX_UPLOAD_BYTES + 1);
  assert.ok(tooBig instanceof Response);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.headers.get("cache-control"), "no-store");
  const parsed = await tooBig.json();
  assert.deepEqual(Object.keys(parsed.error), ["message"]);
  assert.match(parsed.error.message, /32 MB/);
});

test("uploadSizeGuard rejects non-finite sizes", () => {
  assert.ok(route.uploadSizeGuard(Number.NaN) === null);
});

test("voiceError uses the frozen {error:{message}} shape", async () => {
  const res = route.voiceError(503, "not configured");
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { error: { message: "not configured" } });
});

test("upstreamErrorBody maps timeouts to a 502-shaped timeout message", () => {
  const timeout = new Error("The operation timed out.");
  timeout.name = "TimeoutError";
  const aborted = new Error("This operation was aborted.");
  aborted.name = "AbortError";

  const timeoutBody = route.upstreamErrorBody(timeout);
  assert.match(timeoutBody.error.message, /timed out/i);

  const abortBody = route.upstreamErrorBody(aborted);
  assert.match(abortBody.error.message, /timed out/i);
});

test("upstreamErrorBody keeps the underlying message for other failures", () => {
  const body = route.upstreamErrorBody(new Error("ECONNREFUSED"));
  assert.match(body.error.message, /ECONNREFUSED/);

  const generic = route.upstreamErrorBody("string failure");
  assert.equal(typeof generic.error.message, "string");
  assert.ok(generic.error.message.length > 0);
});

test("extractTranscriptText returns only the string text field", () => {
  assert.equal(route.extractTranscriptText({ text: "hello" }), "hello");
  assert.equal(route.extractTranscriptText({ text: "" }), "");
  assert.equal(route.extractTranscriptText({ text: "hi", language: "en" }), "hi");
});

test("extractTranscriptText yields empty string for missing or non-string text", () => {
  assert.equal(route.extractTranscriptText({}), "");
  assert.equal(route.extractTranscriptText({ text: 42 }), "");
  assert.equal(route.extractTranscriptText({ text: null }), "");
  assert.equal(route.extractTranscriptText(null), "");
  assert.equal(route.extractTranscriptText(undefined), "");
  assert.equal(route.extractTranscriptText("just a string"), "");
  assert.equal(route.extractTranscriptText([]), "");
});
