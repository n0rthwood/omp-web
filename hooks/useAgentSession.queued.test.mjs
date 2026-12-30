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
