// Smart TODO v2 POST /api/sessions/[id]/smart-todo/answer: shape
// validation (inputEventId / expectedThreadSeq), journal pre-validation
// (unknown decision, waiting_agent / resolved 409, duplicate
// inputEventId idempotency, stale expectedThreadSeq 409) and host
// command dispatch with the owner source identity.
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

const fixture = { session: null };

const realRpc = await import("@/lib/rpc-manager");
mock.module("@/lib/rpc-manager", () => ({
  ...realRpc,
  getRpcSession: () => fixture.session,
  startRpcSession: async () => ({ session: fixture.session }),
}));
mock.module("@/lib/session-reader", () => ({
  resolveSessionPath: async () => journalFile,
}));
mock.module("@/lib/web-session-guard", () => ({
  requireVisibleSession: async () => null,
}));

const { POST } = await import("./route.ts");
const {
  parseSmartTodoAnswerBody, findSmartTodoDecision, decisionStatus, isAnswerableDecision,
  decisionThreadSeq, findCommittedAnswer, stateThreadVersion, threadMessageIdFor, MAX_DECISION_ANSWER_CHARS,
} = await import("@/lib/smart-todo-answer");

afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const TS = (sec) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString();

/** A v3-shaped snapshot; `overrides.decisions` wins verbatim. */
function writeJournal(overrides = {}) {
  const state = {
    version: 3,
    seq: 50,
    revision: 3,
    branchId: "br-1",
    goalId: "g-1",
    versions: { threadVersion: 5, controlVersion: 1, inputWatermark: 50 },
    nodes: [],
    decisions: [
      {
        id: "d1", intentKey: "decision::t1.2:", question: "Which floor?", why: "owner knows", options: ["30", "24"],
        whoMustAct: "owner", resolutionType: "subjective_judgement", status: "waiting_owner", thread: [], seq: 30,
      },
    ],
    ...overrides,
  };
  writeFileSync(journalFile, [
    JSON.stringify({ type: "session", version: 3, id: "sess-212", timestamp: TS(0), cwd: workDir }),
    JSON.stringify({ type: "custom", customType: "smart-todo-state", timestamp: TS(1), data: state }),
  ].join("\n") + "\n");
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

const answer = (over = {}) => ({ decisionId: "d1", answer: "host A", inputEventId: "evt-1", expectedThreadSeq: 0, branchId: "br-1", goalId: "g-1", ...over });

test("parseSmartTodoAnswerBody validates v3 fields", () => {
  assert.throws(() => parseSmartTodoAnswerBody(null), /JSON object/);
  assert.throws(() => parseSmartTodoAnswerBody({ decisionId: "", answer: "x", inputEventId: "e1" }), /decisionId/);
  assert.throws(() => parseSmartTodoAnswerBody({ decisionId: "d 1", answer: "x", inputEventId: "e1" }), /single token/);
  assert.throws(() => parseSmartTodoAnswerBody({ decisionId: "d1", answer: "  ", inputEventId: "e1" }), /answer/);
  assert.throws(() => parseSmartTodoAnswerBody({ decisionId: "d1", answer: "x" }), /inputEventId/);
  assert.throws(() => parseSmartTodoAnswerBody({ decisionId: "d1", answer: "x", inputEventId: "  " }), /inputEventId/);
  assert.throws(() => parseSmartTodoAnswerBody({ decisionId: "d1", answer: "x", inputEventId: "e 1" }), /single token/);
  assert.throws(() => parseSmartTodoAnswerBody(answer({ expectedThreadSeq: -1 })), /non-negative integer/);
  assert.throws(() => parseSmartTodoAnswerBody(answer({ expectedThreadSeq: 1.5 })), /non-negative integer/);
  assert.throws(() => parseSmartTodoAnswerBody(answer({ ownerMessageId: "m 1" })), /ownerMessageId/);
  assert.throws(() => parseSmartTodoAnswerBody(answer({ answer: "x".repeat(MAX_DECISION_ANSWER_CHARS + 1) })), new RegExp(`at most ${MAX_DECISION_ANSWER_CHARS} characters`), "the reducer's MAX_DECISION_ANSWER_CHARS is the limit");
  assert.equal(parseSmartTodoAnswerBody(answer({ answer: "x".repeat(MAX_DECISION_ANSWER_CHARS) })).answer.length, MAX_DECISION_ANSWER_CHARS);
  const parsed = parseSmartTodoAnswerBody(answer({ expectedThreadSeq: 3, ownerMessageId: "m1", branchId: "b1", goalId: "g1" }));
  assert.deepEqual(parsed, { decisionId: "d1", answer: "host A", inputEventId: "evt-1", expectedThreadSeq: 3, ownerMessageId: "m1", branchId: "b1", goalId: "g1" });
  assert.equal(parseSmartTodoAnswerBody({ decisionId: "d1", answer: "x", inputEventId: "e1" }).expectedThreadSeq, undefined, "expectedThreadSeq stays optional at parse level; v3 enforcement is in requireAnswerScope");
  assert.equal(parseSmartTodoAnswerBody(answer()).expectedThreadSeq, 0);
});

test("decision helpers normalize v3 and legacy statuses", () => {
  assert.equal(decisionStatus({ status: "waiting_owner" }), "waiting_owner");
  assert.equal(decisionStatus({ status: "answered" }), "answered");
  assert.equal(decisionStatus({}), "unknown");
  assert.ok(isAnswerableDecision({ status: "waiting_owner" }), "waiting_owner is answerable");
  assert.ok(isAnswerableDecision({ status: "open" }), "legacy open is answerable");
  assert.equal(isAnswerableDecision({ status: "waiting_agent" }), false);
  assert.equal(isAnswerableDecision({ status: "resolved" }), false);
  assert.equal(isAnswerableDecision({ status: "answered" }), false);
  assert.equal(decisionThreadSeq({ thread: [] }), 0);
  assert.equal(decisionThreadSeq({ thread: [{ seq: 4 }, { seq: 9 }] }), 9);
  assert.equal(decisionThreadSeq({}), 0);
  assert.equal(threadMessageIdFor("d1", 9), "d1:9");
  assert.equal(stateThreadVersion({ versions: { threadVersion: 5 } }), 5);
  assert.equal(stateThreadVersion({ versions: {} }), undefined);
  assert.equal(stateThreadVersion({}), undefined);
});

test("findCommittedAnswer matches the owner source identity on thread evidence", () => {
  const decision = { id: "d1", thread: [{ seq: 41, role: "owner", text: "host A", evidence: "evt-1" }] };
  assert.deepEqual(findCommittedAnswer(decision, "evt-1"), { threadMessageId: "d1:41", threadMessageSeq: 41, text: "host A" });
  assert.deepEqual(findCommittedAnswer(decision, "evt-2", "evt-1"), { threadMessageId: "d1:41", threadMessageSeq: 41, text: "host A" });
  assert.equal(findCommittedAnswer(decision, "evt-2"), null);
  assert.equal(findCommittedAnswer({ id: "d1", thread: [] }, "evt-1"), null);
});

test("findSmartTodoDecision reads decisions from the newest state", () => {
  assert.equal(findSmartTodoDecision(null, "d1"), null);
  assert.equal(findSmartTodoDecision({ decisions: [{ id: "d1", status: "open" }] }, "d9"), null);
  assert.equal(findSmartTodoDecision({ decisions: [{ id: "d1", status: "open" }] }, "d1")?.status, "open");
});

test("waiting_owner answer dispatches with inputEventId and returns the committed thread message", async () => {
  writeJournal();
  fixture.session = fakeSession((command) => ({
    handled: true,
    decisionId: command.decisionId,
    threadMessageId: "d1:41",
    threadMessageSeq: 41,
    threadVersion: 6,
  }));
  const res = await POST(post(answer()), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    success: true,
    data: { decisionId: "d1", handled: true, inputEventId: "evt-1", threadMessageId: "d1:41", threadMessageSeq: 41, threadVersion: 6 },
  });
  assert.deepEqual(fixture.session.calls, [
    { type: "smart_todo_answer", decisionId: "d1", answer: "host A", inputEventId: "evt-1", ownerMessageId: "evt-1", expectedThreadSeq: 0, branchId: "br-1", goalId: "g-1" },
  ]);
});

