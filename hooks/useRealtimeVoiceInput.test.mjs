// #193: pure helpers of the realtime voice-input hook — s16le conversion,
// the streaming linear resampler, the frame buffer, wire bytes, and the
// same-origin WS URL. Microphone/WebSocket wiring is intentionally not tested
// here (same policy as useVoiceInput.test.mjs).
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  TARGET_SAMPLE_RATE,
  FRAME_SAMPLES,
  FRAME_BYTES,
  REALTIME_VOICE_LANGUAGE,
  realtimeVoiceSocketUrl,
  float32ToInt16Pcm,
  int16FrameToBytes,
  createLinearResampler,
  createPcmFramer,
} = await jiti.import("./useRealtimeVoiceInput.ts");
const hookSource = await readFile(new URL("./useRealtimeVoiceInput.ts", import.meta.url), "utf8");

test("frame constants describe 160 ms of 16 kHz mono s16le audio", () => {
  assert.equal(TARGET_SAMPLE_RATE, 16000);
  assert.equal(FRAME_SAMPLES, 2560);
  assert.equal(FRAME_BYTES, 5120);
  assert.equal(FRAME_BYTES, FRAME_SAMPLES * 2);
  assert.equal(REALTIME_VOICE_LANGUAGE, "Chinese");
});

test("realtimeVoiceSocketUrl upgrades the protocol to ws/wss on the same host", () => {
  assert.equal(
    realtimeVoiceSocketUrl({ protocol: "http:", host: "omp.local:5010" }),
    "ws://omp.local:5010/api/voice/realtime-ws",
  );
  assert.equal(
    realtimeVoiceSocketUrl({ protocol: "https:", host: "omp.local" }),
    "wss://omp.local/api/voice/realtime-ws",
  );
});

test("the realtime hook only ever dials same-origin paths (#193)", () => {
  assert.match(hookSource, /"\/api\/voice\/realtime-ws"/);
  assert.match(hookSource, /"\/api\/voice\/polish"/);
  assert.match(hookSource, /"\/voice-pcm-worklet\.js"/);
  assert.doesNotMatch(hookSource, /joysort\.cn/);
  assert.doesNotMatch(hookSource, /https?:\/\//);
});

test("float32ToInt16Pcm clamps, rounds and keeps the sign", () => {
  const pcm = float32ToInt16Pcm(Float32Array.from([0, 0.5, 1, -1, 2, -2]));
  assert.deepEqual([...pcm], [0, Math.round(0.5 * 32767), 32767, -32767, 32767, -32767]);
});

test("float32ToInt16Pcm rounds sub-LSB noise to silence", () => {
  const pcm = float32ToInt16Pcm(Float32Array.from([0.5 / 32767, -0.4 / 32767]));
  assert.deepEqual([...pcm], [0, 0]);
});

test("createLinearResampler at equal rates emits each input sample exactly once across chunks", () => {
  const resampler = createLinearResampler(16000, 16000);
  // The final sample of every chunk waits for its right neighbour, so a
  // constant stream keeps a one-sample lag instead of duplicating samples.
  assert.deepEqual([...resampler.process(Float32Array.from([0.25, 0.5, 0.75]))], [0.25, 0.5]);
  assert.deepEqual([...resampler.process(Float32Array.from([1]))], [0.75]);
  assert.deepEqual([...resampler.process(Float32Array.from([-0.5]))], [1]);
  assert.equal(resampler.process(new Float32Array(0)).length, 0);
});

test("createLinearResampler downsamples 48 kHz to 16 kHz with linear interpolation", () => {
  const resampler = createLinearResampler(48000, 16000);
  const input = new Float32Array(48);
  for (let i = 0; i < 48; i++) input[i] = i; // ramp 0..47
  const out = resampler.process(input);
  // Output sample n reads input position 3n; position 48 is not available yet.
  assert.equal(out.length, 16);
  assert.equal(out[0], 0);
  assert.equal(out[1], 3);
  assert.equal(out[15], 45);
});

test("createLinearResampler upsamples with interpolation and stays continuous across chunks", () => {
  const resampler = createLinearResampler(8000, 16000);
  assert.deepEqual([...resampler.process(Float32Array.from([0, 1]))], [0, 0.5]);
  const second = resampler.process(Float32Array.from([2]));
  assert.equal(second.length, 2);
  assert.equal(second[0], 1);
  assert.equal(second[1], 1.5);
});

test("a 48 kHz ramp resamples to an exact 16 kHz ramp through arbitrary chunk sizes", () => {
  const resampler = createLinearResampler(48000, 16000);
  const emitted = [];
  const input = [];
  for (let i = 0; i < 48000; i++) input.push(i / 48000); // one second, 0..~1
  for (let i = 0; i < input.length; i += 480) {
    for (const value of resampler.process(Float32Array.from(input.slice(i, i + 480)))) {
      emitted.push(value);
    }
  }
  assert.equal(emitted.length, 16000); // the one unpairable input sample is carried, not emitted
  for (let n = 0; n < emitted.length; n++) {
    // float32 storage of the ramp bounds precision well above 1e-9.
    assert.ok(Math.abs(emitted[n] - n / 16000) < 1e-6, `sample ${n} drifted: ${emitted[n]}`);
  }
});

test("createLinearResampler degenerates to pass-through for degenerate rates", () => {
  const resampler = createLinearResampler(0, 16000);
  assert.deepEqual([...resampler.process(Float32Array.from([1, 2, 3]))], [1, 2]);
});

test("createPcmFramer emits fixed frames and carries the remainder", () => {
  const framer = createPcmFramer(4);
  assert.deepEqual(framer.process(Int16Array.from([1, 2])), []);
  assert.deepEqual([...framer.process(Int16Array.from([3, 4, 5, 6, 7]))[0]], [1, 2, 3, 4]);
  assert.deepEqual([...framer.process(Int16Array.from([8, 9, 10, 11]))[0]], [5, 6, 7, 8]);
  assert.deepEqual([...framer.process(Int16Array.from([12, 13, 14, 15]))[0]], [9, 10, 11, 12]);
  assert.deepEqual(framer.process(new Int16Array(0)), []);
  assert.deepEqual([...framer.process(Int16Array.from([16]))[0]], [13, 14, 15, 16]);
});

test("createPcmFramer defaults to the realtime frame size", () => {
  const framer = createPcmFramer();
  const frames = framer.process(new Int16Array(16000)); // one second of audio
  assert.equal(frames.length, 6); // 6 × 2560 = 15360 samples; the rest is carried
  for (const frame of frames) assert.equal(frame.length, FRAME_SAMPLES);
});

test("int16FrameToBytes writes little-endian s16le bytes on every platform", () => {
  const bytes = int16FrameToBytes(Int16Array.from([1, -1, 256, -256]));
  assert.deepEqual([...bytes], [1, 0, 0xff, 0xff, 0, 1, 0, 0xff]);
});

test("the chunk pipeline lands at exactly one 5120-byte frame per 160 ms of audio", () => {
  const resampler = createLinearResampler(48000, TARGET_SAMPLE_RATE);
  const framer = createPcmFramer();
  const frameBytes = [];
  for (let chunk = 0; chunk < 10; chunk++) {
    const resampled = resampler.process(new Float32Array(4800)); // 100 ms per worklet chunk
    for (const frame of framer.process(float32ToInt16Pcm(resampled))) {
      frameBytes.push(int16FrameToBytes(frame).length);
    }
  }
  assert.equal(frameBytes.length, 6); // one second → six full 160 ms frames
  for (const length of frameBytes) assert.equal(length, FRAME_BYTES);
});
