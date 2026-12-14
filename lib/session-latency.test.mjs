// Journal-derived turn latency (issue #186): per-turn duration/TTFT come
// from the timing stamps the SDK already writes on assistant records;
// missing stamps degrade honestly (derived wall-clock spans for duration,
// never an invented TTFT), aborted/retry/model-change turns keep their own
// attribution, and aggregates average over known samples only.
// Individually runnable: bun test lib/session-latency.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  deriveTurnLatencies,
  summarizeTurns,
  summarizeTurnsByModel,
  combineLatencySummaries,
  combineModelSummaries,
  latencyModelKey,
} = await jiti.import("./session-latency.ts");

const BASE = Date.UTC(2026, 0, 1, 0, 0, 0);
const TS = (sec) => new Date(BASE + sec * 1000).toISOString();

function user(id, parentId, sec) {
  return { type: "message", id, parentId, timestamp: TS(sec), message: { role: "user", content: "ask" } };
}

function assistantEntry(id, parentId, sec, messageOverrides = {}) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: TS(sec),
    message: {
      role: "assistant",
      provider: "prov-a",
      model: "model-a",
      stopReason: "stop",
      content: [{ type: "text", text: "answer" }],
      timestamp: BASE + sec * 1000,
      ...messageOverrides,
    },
  };
}

test("reported duration/ttft are used verbatim (rounded) with provider/model/stopReason", () => {
  const turns = deriveTurnLatencies([
    user("u1", null, 1),
    assistantEntry("a1", "u1", 10, { duration: 1234.6, ttft: 321.4, stopReason: "toolUse" }),
  ]);
  assert.equal(turns.length, 1);
  const turn = turns[0];
  assert.equal(turn.entryId, "a1");
  assert.equal(turn.index, 0);
  assert.equal(turn.durationMs, 1235);
  assert.equal(turn.ttftMs, 321);
  assert.equal(turn.durationSource, "reported");
  assert.equal(turn.provider, "prov-a");
  assert.equal(turn.model, "model-a");
  assert.equal(turn.stopReason, "toolUse");
  assert.equal(turn.startedAtMs, BASE + 10_000);
  assert.equal(turn.completedAt, TS(10));
  assert.equal(turn.retries, 0);
  assert.equal(turn.aborted, false);
});

test("missing duration derives from completedAt minus the message timestamp; TTFT stays missing", () => {
  const turns = deriveTurnLatencies([
    user("u1", null, 1),
    assistantEntry("a1", "u1", 16, { timestamp: BASE + 10_000, completedAt: BASE + 15_000 }),
  ]);
  assert.equal(turns[0].durationMs, 5000);
  assert.equal(turns[0].durationSource, "derived");
  assert.equal(turns[0].ttftMs, null);
  assert.equal(turns[0].startedAtMs, BASE + 10_000);
});
test("missing duration and message timestamp derive from the previous entry gap", () => {
  const turns = deriveTurnLatencies([
    user("u1", null, 12),
    assistantEntry("a1", "u1", 20, { timestamp: undefined, completedAt: undefined }),
  ]);
  assert.equal(turns[0].durationMs, 8000);
  assert.equal(turns[0].durationSource, "derived");
  assert.equal(turns[0].startedAtMs, BASE + 12_000);
});

test("a turn with no usable timing is counted but contributes no duration/TTFT sample", () => {
  const turns = deriveTurnLatencies([
    assistantEntry("a1", null, 5, { timestamp: undefined, completedAt: undefined }),
  ]);
  assert.equal(turns[0].durationMs, null);
  assert.equal(turns[0].ttftMs, null);
  assert.equal(turns[0].durationSource, "missing");
  const summary = summarizeTurns(turns);
  assert.equal(summary.turnCount, 1);
  assert.equal(summary.durationCount, 0);
  assert.equal(summary.avgDurationMs, null);
  assert.equal(summary.maxDurationMs, null);
  assert.equal(summary.missingDurationCount, 1);
  assert.equal(summary.missingTtftCount, 1);
});

