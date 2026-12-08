// #175 S2: the web wrapper stays attached after its last SSE listener leaves,
// so attach-time delivery never reruns and a recap that fired with no listener
// is lost. `recap_redeliver` is the mount handshake: the host re-emits the
// buffered HostRecapFrame on request. Real transport + web-compat + recap
// (fixture), real UDS client, exactly the frames the wrapper would see.
//   R1 redelivery replays the frame, answers {delivered:true}, and is
//      side-effect free (no new ephemeral turn, no journal write, idempotent);
//   R2 nothing buffered (never fired, or superseded by agent_start) answers
//      {delivered:false} and emits no frame.
// Individually runnable: bun test ops/session-host/idle-recap-redeliver.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { agentEndLine, makeRecapHost, openClient, until } from "./idle-recap-fixture.mjs";

test("R1: recap_redeliver re-emits the buffered frame without re-running or re-journaling (#175 S2)", { timeout: 30000 }, async (t) => {
  const TEXT = "Fixing the login redirect; next, add the regression test.";
  const host = await makeRecapHost(t, { reply: () => TEXT });
  const client = await openClient(host.transport);

  host.transport.stdoutAdapter.write(agentEndLine());
  await until(() => client.recaps().length === 1, "live recap frame");

  client.send({ type: "recap_redeliver", id: "rd-1" });
  await until(() => client.response("rd-1") !== undefined, "recap_redeliver response");
  assert.deepEqual(client.response("rd-1"), {
    id: "rd-1", type: "response", command: "recap_redeliver", success: true, data: { delivered: true },
  });
  assert.equal(client.recaps().length, 2, "the same HostRecapFrame is emitted again");
  assert.deepEqual(client.recaps()[1], client.recaps()[0]);
  assert.equal(host.calls.length, 1, "redelivery never re-runs the ephemeral turn");
  assert.deepEqual(host.recorded, [TEXT], "redelivery never journals");

  // Idempotent: asking again changes nothing but the emission count.
  client.send({ type: "recap_redeliver", id: "rd-2" });
  await until(() => client.response("rd-2") !== undefined, "second response");
  assert.equal(client.response("rd-2").data.delivered, true);
  assert.equal(client.recaps().length, 3);
  assert.equal(host.calls.length, 1);
  assert.equal(host.recorded.length, 1);
});

test("R2: nothing buffered — never fired, or superseded by agent_start — answers delivered:false and emits nothing", { timeout: 30000 }, async (t) => {
  const host = await makeRecapHost(t, { reply: () => "A recap." });
  const client = await openClient(host.transport);

  client.send({ type: "recap_redeliver", id: "rd-0" });
  await until(() => client.response("rd-0") !== undefined, "response before any recap");
  assert.equal(client.response("rd-0").success, true);
  assert.deepEqual(client.response("rd-0").data, { delivered: false });
  assert.equal(client.recaps().length, 0);

  host.transport.stdoutAdapter.write(agentEndLine());
  await until(() => client.recaps().length === 1, "live recap frame");
  host.transport.stdoutAdapter.write('{"type":"agent_start"}\n');
  client.send({ type: "recap_redeliver", id: "rd-3" });
  await until(() => client.response("rd-3") !== undefined, "response after agent_start");
  assert.deepEqual(client.response("rd-3").data, { delivered: false }, "a stale recap is not replayed");
  assert.equal(client.recaps().length, 1, "no frame for a cleared buffer");
});
