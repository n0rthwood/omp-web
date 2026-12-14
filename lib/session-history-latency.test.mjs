// Journal integration for turn latency (issue #186): readSessionLatencyStats
// derives from the active branch's spine metadata, memoizes on the journal
// stat identity, and refreshes after an append — never from stats.db.
// Individually runnable: bun test lib/session-history-latency.test.mjs
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const testAgentDir = mkdtempSync(join(tmpdir(), "omp186-agent-"));
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = testAgentDir;
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { readSessionLatencyStats, invalidateJournalIndex } = await jiti.import("./session-history.ts");
after(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  rmSync(testAgentDir, { recursive: true, force: true });
});

const BASE = Date.UTC(2026, 0, 1, 0, 0, 0);
const TS = (sec) => new Date(BASE + sec * 1000).toISOString();

function header() {
  return { type: "session", version: 3, id: "sess-latency", timestamp: TS(0), cwd: "/tmp/project" };
}

function user(id, parentId, sec, text = "ask") {
  return { type: "message", id, parentId, timestamp: TS(sec), message: { role: "user", content: text, timestamp: BASE + sec * 1000 } };
}

function assistant(id, parentId, sec, messageOverrides = {}) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: TS(sec),
    message: {
      role: "assistant",
      provider: "prov-a",
      model: "model-a",
      content: [{ type: "text", text: "answer" }],
      timestamp: BASE + sec * 1000,
      stopReason: "stop",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      ...messageOverrides,
    },
  };
}

function journal(entries) {
  const dir = mkdtempSync(join(tmpdir(), "omp186-latency-"));
  const file = join(dir, "session.jsonl");
  const lines = [JSON.stringify(header()), ...entries.map((e) => JSON.stringify(e))];
  writeFileSync(file, lines.join("\n") + "\n");
  return { dir, file };
}

function cleanup(ctx) {
  invalidateJournalIndex(ctx.file);
  rmSync(ctx.dir, { recursive: true, force: true });
}

test("derives turns, summary, and by-model aggregates from journal timing stamps", async () => {
  const ctx = journal([
    user("u1", null, 1),
    assistant("a1", "u1", 10, {
      duration: 4000,
      ttft: 800,
      stopReason: "toolUse",
      usage: { input: 10, output: 320, cacheRead: 0, cacheWrite: 0, totalTokens: 330 },
      providerRetries: [{ attempt: 1, status: 429, delayMs: 500 }],
    }),
    // Model changed before this turn; the message carries the new model.
    { type: "model_change", id: "m1", parentId: "a1", timestamp: TS(11), model: "prov-b/model-b" },
    assistant("a2", "m1", 20, {
      provider: "prov-b",
      model: "model-b",
      // No reported duration: derived from completedAt - message timestamp.
      completedAt: BASE + 25_000,
      ttft: 1200,
      stopReason: "aborted",
    }),
  ]);
  try {
    const stats = await readSessionLatencyStats(ctx.file);
    assert.equal(stats.turns.length, 2);
    assert.equal(stats.turns[0].durationMs, 4000);
    assert.equal(stats.turns[0].ttftMs, 800);
    assert.equal(stats.turns[0].durationSource, "reported");
    assert.equal(stats.turns[0].retries, 1);
    assert.equal(stats.turns[1].durationMs, 5000);
    assert.equal(stats.turns[1].durationSource, "derived");
    assert.equal(stats.turns[1].aborted, true);
    assert.equal(stats.summary.turnCount, 2);
    assert.equal(stats.summary.avgDurationMs, 4500);
    assert.equal(stats.summary.maxDurationMs, 5000);
    assert.equal(stats.summary.avgTtftMs, 1000);
    assert.equal(stats.turns[0].outputTokens, 320);
    assert.equal(stats.turns[0].tokensPerSecond, 100);
    assert.equal(stats.turns[1].tokensPerSecond, 1.3);
    assert.equal(stats.summary.tpsCount, 2);
    assert.equal(stats.summary.tpsMax, 100);
    assert.equal(stats.byModel.find((g) => g.key === "prov-a/model-a").tpsAvg, 100);
    assert.equal(stats.summary.totalRetries, 1);
    assert.equal(stats.summary.abortedCount, 1);
    assert.deepEqual(
      stats.byModel.map((g) => [g.key, g.turnCount]),
      [["prov-a/model-a", 1], ["prov-b/model-b", 1]],
    );
  } finally {
    cleanup(ctx);
  }
});

