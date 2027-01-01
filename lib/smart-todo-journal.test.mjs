import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { fullState } from "./smart-todo-fixture.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readNewestSmartTodo, smartTodoRecordBranchId } = await jiti.import("./smart-todo-journal.ts");

const dir = mkdtempSync(join(tmpdir(), "stodo-journal-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

let stamp = 0;
const custom = (customType, data) => JSON.stringify({ type: "custom", customType, data, id: `e${stamp}`, parentId: null, timestamp: new Date(Date.UTC(2026, 0, 1, 0, stamp++)).toISOString() });
const message = (text) => JSON.stringify({ type: "message", id: "m", parentId: null, message: { role: "user", content: text } });
function journal(name, lines) {
  const path = join(dir, name);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}
const verdict = (id, seq) => ({ id, kind: "acceptance", subject: "t1", conclusion: `c-${id}`, reasoning: "r", quotes: [], seq });

test("returns the newest state, with a newer spend entry, running jobs and verdict history", async () => {
  stamp = 0;
  const path = journal("a.jsonl", [
    JSON.stringify({ type: "session", version: 3, id: "s" }),
    custom("smart-todo-switch", { on: true }),
    custom("smart-todo-state", fullState({ revision: 1, verdicts: [verdict("v1", 1)] })),
    message("x".repeat(3_000_000)), // spans several read chunks
    custom("smart-todo-state", fullState({ revision: 2, verdicts: [verdict("v1", 1), verdict("v2", 2)] })),
    custom("smart-todo-state", fullState({ revision: 3, verdicts: [verdict("v2", 2), verdict("v3", 3)] })),
    custom("smart-todo-dispatch", { jobs: { j1: "t1.2", j2: "t1.1" }, done: { j2: { node: "t1.1", state: "stored", hash: "h" } } }),
    custom("smart-todo-spend", { calls: 99, inputTokens: 1, outputTokens: 2 }),
    message("tail"),
  ]);
  const snapshot = await readNewestSmartTodo(path);
  assert.equal(snapshot.state.revision, 3);
  assert.deepEqual(snapshot.state.spend, { calls: 99, inputTokens: 1, outputTokens: 2 });
  assert.deepEqual(snapshot.running, ["t1.2"]);
  assert.deepEqual(snapshot.earlierVerdicts.map((v) => v.id), ["v1"], "a verdict the newest state trimmed is recovered");
  assert.equal(snapshot.updatedAt, "2026-01-01T00:03:00.000Z");
  assert.deepEqual(snapshot.verdictTimes, { v3: "2026-01-01T00:03:00.000Z", v2: "2026-01-01T00:02:00.000Z", v1: "2026-01-01T00:01:00.000Z" }, "each verdict is dated by the first entry that held it");

  // Memoized on (mtime, size); an append is seen.
  assert.equal(await readNewestSmartTodo(path), snapshot);
  appendFileSync(path, `${custom("smart-todo-state", fullState({ revision: 4, verdicts: [] }))}\n`);
  assert.equal((await readNewestSmartTodo(path)).state.revision, 4);
});

test("onboarding draft is surfaced without a committed state, and branch-scoped", async () => {
  stamp = 0;
  const draft = {
    draftId: "gd-1", draftVersion: 2, goalText: "Migrate to arm64", status: "draft_proposed",
    grounding: { facts: [], assumptions: [], unresolved: [] },
    vision: { original: "Migrate to arm64", successCriteria: [], constraints: [], nonGoals: [] },
    plan: { phases: [], requirements: [], risks: [] }, ownerQuestions: [],
    proposal: { proposalId: "p1", messageId: "m1", sessionId: "br-1", branchId: "br-1", draftId: "gd-1", draftVersion: 2, proposalSeq: 3, deliveryState: "delivered", deliveredSeq: 4, text: "proposal" },
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const path = journal("draft.jsonl", [
    JSON.stringify({ type: "session", version: 3, id: "s" }),
    custom("smart-todo-switch", { on: true }),
    custom("smart-todo-onboarding", { draft }),
  ]);
  const snapshot = await readNewestSmartTodo(path);
  assert.equal(snapshot.state, null, "no committed state yet");
  assert.equal(snapshot.onboarding.draftId, "gd-1");
  assert.equal(snapshot.onboarding.proposal.proposalId, "p1");
  assert.equal(snapshot.onboardingUpdatedAt, "2026-01-01T00:01:00.000Z");

  // Another branch's draft must not leak into this branch's read.
  const other = journal("draft-other.jsonl", [
    custom("smart-todo-switch", { on: true }),
    custom("smart-todo-onboarding", { draft: { ...draft, draftId: "gd-other", proposal: { ...draft.proposal, branchId: "br-2" } } }),
    custom("smart-todo-onboarding", { draft }),
  ]);
  assert.equal((await readNewestSmartTodo(other, { branchId: "br-1" })).onboarding.draftId, "gd-1");
  assert.equal((await readNewestSmartTodo(other, { branchId: "br-2" })).onboarding.draftId, "gd-other");
  assert.equal(smartTodoRecordBranchId({ draft }), "br-1");
  assert.equal(smartTodoRecordBranchId({ nodes: [] }), undefined, "legacy records stay unscoped");
});

test("store history replays the checkpoint tail and is branch-scoped (BLOCKER 20)", async () => {
  const { appendStoreEvent, writeCheckpoint } = await jiti.import("../plugins/smart-todo/src/store.ts");
  const storeDir = mkdtempSync(join(tmpdir(), "stodo-store-"));
  const previous = process.env.SMART_TODO_STORE_DIR;
  process.env.SMART_TODO_STORE_DIR = storeDir;
  try {
    const sessionId = "11111111-2222-3333-4444-555555555555";
    // A checkpoint folded at seq 1, then a verdict event appended after
    // it (crash between append and checkpoint replacement).
    appendStoreEvent(sessionId, "verdict", { id: "v-old", kind: "stop", seq: 1 }, storeDir);
    assert.ok(writeCheckpoint(sessionId, storeDir), "checkpoint written at seq 1");
    appendStoreEvent(sessionId, "verdict", { id: "v-tail", kind: "stop", seq: 2 }, storeDir, { branchId: "br-1" });
    appendStoreEvent(sessionId, "verdict", { id: "v-other-branch", kind: "stop", seq: 3 }, storeDir, { branchId: "br-2" });
    const path = journal(`${sessionId}.jsonl`, [
      JSON.stringify({ type: "session", version: 3, id: sessionId }),
      custom("smart-todo-switch", { on: true }),
      custom("smart-todo-state", fullState({ revision: 1, branchId: "br-1", verdicts: [] })),
    ]);
    const scoped = await readNewestSmartTodo(path, { branchId: "br-1" });
    const ids = scoped.history.verdicts.map((v) => v.id);
    assert.ok(ids.includes("v-tail"), "checkpoint tail verdict is replayed, not lost with the stale checkpoint");
    assert.equal(ids.includes("v-other-branch"), false, "another branch's store history does not leak in");
  } finally {
    if (previous === undefined) delete process.env.SMART_TODO_STORE_DIR; else process.env.SMART_TODO_STORE_DIR = previous;
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("store-only change invalidates the memoized replay immediately (#228 review P1)", async () => {
  const { appendStoreEvent } = await jiti.import("../plugins/smart-todo/src/store.ts");
  const storeDir = mkdtempSync(join(tmpdir(), "stodo-store-inval-"));
  const previous = process.env.SMART_TODO_STORE_DIR;
  process.env.SMART_TODO_STORE_DIR = storeDir;
  try {
    const sessionId = "33333333-4444-5555-6666-777777777777";
    appendStoreEvent(sessionId, "state", fullState({ revision: 5, branchId: "br-1" }), storeDir, { branchId: "br-1" });
    appendStoreEvent(sessionId, "verdict", { id: "v-mem", kind: "stop", seq: 1 }, storeDir, { branchId: "br-1" });
    const path = journal(`${sessionId}.jsonl`, [
      JSON.stringify({ type: "session", version: 3, id: sessionId }),
      custom("smart-todo-switch", { on: true }),
      custom("smart-todo-state", fullState({ revision: 1, branchId: "br-1", verdicts: [] })),
    ]);
    const first = await readNewestSmartTodo(path, { branchId: "br-1" });
    assert.equal(first.state.revision, 5, "the store-ahead state is adopted");
    const storeVerdict = first.history.verdicts.find((v) => v.id === "v-mem");
    assert.ok(storeVerdict, "store verdict present in history");

    // Store-only change (journal untouched): the outer cache sees the new
    // fingerprint and re-scans; the replay cache must NOT hand it the stale
    // snapshot from inside the 3 s window.
    appendStoreEvent(sessionId, "state", fullState({ revision: 6, branchId: "br-1" }), storeDir, { branchId: "br-1" });
    const second = await readNewestSmartTodo(path, { branchId: "br-1" });
    assert.equal(second.state.revision, 6, "a store-only update inside the memo window is seen immediately");

    // Journal-only change: the replay itself is still reusable — the store
    // verdict object is the same instance, proving no recompute happened.
    appendFileSync(path, `${custom("smart-todo-state", fullState({ revision: 0, branchId: "br-1", verdicts: [] }))}\n`);
    const third = await readNewestSmartTodo(path, { branchId: "br-1" });
    assert.equal(third.state.revision, 6, "the store still wins after a journal append");
    assert.equal(third.history.verdicts.find((v) => v.id === "v-mem"), storeVerdict, "journal-only change reuses the memoized replay");
  } finally {
    if (previous === undefined) delete process.env.SMART_TODO_STORE_DIR; else process.env.SMART_TODO_STORE_DIR = previous;
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("reset boundary blocks store resurrection; unscoped caller never adopts store state (BLOCKER 20)", async () => {
  const { appendStoreEvent } = await jiti.import("../plugins/smart-todo/src/store.ts");
  const storeDir = mkdtempSync(join(tmpdir(), "stodo-store-reset-"));
  const previous = process.env.SMART_TODO_STORE_DIR;
  process.env.SMART_TODO_STORE_DIR = storeDir;
  try {
    const sessionId = "22222222-3333-4444-5555-666666666666";
    // Durable store holds a high-revision state (written pre-reset).
    appendStoreEvent(sessionId, "state", fullState({ revision: 99, branchId: "br-1" }), storeDir, { branchId: "br-1" });
    const resetPath = journal(`${sessionId}.jsonl`, [
      JSON.stringify({ type: "session", version: 3, id: sessionId }),
      custom("smart-todo-state", fullState({ revision: 1, branchId: "br-1" })),
      JSON.stringify({ type: "reset_boundary", id: "r" }),
      message("after the clear"),
    ]);
    const afterReset = await readNewestSmartTodo(resetPath, { branchId: "br-1" });
    assert.equal(afterReset.state, null, "reset clears: store revision 99 must not resurrect cleared state");
    // A journal with no state at all, read without a branch identity:
    // the store's branch-scoped state is not adopted unscoped.
    const plainPath = journal(`2026-01-01T00-00-00Z_${sessionId}.jsonl`, [message("hello")]);
    const unscoped = await readNewestSmartTodo(plainPath);
    assert.equal(unscoped.state, null, "caller without branchId does not adopt a branch-scoped store state");
    // With the real branch identity, the same store state is recovered.
    const scoped = await readNewestSmartTodo(plainPath, { branchId: "br-1" });
    assert.equal(scoped.state.revision, 99);
  } finally {
    if (previous === undefined) delete process.env.SMART_TODO_STORE_DIR; else process.env.SMART_TODO_STORE_DIR = previous;
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("no state: switched off, cleared by a reset boundary, never used, or a missing file", async () => {
  const off = journal("off.jsonl", [custom("smart-todo-state", fullState()), custom("smart-todo-switch", { on: false })]);
  assert.equal((await readNewestSmartTodo(off)).state, null);
  const reset = journal("reset.jsonl", [custom("smart-todo-state", fullState()), JSON.stringify({ type: "reset_boundary", id: "r" }), message("after")]);
  assert.equal((await readNewestSmartTodo(reset)).state, null);
  const plain = journal("plain.jsonl", [message("hello"), custom("other-plugin", { nodes: [] }), "not json", '{"type":"custom","customType":"smart-todo-state","data":'] );
  const plainSnapshot = await readNewestSmartTodo(plain);
  assert.equal(plainSnapshot.state, null);
  assert.deepEqual(plainSnapshot.running, []);
  assert.deepEqual(plainSnapshot.verdictTimes, {});
  assert.deepEqual(plainSnapshot.earlierVerdicts, []);
  assert.equal(plainSnapshot.history.archived.completed, 0);
  assert.equal(await readNewestSmartTodo(join(dir, "gone.jsonl")), null);
});