test("only assistant messages become turns, in journal order", () => {
  const toolResult = {
    type: "message",
    id: "t1",
    parentId: "a1",
    timestamp: TS(15),
    message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }] },
  };
  const turns = deriveTurnLatencies([
    user("u1", null, 1),
    assistantEntry("a1", "u1", 10, { duration: 1000, ttft: 100 }),
    toolResult,
    assistantEntry("a2", "t1", 30, { duration: 2000, ttft: 200 }),
  ]);
  assert.deepEqual(turns.map((t) => t.entryId), ["a1", "a2"]);
  assert.deepEqual(turns.map((t) => t.index), [0, 1]);
});

test("aborted turns are kept and counted separately", () => {
  const turns = deriveTurnLatencies([
    user("u1", null, 1),
    assistantEntry("a1", "u1", 10, { duration: 4000, ttft: 900, stopReason: "aborted" }),
  ]);
  assert.equal(turns[0].aborted, true);
  assert.equal(turns[0].durationMs, 4000);
  const summary = summarizeTurns(turns);
  assert.equal(summary.abortedCount, 1);
  assert.equal(summary.errorCount, 0);
});

test("provider-internal retries count on the turn that recorded them", () => {
  const turns = deriveTurnLatencies([
    user("u1", null, 1),
    assistantEntry("a1", "u1", 10, {
      duration: 6000,
      ttft: 500,
      providerRetries: [
        { attempt: 1, status: 429, delayMs: 500 },
        { attempt: 2, status: 429, delayMs: 1000 },
      ],
    }),
  ]);
  assert.equal(turns[0].providerRetries, 2);
  assert.equal(turns[0].retries, 2);
  assert.equal(summarizeTurns(turns).totalRetries, 2);
});

test("a retry-recovered failure counts one retry and the replacement turn keeps its own model", () => {
  const turns = deriveTurnLatencies([
    user("u1", null, 1),
    assistantEntry("a1", "u1", 10, {
      duration: 2000,
      stopReason: "error",
      retryRecovery: {
        kind: "auto-retry",
        status: "recovered",
        attempt: 1,
        recovery: "model",
        supersededBy: { provider: "prov-b", model: "model-b" },
      },
    }),
    assistantEntry("a2", "a1", 20, {
      provider: "prov-b",
      model: "model-b",
      duration: 3000,
      ttft: 700,
    }),
  ]);
  assert.equal(turns[0].retryRecovery, true);
  assert.equal(turns[0].retries, 1);
  assert.equal(turns[0].provider, "prov-a");
  assert.equal(turns[1].provider, "prov-b");
  assert.equal(turns[1].model, "model-b");
  const summary = summarizeTurns(turns);
  assert.equal(summary.totalRetries, 1);
  assert.equal(summary.retryRecoveryCount, 1);
  assert.equal(summary.errorCount, 1);
  assert.deepEqual(
    summarizeTurnsByModel(turns).map((g) => g.key),
    ["prov-a/model-a", "prov-b/model-b"],
  );
});

test("a model_change fills provider/model only when the message lacks them", () => {
  const turns = deriveTurnLatencies([
    { type: "model_change", id: "m1", parentId: null, timestamp: TS(1), model: "prov-x/model-x" },
    assistantEntry("a1", "m1", 10, { provider: undefined, model: undefined, duration: 1000 }),
    { type: "model_change", id: "m2", parentId: "a1", timestamp: TS(11), provider: "prov-y", modelId: "model-y" },
    assistantEntry("a2", "m2", 20, { provider: undefined, model: undefined, duration: 1000 }),
    // The message's own fields always win over the tracked selector.
    assistantEntry("a3", "a2", 30, { provider: "prov-z", model: "model-z", duration: 1000 }),
  ]);
  assert.deepEqual(
    turns.map((t) => latencyModelKey(t.provider, t.model)),
    ["prov-x/model-x", "prov-y/model-y", "prov-z/model-z"],
  );
});

