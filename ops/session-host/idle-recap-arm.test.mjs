// #175 blocker B1 at the wiring level: REAL transport + REAL web-compat + REAL
// idle recap, wired like main.ts (fixture). The recap used to arm from the
// size-gated onOutboundFrame tap, which never sees a real agent_end (it
// carries `messages`, always past the 1 KiB tap prefix) — small hermetic
// sessions masked it. These cases drive the host with real-sized frames:
//   A1 a > 1 KiB agent_end arms the recap; it fires once and is journaled
//      (history.db only) and emitted as a HostRecapFrame;
//   A2 agent_start / auto_compaction_start cancel a pending recap, again via
//      the decode-free type channel.
// Individually runnable: bun test ops/session-host/idle-recap-arm.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { agentEndLine, makeRecapHost, openClient, until } from "./idle-recap-fixture.mjs";

test("A1: a real-sized agent_end — invisible to the frame tap — arms the recap and it fires (#175 B1)", { timeout: 30000 }, async (t) => {
  const TEXT = "Fixing the login redirect; next, add the regression test.";
  const host = await makeRecapHost(t, { reply: () => TEXT });
  const client = await openClient(host.transport);

  const line = agentEndLine();
  assert.ok(Buffer.byteLength(line) > 1024, "fixture must exceed the 1 KiB tap prefix");
  host.transport.stdoutAdapter.write(line);

  await until(() => client.recaps().length === 1, "live recap frame");
  assert.deepEqual(client.recaps()[0], { type: "recap", text: TEXT, sessionId: "recap-session", turn: 1 });
  assert.equal(host.calls.length, 1, "exactly one ephemeral turn");
  assert.equal(host.calls[0].tools, false, "the recap is a tool-free side turn");
  assert.deepEqual(host.recorded, [TEXT], "journaled once, to history.db only");
});

test("A2: agent_start and auto_compaction_start cancel a pending recap (type channel)", { timeout: 30000 }, async (t) => {
  const host = await makeRecapHost(t, { reply: () => "never" });
  const client = await openClient(host.transport);

  host.transport.stdoutAdapter.write(agentEndLine());
  host.transport.stdoutAdapter.write('{"type":"agent_start"}\n');
  host.transport.stdoutAdapter.write(agentEndLine());
  host.transport.stdoutAdapter.write('{"type":"auto_compaction_start","reason":"threshold","action":"context-full"}\n');

  await Bun.sleep(1400);
  assert.equal(host.calls.length, 0, "no ephemeral turn ever ran");
  assert.equal(client.recaps().length, 0);
});
