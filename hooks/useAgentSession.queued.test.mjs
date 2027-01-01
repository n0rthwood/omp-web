// #212 optimistic steer / follow-up lifecycle helpers in useAgentSession.ts.
// Individually runnable: bun test hooks/useAgentSession.queued.test.mjs
import assert from "node:assert/strict";
import { test } from "bun:test";

const {
  createPendingQueuedMessage,
  transitionPendingQueued,
  removePendingQueued,
  reconcilePendingQueuedWithQueue,
  markPendingQueuedDelivered,
  applyQueuedMessageStatus,
} = await import("./useAgentSession.ts");

test("steer starts sending, host receipt queues it, delivery settles it", () => {
  let list = [];
  list = [...list, createPendingQueuedMessage("steer", "做到哪里了", "c1")];
  assert.equal(list[0].status, "sending");
  list = applyQueuedMessageStatus(list, { kind: "steer", text: "做到哪里了", state: "queued" });
  assert.equal(list[0].status, "queued");
  list = markPendingQueuedDelivered(list, "做到哪里了");
  assert.equal(list[0].status, "delivered");
  list = removePendingQueued(list, "c1");
  assert.deepEqual(list, []);
});

test("failure transitions carry the error and do not touch other entries", () => {
  let list = [
    createPendingQueuedMessage("steer", "first", "c1"),
    createPendingQueuedMessage("followUp", "second", "c2"),
  ];
  list = transitionPendingQueued(list, "c1", "failed", "HTTP 500");
  assert.equal(list[0].status, "failed");
  assert.equal(list[0].error, "HTTP 500");
  assert.equal(list[1].status, "sending");
  assert.equal(transitionPendingQueued(list, "missing", "queued"), list);
});

test("receipts match by clientId / promptId before text", () => {
  const list = [createPendingQueuedMessage("steer", "same", "c1"), createPendingQueuedMessage("steer", "same", "c2", "p2")];
  const next = applyQueuedMessageStatus(list, { promptId: "p2", kind: "steer", text: "same", state: "queued" });
  assert.equal(next[0].status, "sending");
  assert.equal(next[1].status, "queued");
});

test("reconcile queues held entries and seeds recovered ones after a refresh", () => {
  let list = [createPendingQueuedMessage("steer", "held", "c1")];
  list = reconcilePendingQueuedWithQueue(list, { steering: ["held"], followUp: ["later"] });
  assert.equal(list.find((e) => e.clientId === "c1")?.status, "queued");
  const recovered = list.find((e) => e.text === "later");
  assert.equal(recovered?.kind, "followUp");
  assert.equal(recovered?.status, "queued");
  // Reconciling again must not duplicate the recovered entry.
  const again = reconcilePendingQueuedWithQueue(list, { steering: ["held"], followUp: ["later"] });
  assert.equal(again.length, list.length);
  // Duplicate server texts keep distinct recovered entries.
  const dupes = reconcilePendingQueuedWithQueue([], { steering: ["x", "x"], followUp: [] });
  assert.equal(dupes.filter((e) => e.text === "x").length, 2);
});

test("delivery by promptId (prompt-path queued prompt) settles only its own row", () => {
  const list = [
    createPendingQueuedMessage("steer", "slash", "p1", "p1"),
    createPendingQueuedMessage("steer", "slash", "p2", "p2"),
  ];
  const next = markPendingQueuedDelivered(list, "", "p2");
  assert.equal(next[0].status, "sending");
  assert.equal(next[1].status, "delivered");
  assert.equal(markPendingQueuedDelivered(list, "unrelated"), list);
});

// #227: the admission receipt (HTTP response / host frame) can land AFTER
// message_end settled the row delivered. Every receipt/failure write must be
// status-guarded so a late write never resurrects a settled row.

test("#227 delivery before a late receipt keeps the row delivered", () => {
  let list = [createPendingQueuedMessage("steer", "现在跑一下验收", "c1")];
  list = markPendingQueuedDelivered(list, "现在跑一下验收");
  assert.equal(list[0].status, "delivered");
  // The late HTTP admission receipt: guarded to "sending" only -> no-op,
  // same list reference (no eligible entry).
  const after = transitionPendingQueued(list, "c1", "queued", undefined, ["sending"]);
  assert.equal(after, list);
  assert.equal(after[0].status, "delivered");
});

test("#227 receipt-first ordering still settles", () => {
  let list = [createPendingQueuedMessage("steer", "x", "c1")];
  list = transitionPendingQueued(list, "c1", "queued", undefined, ["sending"]);
  assert.equal(list[0].status, "queued");
  list = markPendingQueuedDelivered(list, "x");
  assert.equal(list[0].status, "delivered");
});

