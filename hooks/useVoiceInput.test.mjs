// #174: pure helpers of the voice-input hook — secure-context detection,
// error-message mapping, and the transcribing countdown math. MediaRecorder
// wiring is intentionally not tested here.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { isVoiceCaptureSupported, mapVoiceErrorKey, remainingFromDeadline, formatRemainingSeconds } =
  await jiti.import("./useVoiceInput.ts");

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

test("remainingFromDeadline reports fractional seconds while time remains", () => {
  assert.equal(remainingFromDeadline(5_000, 1_500), 3.5);
  assert.equal(remainingFromDeadline(2_345, 1_000), 1.345);
});

test("a passed deadline freezes the countdown at zero instead of going negative", () => {
  assert.equal(remainingFromDeadline(1_000, 1_000), 0);
  assert.equal(remainingFromDeadline(1_000, 4_000), 0);
  assert.equal(remainingFromDeadline(1_000, 1e9), 0);
});

test("a 100 ms tick loop counts down to zero and never below", () => {
  const deadlineMs = 10_000;
  let nowMs = 0;
  let previous = remainingFromDeadline(deadlineMs, nowMs);
  while (nowMs <= 12_000) {
    nowMs += 100;
    const value = remainingFromDeadline(deadlineMs, nowMs);
    assert.ok(value >= 0, `countdown went negative at now=${nowMs}: ${value}`);
    assert.ok(value <= previous, `countdown increased at now=${nowMs}: ${previous} -> ${value}`);
    previous = value;
  }
  assert.equal(previous, 0);
});

test("formatRemainingSeconds renders exactly one decimal place", () => {
  assert.equal(formatRemainingSeconds(3.456), "3.5");
  assert.equal(formatRemainingSeconds(0.04), "0.0");
  assert.equal(formatRemainingSeconds(4.7), "4.7");
  assert.equal(formatRemainingSeconds(0), "0.0");
});

test("formatRemainingSeconds clamps negatives so the display never counts below zero", () => {
  assert.equal(formatRemainingSeconds(-2.5), "0.0");
  assert.equal(formatRemainingSeconds(-0.04), "0.0");
});

test("the deadline-to-display pipeline stays at 0.0 once transcription outlives the countdown", () => {
  const deadlineMs = 3_000;
  assert.equal(formatRemainingSeconds(remainingFromDeadline(deadlineMs, 1_200)), "1.8");
  assert.equal(formatRemainingSeconds(remainingFromDeadline(deadlineMs, 3_000)), "0.0");
  assert.equal(formatRemainingSeconds(remainingFromDeadline(deadlineMs, 9_500)), "0.0");
});
