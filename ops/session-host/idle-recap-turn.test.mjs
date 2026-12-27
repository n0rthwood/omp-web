// #203: idle recaps carry the 1-based user-turn ordinal they summarize.
// Individually runnable: bun test ops/session-host/idle-recap-turn.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { countRecapTurn } from "./idle-recap.ts";
import { agentEndLine, makeRecapHost, openClient, until } from "./idle-recap-fixture.mjs";

function userMessage(text = "do the thing") {
  return { role: "user", content: text };
}

function branchEntry(role) {
  return { type: "message", message: { role } };
}

async function fireRecap(t, options) {
  const host = await makeRecapHost(t, { reply: () => "Turn recap.", ...options });
  const client = await openClient(host.transport);
  host.transport.stdoutAdapter.write(agentEndLine());
  await until(() => client.recaps().length === 1, "recap frame");
  return { host, client };
}

test("live recap frame carries turn counted from session.messages", { timeout: 30000 }, async (t) => {
  const messages = [
    userMessage("first"),
    { role: "assistant", content: "working" },
    userMessage("second"),
    { role: "assistant", content: "still working" },
    userMessage("third"),
  ];
  const { client } = await fireRecap(t, { messages });
  assert.equal(client.recaps()[0].turn, 3);
});

test("buffered redelivery preserves the recap turn", { timeout: 30000 }, async (t) => {
  const messages = [userMessage("first"), { role: "assistant", content: "ok" }, userMessage("second")];
  const { client } = await fireRecap(t, { messages });
  assert.equal(client.recaps()[0].turn, 2);

  client.send({ type: "recap_redeliver", id: "turn-redeliver" });
  await until(() => client.response("turn-redeliver") !== undefined, "redelivery response");
  assert.equal(client.recaps()[1].turn, 2);
  assert.equal(client.recaps()[1].text, client.recaps()[0].text);
});

test("branch entries are authoritative over session.messages", { timeout: 30000 }, async (t) => {
  const messages = [userMessage("one"), userMessage("two"), userMessage("three")];
  const branchEntries = [
    branchEntry("user"),
    branchEntry("assistant"),
    { type: "session_info", name: "not a message" },
    branchEntry("user"),
  ];
  const { client } = await fireRecap(t, { messages, branchEntries });
  assert.equal(client.recaps()[0].turn, 2);
});

test("no user messages omits the turn key entirely", { timeout: 30000 }, async (t) => {
  const { client } = await fireRecap(t, {
    messages: [{ role: "assistant", content: "hello" }],
  });
  assert.equal("turn" in client.recaps()[0], false);
});

test("countRecapTurn prefers getBranchView, then getBranch", () => {
  const session = { messages: [userMessage(), userMessage(), userMessage()] };
  assert.equal(
    countRecapTurn(session, {
      getBranchView: () => [branchEntry("user")],
      getBranch: () => [branchEntry("user"), branchEntry("user")],
    }),
    1,
  );
  assert.equal(
    countRecapTurn(session, { getBranch: () => [branchEntry("user"), branchEntry("user")] }),
    2,
  );
  // A branch with no user messages is authoritative: no fallback to messages.
  assert.equal(countRecapTurn(session, { getBranchView: () => [branchEntry("assistant")] }), undefined);
});

test("countRecapTurn falls back to session.messages when accessors are absent or throw", () => {
  const session = {
    messages: [userMessage(), { role: "assistant", content: "x" }, userMessage()],
  };
  assert.equal(countRecapTurn(session, {}), 2);
  assert.equal(
    countRecapTurn(session, {
      getBranchView: () => { throw new Error("journal gone"); },
    }),
    2,
  );
  // A throwing getBranchView falls through to a working getBranch.
  assert.equal(
    countRecapTurn(session, {
      getBranchView: () => { throw new Error("stale view"); },
      getBranch: () => [branchEntry("user")],
    }),
    1,
  );
  assert.equal(countRecapTurn({ messages: [{ role: "assistant", content: "x" }] }, {}), undefined);
  assert.equal(countRecapTurn({ messages: [] }, {}), undefined);
});
