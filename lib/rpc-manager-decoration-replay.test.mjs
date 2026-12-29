import assert from "node:assert/strict";
import test from "node:test";

const { AgentSessionWrapper } = await import("./rpc-manager.ts");

// #205 Phase 0: decoration replay. The host mints a fresh id per
// setStatus/setWidget call, so pending state keyed by frame id grew without
// bound and replayed every update. Decorations collapse by (kind, key) —
// latest wins for pending/replay — while live listeners still see every
// update and interactive prompts keep their own ids.

function makeWrapper() {
  const written = [];
  const connection = {
    isClosed: false,
    process: {
      stdin: {
        write(chunk) {
          written.push(JSON.parse(String(chunk)));
          return true;
        },
      },
      exited: new Promise(() => {}),
      peekStderr: () => "",
      kill() {},
    },
    detach() {},
    feedStdout() {},
  };
  const wrapper = new AgentSessionWrapper(
    connection,
    { sessionId: "decoration-replay", sessionFile: "", cwd: "/" },
    { attach: () => {}, terminate: { allowed: false } },
  );
  return { wrapper, written };
}

function feed(wrapper, frame) {
  wrapper.handleRawStdout(Buffer.from(`${JSON.stringify(frame)}\n`));
}

function setStatus(id, statusKey, statusText) {
  return {
    type: "extension_ui_request",
    id,
    method: "setStatus",
    statusKey,
    ...(statusText !== undefined ? { statusText } : {}),
  };
}

function setWidget(id, widgetKey, widgetLines) {
  return {
    type: "extension_ui_request",
    id,
    method: "setWidget",
    widgetKey,
    ...(widgetLines !== undefined ? { widgetLines } : {}),
  };
}

test("1000 setStatus writes on one key collapse to the latest for pending and replay", (t) => {
  const { wrapper } = makeWrapper();
  t.after(() => wrapper.destroy());

  const live = [];
  wrapper.onEvent((event) => live.push(event));

  for (let i = 0; i < 1000; i++) {
    feed(wrapper, setStatus(`status-${i}`, "smart-todo", `v${i}`));
  }

  // Live delivery is unchanged: every update still reaches listeners.
  assert.equal(live.length, 1000);
  assert.equal(live[999].statusText, "v999");

  // Pending state keeps exactly one entry: the latest.
  const pending = wrapper.pendingExtensionUiRequests();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "status-999");
  assert.equal(pending[0].statusKey, "smart-todo");
  assert.equal(pending[0].statusText, "v999");

  // A fresh subscriber replays only the latest, not the history.
  const replayed = [];
  wrapper.onEvent((event) => replayed.push(event));
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].statusText, "v999");
});

test("1000 setWidget writes on one key collapse to the latest", (t) => {
  const { wrapper } = makeWrapper();
  t.after(() => wrapper.destroy());

  for (let i = 0; i < 1000; i++) {
    feed(wrapper, setWidget(`widget-${i}`, "smart-todo", [`line ${i}`]));
  }

  const pending = wrapper.pendingExtensionUiRequests();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "widget-999");
  assert.deepEqual(pending[0].widgetLines, ["line 999"]);
});

test("separate keys and kinds stay separate", (t) => {
  const { wrapper } = makeWrapper();
  t.after(() => wrapper.destroy());

  feed(wrapper, setStatus("s-a", "a", "status a"));
  feed(wrapper, setStatus("s-b", "b", "status b"));
  // Same key string, different kind: must not merge with the status.
  feed(wrapper, setWidget("w-a", "a", ["widget a"]));
  feed(wrapper, setWidget("w-b", "b", ["widget b"]));

  assert.equal(wrapper.pendingExtensionUiRequests().length, 4);

  // Updating one entry replaces only that entry.
  feed(wrapper, setStatus("s-a2", "a", "status a v2"));
  const pending = wrapper.pendingExtensionUiRequests();
  assert.equal(pending.length, 4);
  assert.equal(pending.find((e) => e.method === "setStatus" && e.statusKey === "a")?.statusText, "status a v2");
  assert.equal(pending.find((e) => e.method === "setWidget" && e.widgetKey === "a")?.id, "w-a");
});

test("interactive prompts remain separate by frame id and answer by id", async (t) => {
  const { wrapper } = makeWrapper();
  t.after(() => wrapper.destroy());

  feed(wrapper, { type: "extension_ui_request", id: "dlg-1", method: "select", title: "Pick", options: ["A", "B"] });
  feed(wrapper, { type: "extension_ui_request", id: "dlg-2", method: "select", title: "Pick", options: ["A", "B"] });
  feed(wrapper, { type: "extension_ui_request", id: "dlg-3", method: "confirm", title: "Sure?", message: "Go?" });
  feed(wrapper, setStatus("s-1", "smart-todo", "v1"));

  assert.deepEqual(
    wrapper.pendingExtensionUiRequests().map((e) => e.id).sort(),
    ["dlg-1", "dlg-2", "dlg-3", "s-1"],
  );

  // Answering one dialog removes only that dialog.
  await wrapper.send({ type: "extension_ui_response", id: "dlg-1", value: "A" });
  assert.deepEqual(
    wrapper.pendingExtensionUiRequests().map((e) => e.id).sort(),
    ["dlg-2", "dlg-3", "s-1"],
  );
});

test("clearing a decoration drops only that pending entry, and re-setting restores it", (t) => {
  const { wrapper } = makeWrapper();
  t.after(() => wrapper.destroy());

  feed(wrapper, setStatus("s-1", "smart-todo", "v1"));
  feed(wrapper, setWidget("w-1", "smart-todo", ["lines"]));
  assert.equal(wrapper.pendingExtensionUiRequests().length, 2);

  // statusText omitted (undefined on the wire) clears the status only.
  feed(wrapper, setStatus("s-2", "smart-todo", undefined));
  let pending = wrapper.pendingExtensionUiRequests();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].method, "setWidget");

  feed(wrapper, setWidget("w-2", "smart-todo", undefined));
  assert.equal(wrapper.pendingExtensionUiRequests().length, 0);

  // Replay after a clear delivers nothing for the cleared keys.
  const replayed = [];
  wrapper.onEvent((event) => replayed.push(event));
  assert.deepEqual(replayed, []);

  feed(wrapper, setStatus("s-3", "smart-todo", "v3"));
  pending = wrapper.pendingExtensionUiRequests();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].statusText, "v3");
});