test("v3 answers require scope; a scope mismatch is a 409 even at a matching thread seq", async () => {
  writeJournal();
  fixture.session = fakeSession();
  const missing = await POST(post({ decisionId: "d1", answer: "host A", inputEventId: "evt-1" }), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /branchId is required/);
  const wrongGoal = await POST(post(answer({ goalId: "g-other", expectedThreadSeq: 0 })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(wrongGoal.status, 409);
  assert.match((await wrongGoal.json()).error, /goalId mismatch/);
  const wrongBranch = await POST(post(answer({ branchId: "br-other", expectedThreadSeq: 0 })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(wrongBranch.status, 409);
  assert.match((await wrongBranch.json()).error, /branchId mismatch/);
  assert.equal(fixture.session.calls.length, 0, "no dispatch for missing or mismatched scope");
});

test("a host result that never committed is not a 200: committed:false maps to 409/422, bare handled to 422", async () => {
  writeJournal();
  fixture.session = fakeSession(() => ({ handled: true, committed: false, error: "stale expectedThreadSeq for d1: expected 0" }));
  const conflict = await POST(post(answer()), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(conflict.status, 409);
  fixture.session = fakeSession(() => ({ handled: true, committed: false, error: "Smart TODO did not commit an answer for d1" }));
  const uncommitted = await POST(post(answer()), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(uncommitted.status, 422);
  // Legacy bare handled:true with no thread id and no journal commit.
  fixture.session = fakeSession(() => ({ handled: true }));
  const bare = await POST(post(answer()), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(bare.status, 422);
});

test("waiting_owner answer with matching expectedThreadSeq dispatches", async () => {
  writeJournal({
    decisions: [{
      id: "d1", intentKey: "decision::t1.2:", question: "Which floor?", why: "owner knows", options: [],
      whoMustAct: "owner", resolutionType: "subjective_judgement", status: "waiting_owner",
      thread: [{ seq: 41, role: "judge", text: "still need the floor", createdAt: TS(2) }], seq: 30,
    }],
  });
  fixture.session = fakeSession(() => ({ handled: true, threadMessageId: "d1:44", threadMessageSeq: 44, threadVersion: 7 }));
  const res = await POST(post(answer({ expectedThreadSeq: 41 })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).data.threadMessageSeq, 44);
  assert.equal(fixture.session.calls[0].expectedThreadSeq, 41);
});

test("waiting_agent and resolved decisions are 409 without dispatch", async () => {
  writeJournal({
    decisions: [
      { id: "d1", intentKey: "k", question: "q?", why: "w", options: [], whoMustAct: "agent", resolutionType: "objective_evidence", status: "waiting_agent", thread: [], seq: 30 },
      { id: "d2", intentKey: "k", question: "q2?", why: "w", options: [], whoMustAct: "owner", resolutionType: "owner_action", status: "resolved", thread: [], resolution: { by: "owner", text: "ok", reasoning: "r", seq: 31 }, seq: 30 },
    ],
  });
  fixture.session = fakeSession();
  const waitingAgent = await POST(post(answer({ decisionId: "d1" })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(waitingAgent.status, 409);
  assert.match((await waitingAgent.json()).error, /waiting on the agent/);
  const resolved = await POST(post(answer({ decisionId: "d2" })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(resolved.status, 409);
  assert.match((await resolved.json()).error, /already resolved/);
  assert.equal(fixture.session.calls.length, 0);
});

test("a duplicate inputEventId returns the committed thread message without dispatching again", async () => {
  writeJournal({
    decisions: [{
      id: "d1", intentKey: "k", question: "q?", why: "w", options: [], whoMustAct: "owner", resolutionType: "subjective_judgement",
      status: "waiting_agent",
      thread: [{ seq: 41, role: "owner", text: "host A", evidence: "evt-1", createdAt: TS(2) }],
      seq: 30,
    }],
  });
  fixture.session = fakeSession();
  const res = await POST(post(answer()), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, {
    success: true,
    data: { decisionId: "d1", handled: true, duplicate: true, inputEventId: "evt-1", threadMessageId: "d1:41", threadMessageSeq: 41, text: "host A", threadVersion: 5 },
  });
  assert.equal(fixture.session.calls.length, 0, "no second append for a re-delivered input");
});

test("a stale expectedThreadSeq is a 409 conflict without dispatch", async () => {
  writeJournal();
  fixture.session = fakeSession();
  const res = await POST(post(answer({ expectedThreadSeq: 99 })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /Stale expectedThreadSeq/);
  assert.equal(fixture.session.calls.length, 0);
});

test("unknown decisions 404; legacy open dispatches and legacy answered 409", async () => {
  writeJournal({ decisions: [{ id: "d1", question: "host?", status: "open", options: [], seq: 30 }] });
  fixture.session = fakeSession(() => ({ handled: true, decisionId: "d1" }));
  const unknown = await POST(post(answer({ decisionId: "d9" })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(unknown.status, 404);
  assert.match((await unknown.json()).error, /Unknown owner decision/);
  fixture.session = fakeSession(() => ({ handled: true, committed: true, threadMessageId: "d1:31", threadMessageSeq: 31 }));
  const legacyOpen = await POST(post(answer({ decisionId: "d1" })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(legacyOpen.status, 200);
  writeJournal({ decisions: [{ id: "d1", question: "host?", status: "answered", answer: "host A", options: [], seq: 30 }] });
  const duplicate = await POST(post(answer({ decisionId: "d1", answer: "again" })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(duplicate.status, 409);
  assert.match((await duplicate.json()).error, /already answered/);
});

test("empty answer 400; handled:false host result 422; missing thread id falls back to the journal", async () => {
  writeJournal();
  fixture.session = fakeSession();
  const empty = await POST(post(answer({ answer: "" })), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(empty.status, 400);

  // The host commits but echoes no thread id: the route reads the
  // authoritative snapshot and reports the committed message.
  fixture.session = fakeSession((command) => {
    writeJournal({
      decisions: [{
        id: "d1", intentKey: "k", question: "q?", why: "w", options: [], whoMustAct: "owner", resolutionType: "subjective_judgement",
        status: "waiting_agent", versions: undefined,
        thread: [{ seq: 44, role: "owner", text: command.answer, evidence: "evt-1", createdAt: TS(3) }],
        seq: 44,
      }],
      versions: { threadVersion: 6, controlVersion: 1, inputWatermark: 44 },
    });
    return { handled: true };
  });
  const enriched = await POST(post(answer()), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(enriched.status, 200);
  assert.deepEqual((await enriched.json()).data, {
    decisionId: "d1", handled: true, inputEventId: "evt-1", threadMessageId: "d1:44", threadMessageSeq: 44, threadVersion: 6,
  });

  writeJournal();
  fixture.session = fakeSession(() => ({ handled: false }));
  const unhandled = await POST(post(answer()), { params: Promise.resolve({ id: "sess-212" }) });
  assert.equal(unhandled.status, 422);
});
