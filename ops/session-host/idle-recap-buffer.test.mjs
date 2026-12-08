// #175 S3: cancel() keeps the buffered recap (arm() calls it), but new work
// supersedes it — a host that stays alive must not replay an hours-old recap
// to a later attach/mount. Observed through the attach-time delivery that
// already exists (a fresh client attaching gets the buffered frame).
// Individually runnable: bun test ops/session-host/idle-recap-buffer.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { agentEndLine, makeRecapHost, openClient, until } from "./idle-recap-fixture.mjs";

test("B1: the buffered recap survives cancel/idle but is dropped when the next turn starts (#175 S3)", { timeout: 30000 }, async (t) => {
  const TEXT = "Wired the recap through the decode-free channel; add tests next.";
  const host = await makeRecapHost(t, { reply: () => TEXT });
  const first = await openClient(host.transport);

  host.transport.stdoutAdapter.write(agentEndLine());
  await until(() => first.recaps().length === 1, "recap frame");

  // A client attaching while the recap is current receives the buffer.
  const second = await openClient(host.transport);
  await until(() => second.recaps().length === 1, "attach-time delivery of the buffered recap");
  assert.equal(second.recaps()[0].text, TEXT);

  // New work supersedes it: a later attach must not replay the stale recap.
  host.transport.stdoutAdapter.write('{"type":"agent_start"}\n');
  const third = await openClient(host.transport);
  await Bun.sleep(100);
  assert.equal(third.recaps().length, 0, "stale recap must not be replayed after agent_start");
  assert.equal(host.calls.length, 1, "no extra ephemeral turn");
});

test("B2: a pending-timer cancel alone keeps the previous recap buffered (cancel() semantics)", { timeout: 30000 }, async (t) => {
  const TEXT = "First recap.";
  const host = await makeRecapHost(t, { reply: () => TEXT });
  const first = await openClient(host.transport);
  host.transport.stdoutAdapter.write(agentEndLine());
  await until(() => first.recaps().length === 1, "recap frame");

  // auto_compaction_start cancels timers but is not a new turn: the buffer stays.
  host.transport.stdoutAdapter.write('{"type":"auto_compaction_start","reason":"threshold","action":"context-full"}\n');
  const second = await openClient(host.transport);
  await until(() => second.recaps().length === 1, "buffered recap still delivered");
  assert.equal(second.recaps()[0].text, TEXT);
});
