// GET /api/session-latency (issue #186): session scope returns per-turn
// detail, project/global scopes combine per-session summaries (weighted
// averages), unknown sessions 404. Session listing is stubbed at
// SessionManager.listAll (the seam session-reader loadAllSessions uses) over
// real temp journals, so the route exercises the actual journal reader.
// Individually runnable: bun test app/api/session-latency/route.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

const testAgentDir = mkdtempSync(join(tmpdir(), "omp186-route-agent-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("./route.ts");
const { SessionManager } = await jiti.import("@oh-my-pi/pi-coding-agent");
const { invalidateSessionListCache } = await jiti.import("@/lib/session-reader.ts");

const BASE = Date.UTC(2026, 0, 1, 0, 0, 0);
const TS = (sec) => new Date(BASE + sec * 1000).toISOString();
const CWD = "/tmp/latency-project";

function writeJournal(name, entries) {
  const dir = mkdtempSync(join(tmpdir(), `omp186-${name}-`));
  const file = join(dir, "session.jsonl");
  const header = { type: "session", version: 3, id: name, timestamp: TS(0), cwd: CWD };
  writeFileSync(file, [JSON.stringify(header), ...entries.map((e) => JSON.stringify(e))].join("\n") + "\n");
  return file;
}

function user(id, parentId, sec) {
  return { type: "message", id, parentId, timestamp: TS(sec), message: { role: "user", content: "ask", timestamp: BASE + sec * 1000 } };
}

function assistant(id, parentId, sec, duration, ttft, outputTokens) {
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
      duration,
      ttft,
      ...(outputTokens === undefined ? {} : { usage: { input: 10, output: outputTokens, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + outputTokens } }),
    },
  };
}

const journal1 = writeJournal("s1", [
  user("u1", null, 1),
  assistant("a1", "u1", 10, 1000, 100, 90),
  assistant("a2", "a1", 20, 3000, 300, 540),
]);
const journal2 = writeJournal("s2", [
  user("u1", null, 1),
  assistant("b1", "u1", 10, 2000, 200, 360),
]);

function sessionInfo(id, path) {
  return {
    path,
    id,
    cwd: CWD,
    title: `Session ${id}`,
    created: TS(0),
    modified: TS(30),
    messageCount: 3,
    firstMessage: "ask",
    parentSessionPath: undefined,
    status: "complete",
    size: 1000,
  };
}

/** Run `fn` with web auth disabled so the synthetic admin resolves. */
async function withAuthDisabled(fn) {
  const keys = ["OMP_WEB_PASSWORD", "OMP_WEB_USERS_FILE", "OMP_WEB_SESSIONS_FILE"];
  const saved = {};
  for (const key of keys) saved[key] = process.env[key];
  for (const key of keys) delete process.env[key];
  process.env.OMP_WEB_USERS_FILE = join(tmpdir(), `omp186-route-absent-${process.pid}.yml`);
  globalThis.__ompWebUsersCache = undefined;
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    globalThis.__ompWebUsersCache = undefined;
  }
}

before(() => {
  SessionManager.listAll = async () => [
    sessionInfo("sess-latency-1", journal1),
    sessionInfo("sess-latency-2", journal2),
  ];
});

after(() => {
  rmSync(testAgentDir, { recursive: true, force: true });
});

async function get(query) {
  return withAuthDisabled(async () => {
    invalidateSessionListCache();
    const res = await GET(new Request(`http://localhost/api/session-latency${query}`));
    return { status: res.status, body: await res.json() };
  });
}

test("session scope returns per-turn detail plus summary and by-model aggregates", async () => {
  const { status, body } = await get("?sessionId=sess-latency-1");
  assert.equal(status, 200);
  assert.equal(body.scope, "session");
  assert.equal(body.sessionId, "sess-latency-1");
  assert.equal(body.turns.length, 2);
  assert.equal(body.turns[0].durationMs, 1000);
  assert.equal(body.turns[1].ttftMs, 300);
  assert.equal(body.turns[0].outputTokens, 90);
  assert.equal(body.turns[0].tokensPerSecond, 100);
  assert.equal(body.turns[1].tokensPerSecond, 200);
  assert.equal(body.summary.turnCount, 2);
  assert.equal(body.summary.avgDurationMs, 2000);
  assert.equal(body.summary.maxDurationMs, 3000);
  assert.equal(body.summary.tpsCount, 2);
  assert.equal(body.summary.tpsAvg, 150);
  assert.equal(body.summary.tpsMax, 200);
  assert.equal(body.byModel[0].key, "prov-a/model-a");
  assert.equal(body.byModel[0].tpsAvg, 150);
  assert.equal(body.sessions.length, 1);
  assert.equal(body.sessions[0].sessionId, "sess-latency-1");
  assert.equal(body.sessions[0].summary.tpsAvg, 150);
});

test("an unknown session id is a 404", async () => {
  const { status, body } = await get("?sessionId=no-such-session");
  assert.equal(status, 404);
  assert.match(body.error, /not found/i);
});

test("cwd scope aggregates the whole project without per-turn detail", async () => {
  const { status, body } = await get(`?cwd=${encodeURIComponent(CWD)}`);
  assert.equal(status, 200);
  assert.equal(body.scope, "project");
  assert.equal(body.turns, null);
  assert.equal(body.sessions.length, 2);
  assert.equal(body.summary.turnCount, 3);
  // (1000 + 3000 + 2000) / 3, weighted by sample count.
  assert.equal(body.summary.avgDurationMs, 2000);
  assert.equal(body.summary.maxDurationMs, 3000);
  assert.equal(body.summary.tpsCount, 3);
  assert.equal(body.summary.tpsAvg, 166.7);
  assert.equal(body.summary.tpsMax, 200);
  assert.equal(body.byModel[0].turnCount, 3);
  assert.equal(body.byModel[0].tpsAvg, 166.7);
  assert.deepEqual(body.sessions.map((s) => s.summary.tpsAvg).sort((a, b) => a - b), [150, 200]);
});

test("projectRoot scope matches the cwd scope", async () => {
  const { status, body } = await get(`?projectRoot=${encodeURIComponent(CWD)}`);
  assert.equal(status, 200);
  assert.equal(body.scope, "project");
  assert.equal(body.summary.turnCount, 3);
});

test("no scope params aggregates globally over visible sessions", async () => {
  const { status, body } = await get("");
  assert.equal(status, 200);
  assert.equal(body.scope, "global");
  assert.equal(body.summary.turnCount, 3);
  assert.equal(body.sessions.length, 2);
});
