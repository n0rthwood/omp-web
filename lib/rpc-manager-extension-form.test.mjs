import assert from "node:assert/strict";
import test from "node:test";

const { AgentSessionWrapper } = await import("./rpc-manager.ts");

test("forwards form response data and timeout metadata through the host side channel", async (t) => {
  const frames = [];
  const connection = {
    isClosed: false,
    process: {
      stdin: {
        write(chunk) {
          frames.push(JSON.parse(String(chunk)));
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
    { sessionId: "form-session", sessionFile: "", cwd: "/" },
    { attach: () => {}, terminate: { allowed: false } },
  );
  t.after(() => wrapper.destroy());

  await wrapper.send({
    type: "extension_ui_response",
    id: "form-request",
    data: { color: "blue", toppings: ["pepperoni"] },
    timedOut: true,
  });

  assert.deepEqual(frames, [{
    type: "extension_ui_response",
    id: "form-request",
    data: { color: "blue", toppings: ["pepperoni"] },
    timedOut: true,
  }]);
});