test("summary averages and maxima skip missing samples", () => {
  const turns = deriveTurnLatencies([
    assistantEntry("a1", null, 10, { duration: 1000, ttft: 100 }),
    assistantEntry("a2", "a1", 20, { duration: 3000 }),
    assistantEntry("a3", "a2", 20, { timestamp: undefined, completedAt: undefined, ttft: 200 }),
  ]);
  const summary = summarizeTurns(turns);
  assert.equal(summary.turnCount, 3);
  assert.equal(summary.durationCount, 2);
  assert.equal(summary.avgDurationMs, 2000);
  assert.equal(summary.maxDurationMs, 3000);
  assert.equal(summary.ttftCount, 2);
  assert.equal(summary.avgTtftMs, 150);
  assert.equal(summary.maxTtftMs, 200);
  assert.equal(summary.missingDurationCount, 1);
  assert.equal(summary.missingTtftCount, 1);
});

test("combining session summaries weights averages by sample count, never by averaging averages", () => {
  const one = summarizeTurns(deriveTurnLatencies([
    assistantEntry("a1", null, 10, { duration: 1000, ttft: 100 }),
  ]));
  const three = summarizeTurns(deriveTurnLatencies([
    assistantEntry("b1", null, 10, { duration: 3000, ttft: 300 }),
    assistantEntry("b2", "b1", 20, { duration: 3000, ttft: 300 }),
    assistantEntry("b3", "b2", 30, { duration: 3000, ttft: 300 }),
  ]));
  const combined = combineLatencySummaries([one, three]);
  assert.equal(combined.turnCount, 4);
  assert.equal(combined.avgDurationMs, 2500);
  assert.equal(combined.maxDurationMs, 3000);
  assert.equal(combined.avgTtftMs, 250);
});

test("per-model summaries combine across sessions by provider/model key", () => {
  const byModelA = summarizeTurnsByModel(deriveTurnLatencies([
    assistantEntry("a1", null, 10, { duration: 1000, ttft: 100 }),
    assistantEntry("a2", "a1", 20, { provider: "prov-b", model: "model-b", duration: 5000 }),
  ]));
  const byModelB = summarizeTurnsByModel(deriveTurnLatencies([
    assistantEntry("b1", null, 10, { duration: 3000, ttft: 300 }),
  ]));
  const combined = combineModelSummaries([byModelA, byModelB]);
  assert.equal(combined.length, 2);
  const provA = combined.find((g) => g.key === "prov-a/model-a");
  assert.equal(provA.turnCount, 2);
  assert.equal(provA.avgDurationMs, 2000);
  assert.equal(provA.maxDurationMs, 3000);
  assert.equal(combined[0].key, "prov-a/model-a");
});

test("an empty journal derives an all-zero summary with null averages", () => {
  const summary = summarizeTurns(deriveTurnLatencies([]));
  assert.equal(summary.turnCount, 0);
  assert.equal(summary.avgDurationMs, null);
  assert.equal(summary.avgTtftMs, null);
  assert.equal(summary.maxDurationMs, null);
  assert.equal(summary.totalRetries, 0);
  assert.equal(summary.tpsCount, 0);
  assert.equal(summary.tpsAvg, null);
  assert.equal(summary.tpsMax, null);
  assert.deepEqual(summarizeTurnsByModel([]), []);
});

test("tok/s is the effective end-to-end rate over the full duration and usage.output", () => {
  const turns = deriveTurnLatencies([
    assistantEntry("a1", null, 10, { duration: 6000, ttft: 1000, usage: { output: 200 } }),
  ]);
  assert.equal(turns[0].outputTokens, 200);
  // 200 / 6.0s full duration (ttft does not shrink the window).
  assert.equal(turns[0].tokensPerSecond, 33.3);
  const summary = summarizeTurns(turns);
  assert.equal(summary.tpsCount, 1);
  assert.equal(summary.tpsAvg, 33.3);
  assert.equal(summary.tpsMax, 33.3);
});