test("#227 a late host frame never resurrects a delivered or failed row", () => {
  let delivered = [createPendingQueuedMessage("steer", "x", "c1")];
  delivered = markPendingQueuedDelivered(delivered, "x");
  const afterQueued = applyQueuedMessageStatus(delivered, { clientId: "c1", kind: "steer", text: "x", state: "queued" });
  assert.equal(afterQueued, delivered);
  assert.equal(afterQueued[0].status, "delivered");
  // Text-only fallback also stays a no-op on a settled row (no open match).
  const afterText = applyQueuedMessageStatus(delivered, { kind: "steer", text: "x", state: "queued" });
  assert.equal(afterText, delivered);

  let failed = [createPendingQueuedMessage("steer", "y", "c2")];
  failed = transitionPendingQueued(failed, "c2", "failed", "HTTP 500");
  const afterFailed = applyQueuedMessageStatus(failed, { clientId: "c2", kind: "steer", text: "y", state: "queued" });
  assert.equal(afterFailed, failed);
  assert.equal(afterFailed[0].status, "failed");
  assert.equal(afterFailed[0].error, "HTTP 500");
});

test("#227 a late failure does not flip a delivered row but still flips an open one", () => {
  let delivered = [createPendingQueuedMessage("steer", "x", "c1")];
  delivered = markPendingQueuedDelivered(delivered, "x");
  const afterFail = transitionPendingQueued(delivered, "c1", "failed", "late error", ["sending", "queued"]);
  assert.equal(afterFail, delivered);
  assert.equal(afterFail[0].status, "delivered");

  let queued = [createPendingQueuedMessage("steer", "z", "c2")];
  queued = transitionPendingQueued(queued, "c2", "queued", undefined, ["sending"]);
  const flipped = transitionPendingQueued(queued, "c2", "failed", "boom", ["sending", "queued"]);
  assert.equal(flipped[0].status, "failed");
  assert.equal(flipped[0].error, "boom");
});

test("#227 the guard predicate applies per entry even when clientIds collide", () => {
  // A settled and an open entry sharing one clientId: the guarded transition
  // must touch ONLY the open entry (eligibility checked in both some() and
  // map(), not just the existence probe).
  const dupList = [
    { ...createPendingQueuedMessage("steer", "x", "dup"), status: "delivered" },
    createPendingQueuedMessage("steer", "x", "dup"),
  ];
  const after = transitionPendingQueued(dupList, "dup", "queued", undefined, ["sending"]);
  assert.equal(after[0].status, "delivered");
  assert.equal(after[1].status, "queued");
});

test("#227 recovered rows are not re-seeded over a settled row of the same text", () => {
  const queue = { steering: ["验收"], followUp: [] };
  // Recover from an empty list, deliver it, then reconcile the same held
  // text BEFORE the transient removal: the terminal row must survive, no
  // duplicate clientId may appear, and nothing may be resurrected.
  let list = reconcilePendingQueuedWithQueue([], queue);
  assert.equal(list.length, 1);
  list = markPendingQueuedDelivered(list, "验收");
  assert.equal(list[0].status, "delivered");
  const again = reconcilePendingQueuedWithQueue(list, queue);
  assert.equal(again.length, 1);
  assert.equal(again[0].status, "delivered");
  assert.equal(new Set(again.map((e) => e.clientId)).size, again.length);
  // Same for a failed row.
  let failedList = reconcilePendingQueuedWithQueue([], queue);
  failedList = transitionPendingQueued(failedList, failedList[0].clientId, "failed", "gone");
  const againFailed = reconcilePendingQueuedWithQueue(failedList, queue);
  assert.equal(againFailed.length, 1);
  assert.equal(againFailed[0].status, "failed");
});

test("#227 a stale id-addressed receipt leaves an identical-text sibling untouched", () => {
  const list = [
    createPendingQueuedMessage("steer", "same", "c1"),
    createPendingQueuedMessage("steer", "same", "c2"),
  ];
  const deliveredFirst = markPendingQueuedDelivered(list, "same");
  assert.equal(deliveredFirst[0].status, "delivered");
  assert.equal(deliveredFirst[1].status, "sending");
  // Stale receipt addressed to the delivered c1: no fall-through to c2.
  const after = applyQueuedMessageStatus(deliveredFirst, { clientId: "c1", kind: "steer", text: "same", state: "queued" });
  assert.equal(after[0].status, "delivered");
  assert.equal(after[1].status, "sending");
});

test("#227 prompt_done delivery followed by a late receipt stays delivered", () => {
  const list = [createPendingQueuedMessage("steer", "slash", "p1", "p1")];
  const delivered = markPendingQueuedDelivered(list, "", "p1");
  assert.equal(delivered[0].status, "delivered");
  const after = transitionPendingQueued(delivered, "p1", "queued", undefined, ["sending"]);
  assert.equal(after, delivered);
  assert.equal(after[0].status, "delivered");
});
