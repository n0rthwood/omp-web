// #212 POST /api/sessions/[id]/smart-todo/answer: shape validation, journal
// pre-validation (unknown / already answered), and host command dispatch.
// rpc-manager / session-reader / web-session-guard are stubbed at their
// seams; the journal scan (readNewestSmartTodo) is real.
// Individually runnable: bun test app/api/sessions/\[id\]/smart-todo/answer/route.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test, afterAll } from "bun:test";

const workDir = mkdtempSync(join(tmpdir(), "omp212-answer-"));
const journalFile = join(workDir, "sess-212.jsonl");

const fixture = { session: null, filePath: journalFile };

const realRpc = await import("@/lib/rpc-manager");
mock.module("@/lib/rpc-manager", () => ({
  ...realRpc,
  getRpcSession: () => fixture.session,
  startRpcSession: async () => ({ session: fixture.session }),
}));
mock.module("@/lib/session-reader", () => ({
  resolveSessionPath: async () => fixture.filePath,
}));
mock.module("@/lib/web-session-guard", () => ({
  requireVisibleSession: async () => null,
}));

const { POST } = await import("./route.ts");
const { parseSmartTodoAnswerBody, findSmartTodoDecision } = await import("@/lib/smart-todo-answer");

afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const TS = (sec) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString();

function writeJournal(decisions) {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "sess-212", timestamp: TS(0), cwd: workDir }),
    JSON.stringify({
      type: "custom",
      customType: "smart-todo-state",
      timestamp: TS(1),
      data: { nodes: [], decisions },
    }),
  ];
  writeFileSync(journalFile, lines.join("\n") + "\n");
}

function fakeSession(sendImpl) {
  const calls = [];
  return {
    sessionFile: "",
    isAlive: () => true,
    send: async (command) => {
      calls.push(command);
      return sendImpl ? sendImpl(command) : { handled: true, decisionId: command.decisionId };
    },
    calls,
  };
}

function post(body) {
  return new Request("http://localhost/api/sessions/sess-212/smart-todo/answer", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("parseSmartTodoAnswerBody rejects empty / malformed input", () => {
  assert.throws(() => parseSmartTodoAnswerBody(null), /JSON object/);
  assert.throws(() => parseSmartTodoAnswerBody({ decisionId: "", answer: "x" }), /decisionId/);
  assert.throws(() => parseSmartTodoAnswerBody({ decisionId: "d 1", answer: "x" }), /single token/);
  assert.throws(() => parseSmartTodoAnswerBody({ decisionId: "d1", answer: "  " }), /answer/);
  assert.deepEqual(parseSmartTodoAnswerBody({ decisionId: " d1 ", answer: " yes " }), { decisionId: "d1", answer: "yes" });
});

test("findSmartTodoDecision reads decisions from the newest state", () => {
  assert.equal(findSmartTodoDecision(null, "d1"), null);
  assert.equal(findSmartTodoDecision({ decisions: [{ id: "d1", status: "open" }] }, "d9"), null);
  assert.equal(findSmartTodoDecision({ decisions: [{ id: "d1", status: "open" }] }, "d1")?.status, "open");
});

test("open decision dispatches smart_todo_answer and returns success", async () => {
  writeJournal([{ id: "d1", status: "open", question: "host?" }]);
  fixture.session = fakeSession();
  const res = await POST(post({ decisionId: "d1", answer: "host A" }), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true, data: { decisionId: "d1", handled: true } });
  assert.deepEqual(fixture.session.calls, [{ type: "smart_todo_answer", decisionId: "d1", answer: "host A" }]);
});

test("unknown and already-answered decisions fail loudly without dispatching", async () => {
  writeJournal([{ id: "d1", status: "answered", question: "host?", answer: "host A" }]);
  fixture.session = fakeSession();
  const unknown = await POST(post({ decisionId: "d9", answer: "x" }), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(unknown.status, 404);
  assert.match((await unknown.json()).error, /Unknown owner decision/);
  const duplicate = await POST(post({ decisionId: "d1", answer: "again" }), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(duplicate.status, 409);
  assert.match((await duplicate.json()).error, /already answered/);
  assert.equal(fixture.session.calls.length, 0);
});

test("empty answer is a 400 and a handled:false host result is a 422", async () => {
  writeJournal([{ id: "d1", status: "open", question: "host?" }]);
  fixture.session = fakeSession();
  const empty = await POST(post({ decisionId: "d1", answer: "" }), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(empty.status, 400);
  fixture.session = fakeSession(() => ({ handled: false }));
  const unhandled = await POST(post({ decisionId: "d1", answer: "host A" }), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(unhandled.status, 422);
});
