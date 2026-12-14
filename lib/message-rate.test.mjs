// Completed-message token rate: usage.output over the full duration
// (end-to-end effective rate, TTFT included — never duration - ttft,
// which bursts absurdly on buffered providers); null whenever usage or
// a duration over 500ms is missing — never fabricated.
// Individually runnable: bun test lib/message-rate.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { computeMessageRate } = await jiti.import("./message-rate.ts");

test("rate is usage.output over the full duration, TTFT included", () => {
  // 1029 output tokens over 13851.225ms — a real journal shape.
  const rate = computeMessageRate({ usage: { output: 1029 }, duration: 13851.225, ttft: 2892.225 });
  assert.equal(rate.toFixed(6), (1029 / 13.851225).toFixed(6));
});

test("rate is independent of ttft (buffered-provider burst guard)", () => {
  // 200 output tokens over 6000ms is 33.3 tok/s end-to-end, whether the
  // tokens were buffered behind a 5500ms TTFT or streamed throughout.
  const expected = (200 / 6).toFixed(6);
  assert.equal(computeMessageRate({ usage: { output: 200 }, duration: 6000, ttft: 5500 }).toFixed(6), expected);
  assert.equal(computeMessageRate({ usage: { output: 200 }, duration: 6000 }).toFixed(6), expected);
});

test("rate over a short-but-valid duration", () => {
  // 100 tokens over 800ms duration.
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
  assert.equal(computeMessageRate({ usage: { output: 200 }, duration: 500 }), null);
  assert.equal(computeMessageRate({ usage: { output: 200 }, duration: 400 }), null);
  assert.equal(computeMessageRate({ usage: { output: 200 }, duration: Number.NaN }), null);
});

test("null for missing message", () => {
  assert.equal(computeMessageRate(null), null);
  assert.equal(computeMessageRate(undefined), null);
});