test("a retry-recovered failure and its replacement model are both attributed", async () => {
  const ctx = journal([
    user("u1", null, 1),
    assistant("a1", "u1", 10, {
      duration: 1500,
      stopReason: "error",
      retryRecovery: { kind: "auto-retry", status: "recovered", attempt: 1, recovery: "model", supersededBy: { provider: "prov-b", model: "model-b" } },
    }),
    assistant("a2", "a1", 20, { provider: "prov-b", model: "model-b", duration: 2500, ttft: 600 }),
  ]);
  try {
    const stats = await readSessionLatencyStats(ctx.file);
    assert.equal(stats.turns[0].retryRecovery, true);
    assert.equal(stats.summary.totalRetries, 1);
    assert.equal(stats.summary.errorCount, 1);
    assert.equal(stats.byModel.find((g) => g.key === "prov-b/model-b").avgDurationMs, 2500);
  } finally {
    cleanup(ctx);
  }
});

test("stats are memoized on the journal stat and rebuilt after an append", async () => {
  const ctx = journal([
    user("u1", null, 1),
    assistant("a1", "u1", 10, { duration: 1000, ttft: 100 }),
  ]);
  try {
    const first = await readSessionLatencyStats(ctx.file);
    const second = await readSessionLatencyStats(ctx.file);
    assert.equal(second, first); // same memoized object, no re-derivation
    appendFileSync(ctx.file, JSON.stringify(assistant("a2", "a1", 30, { duration: 3000, ttft: 300 })) + "\n");
    const third = await readSessionLatencyStats(ctx.file);
    assert.notEqual(third, first);
    assert.equal(third.turns.length, 2);
    assert.equal(third.summary.avgDurationMs, 2000);
    assert.equal(third.summary.maxDurationMs, 3000);
  } finally {
    cleanup(ctx);
  }
});

test("turns on an abandoned branch are excluded from the active-branch stats", async () => {
  const ctx = journal([
    user("u1", null, 1),
    assistant("a1", "u1", 10, { duration: 1000, ttft: 100 }),
    // Abandoned alternative reply, then the branch continues from a1.
    assistant("aAlt", "a1", 15, { duration: 99999, ttft: 9999 }),
    assistant("a2", "a1", 20, { duration: 2000, ttft: 200 }),
    user("u2", "a2", 21),
    assistant("a3", "u2", 30, { duration: 3000, ttft: 300 }),
  ]);
  try {
    const stats = await readSessionLatencyStats(ctx.file);
    assert.deepEqual(stats.turns.map((t) => t.entryId), ["a1", "a2", "a3"]);
    assert.equal(stats.summary.maxDurationMs, 3000);
    assert.equal(stats.summary.avgDurationMs, 2000);
  } finally {
    cleanup(ctx);
  }
});

test("a missing journal yields undefined, and an empty journal yields zeroed stats", async () => {
  const missing = join(mkdtempSync(join(tmpdir(), "omp186-missing-")), "nope.jsonl");
  assert.equal(await readSessionLatencyStats(missing), undefined);

  const ctx = journal([user("u1", null, 1)]);
  try {
    const stats = await readSessionLatencyStats(ctx.file);
    assert.equal(stats.turns.length, 0);
    assert.equal(stats.summary.turnCount, 0);
    assert.equal(stats.summary.avgDurationMs, null);
    assert.deepEqual(stats.byModel, []);
  } finally {
    cleanup(ctx);
  }
});
