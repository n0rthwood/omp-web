// #175 S1: the idle reaper must not reap a host that still owes a recap, so
// the host exposes whether one is due. Real transport + web-compat + recap
// (fixture); hasPendingRecap() is what main.ts hands the reaper.
//   P1 pending spans the armed timer AND the in-flight ephemeral turn;
//   P2 every cancel path (agent_start, auto_compaction_start) clears it.
// Individually runnable: bun test ops/session-host/idle-recap-pending.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { agentEndLine, makeRecapHost, openClient, until } from "./idle-recap-fixture.mjs";

test("P1: pending() spans the armed timer AND the in-flight ephemeral turn", { timeout: 30000 }, async (t) => {
  const reply = Promise.withResolvers();
  const host = await makeRecapHost(t, { reply: () => reply.promise });
  const client = await openClient(host.transport);

  assert.equal(host.compat.hasPendingRecap(), false, "an idle host owes nothing");
  host.transport.stdoutAdapter.write(agentEndLine());
  assert.equal(host.compat.hasPendingRecap(), true, "timer armed");

  await until(() => host.calls.length === 1, "timer fired into the ephemeral turn");
  assert.equal(host.compat.hasPendingRecap(), true, "still due while the ephemeral turn is in flight");
  assert.equal(client.recaps().length, 0);

  reply.resolve("All done; continue with the follow-up.");
  await until(() => client.recaps().length === 1, "recap frame after the turn resolved");
  assert.equal(host.compat.hasPendingRecap(), false, "nothing due once the frame is out");
});

test("P2: agent_start and auto_compaction_start clear a pending recap", async (t) => {
  const host = await makeRecapHost(t, { reply: () => "never" });
  await openClient(host.transport);

  host.transport.stdoutAdapter.write(agentEndLine());
  assert.equal(host.compat.hasPendingRecap(), true);
  host.transport.stdoutAdapter.write('{"type":"agent_start"}\n');
  assert.equal(host.compat.hasPendingRecap(), false, "agent_start cancels");

  host.transport.stdoutAdapter.write(agentEndLine());
  assert.equal(host.compat.hasPendingRecap(), true);
  host.transport.stdoutAdapter.write('{"type":"auto_compaction_start","reason":"threshold","action":"context-full"}\n');
  assert.equal(host.compat.hasPendingRecap(), false, "auto_compaction_start cancels");
});
