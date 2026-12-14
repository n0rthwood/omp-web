// Completed-message token rate: usage.output over generation time
// (duration - ttft when that span exceeds 500ms, else duration); null
// whenever usage or a usable duration is missing — never fabricated.
// Individually runnable: bun test lib/message-rate.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { computeMessageRate } = await jiti.import("./message-rate.ts");

test("rate uses duration - ttft generation span when it exceeds 500ms", () => {
  // 1029 output tokens over (13851.225 - 2892.226)ms — a real journal shape.
  const rate = computeMessageRate({ usage: { output: 1029 }, duration: 13851.225, ttft: 2892.225 });
  assert.ok(Math.abs(rate - 1029 / 10.959) < 1e-9, `rate=${rate}`);
});

test("rate falls back to duration when ttft is absent", () => {
  assert.equal(computeMessageRate({ usage: { output: 200 }, duration: 4000 }), 50);
});

test("rate falls back to duration when duration - ttft is <= 500ms", () => {
  // 100 tokens over 800ms duration (300ms generation span is noise).
  assert.equal(computeMessageRate({ usage: { output: 100 }, duration: 800, ttft: 500 }), 125);
});

test("null when usage output is absent or unusable", () => {
  assert.equal(computeMessageRate({ duration: 4000, ttft: 1000 }), null);
  assert.equal(computeMessageRate({ usage: {}, duration: 4000 }), null);
  assert.equal(computeMessageRate({ usage: { output: 0 }, duration: 4000 }), null);
  assert.equal(computeMessageRate({ usage: { output: "200" }, duration: 4000 }), null);
  assert.equal(computeMessageRate({ usage: null, duration: 4000 }), null);
});

test("null when duration is absent or unusable", () => {
  assert.equal(computeMessageRate({ usage: { output: 200 } }), null);
  assert.equal(computeMessageRate({ usage: { output: 200 }, duration: 0 }), null);
  assert.equal(computeMessageRate({ usage: { output: 200 }, duration: -5 }), null);
  assert.equal(computeMessageRate({ usage: { output: 200 }, duration: Number.NaN }), null);
});

test("null for missing message", () => {
  assert.equal(computeMessageRate(null), null);
  assert.equal(computeMessageRate(undefined), null);
});