test("tok/s is unchanged by ttft presence or size", () => {
  const turns = deriveTurnLatencies([
    assistantEntry("a1", null, 10, { duration: 6000, usage: { output: 200 } }),
    assistantEntry("a2", "a1", 20, { duration: 1400, ttft: 1000, usage: { output: 140 } }),
  ]);
  assert.equal(turns[0].tokensPerSecond, 33.3);
  assert.equal(turns[1].tokensPerSecond, 100);
});

test("tok/s stays null without usable usage or a long enough window", () => {
  const turns = deriveTurnLatencies([
    assistantEntry("a1", null, 10, { duration: 6000, ttft: 1000 }),
    assistantEntry("a2", "a1", 20, { duration: 400, ttft: 100, usage: { output: 50 } }),
    assistantEntry("a3", "a2", 30, { duration: 6000, ttft: 1000, usage: { input: 10 } }),
    assistantEntry("a4", "a3", 40, { duration: 6000, ttft: 1000, usage: { output: -5 } }),
    assistantEntry("a5", "a4", 50, { duration: 6000, ttft: 1000, usage: "nope" }),
  ]);
  assert.deepEqual(turns.map((t) => t.tokensPerSecond), [null, null, null, null, null]);
  assert.deepEqual(turns.map((t) => t.outputTokens), [null, 50, null, null, null]);
  const summary = summarizeTurns(turns);
  assert.equal(summary.tpsCount, 0);
  assert.equal(summary.tpsAvg, null);
  assert.equal(summary.tpsMax, null);
});

test("tok/s derives from a wall-clock derived duration too", () => {
  const turns = deriveTurnLatencies([
    assistantEntry("a1", null, 16, { timestamp: BASE + 10_000, completedAt: BASE + 15_000, usage: { output: 250 } }),
  ]);
  assert.equal(turns[0].durationSource, "derived");
  assert.equal(turns[0].tokensPerSecond, 50);
});

test("tps aggregates skip missing samples, combine count-weighted, and ride by-model rows", () => {
  const one = summarizeTurns(deriveTurnLatencies([
    assistantEntry("a1", null, 10, { duration: 6000, ttft: 1000, usage: { output: 200 } }),
    assistantEntry("a2", "a1", 20, { duration: 6000, ttft: 1000 }),
  ]));
  assert.equal(one.tpsCount, 1);
  assert.equal(one.tpsAvg, 33.3);
  const threeTurns = deriveTurnLatencies([
    assistantEntry("b1", null, 10, { duration: 2000, ttft: 1000, usage: { output: 100 } }),
    assistantEntry("b2", "b1", 20, { duration: 2000, ttft: 1000, usage: { output: 100 } }),
    assistantEntry("b3", "b2", 30, { duration: 2000, ttft: 1000, usage: { output: 300 } }),
  ]);
  const three = summarizeTurns(threeTurns);
  assert.equal(three.tpsAvg, 83.3);
  assert.equal(three.tpsMax, 150);
  const combined = combineLatencySummaries([one, three]);
  assert.equal(combined.tpsCount, 4);
  assert.equal(combined.tpsAvg, 70.8);
  assert.equal(combined.tpsMax, 150);
  const byModel = summarizeTurnsByModel([...deriveTurnLatencies([
    assistantEntry("a1", null, 10, { duration: 6000, ttft: 1000, usage: { output: 200 } }),
  ]), ...threeTurns]);
  assert.equal(byModel[0].tpsCount, 4);
  assert.equal(byModel[0].tpsAvg, 70.8);
  const combinedByModel = combineModelSummaries([summarizeTurnsByModel(threeTurns)]);
  assert.equal(combinedByModel[0].tpsAvg, 83.3);
});
