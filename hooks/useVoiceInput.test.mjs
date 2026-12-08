// #174: pure helpers of the voice-input hook — secure-context detection and
// error-message mapping. MediaRecorder wiring is intentionally not tested here.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { isVoiceCaptureSupported, mapVoiceErrorKey } = await jiti.import("./useVoiceInput.ts");

test("a secure context with getUserMedia supports capture", () => {
  assert.equal(isVoiceCaptureSupported({ isSecureContext: true, getUserMedia: () => {} }), true);
});

test("a non-secure context disables capture even when getUserMedia exists", () => {
  assert.equal(isVoiceCaptureSupported({ isSecureContext: false, getUserMedia: () => {} }), false);
});

test("a missing or non-callable getUserMedia disables capture", () => {
  assert.equal(isVoiceCaptureSupported({ isSecureContext: true }), false);
  assert.equal(isVoiceCaptureSupported({ isSecureContext: true, getUserMedia: "nope" }), false);
  assert.equal(isVoiceCaptureSupported({}), false);
});

test("transcription endpoint statuses map to dedicated keys", () => {
  assert.equal(mapVoiceErrorKey(new Error("upstream said no"), 413), "chat.voiceErrorTooLarge");
  assert.equal(mapVoiceErrorKey(new Error("no key"), 503), "chat.voiceErrorUnconfigured");
  assert.equal(mapVoiceErrorKey(new Error("bad gateway"), 502), "chat.voiceErrorUpstream");
  assert.equal(mapVoiceErrorKey(new Error("boom"), 500), "chat.voiceErrorUnknown");
});

test("microphone permission denials map to the permission key", () => {
  assert.equal(mapVoiceErrorKey(new DOMException("denied", "NotAllowedError")), "chat.voiceErrorPermission");
  assert.equal(mapVoiceErrorKey(new DOMException("denied", "SecurityError")), "chat.voiceErrorPermission");
});

test("missing capture hardware maps to the no-microphone key", () => {
  assert.equal(mapVoiceErrorKey(new DOMException("no device", "NotFoundError")), "chat.voiceErrorNoMic");
  assert.equal(mapVoiceErrorKey(new DOMException("no device", "OverconstrainedError")), "chat.voiceErrorNoMic");
});

test("fetch failures map to the network key and anything else to unknown", () => {
  assert.equal(mapVoiceErrorKey(new TypeError("Failed to fetch")), "chat.voiceErrorNetwork");
  assert.equal(mapVoiceErrorKey(new Error("boom")), "chat.voiceErrorUnknown");
  assert.equal(mapVoiceErrorKey(undefined), "chat.voiceErrorUnknown");
});
