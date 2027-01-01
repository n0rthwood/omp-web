// #228 review P2: the reconnect gate that keeps an idle-reaped host dead
// during the extended SSE grace (no auto-respawn loop defeating
// OMP_WEB_HOST_IDLE_MS), while every active-run / unexpected-disconnect
// loss still hands over to the resync coordinator immediately.
// Individually runnable: bun test hooks/stream-loss-respawn-gate.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "bun:test";

const { streamLossNeedsImmediateResync } = await import("./useAgentSession.ts");

const source = await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8");
const start = source.indexOf("const failAndResync = () => {");
assert.ok(start >= 0, "anchor not found: failAndResync");
const failoverSource = source.slice(start, source.indexOf("const timeout = setTimeout(failAndResync", start));

const response = (ok, body) => async () => ({ ok, json: async () => body });

test("settled page + confirmed idle reap keeps the stream closed (no respawn)", async () => {
  const immediate = await streamLossNeedsImmediateResync(false, response(true, { running: false }));
  assert.equal(immediate, false);
});

test("an active local view resyncs immediately without probing", async () => {
  let probed = 0;
  const immediate = await streamLossNeedsImmediateResync(true, async () => {
    probed += 1;
    return { ok: true, json: async () => ({ running: false }) };
  });
  assert.equal(immediate, true);
  assert.equal(probed, 0, "mid-run recovery must not wait on a probe");
});

test("a live host resyncs immediately (re-attach, not a reap)", async () => {
  const immediate = await streamLossNeedsImmediateResync(false, response(true, { running: true }));
  assert.equal(immediate, true);
});

test("a failed or shapeless probe fails open to the immediate handover", async () => {
  assert.equal(await streamLossNeedsImmediateResync(false, response(false, {})), true);
  assert.equal(await streamLossNeedsImmediateResync(false, async () => {
    throw new Error("network down");
  }), true);
  assert.equal(await streamLossNeedsImmediateResync(false, response(true, {})), true,
    "absent `running` (older route shape) is not proof of a reap");
});

// #228 review round 2: the gate must only suppress RELEASED streams. An
// attempt that died before its durable window ever installed is an
// initial-attach failure (bootstrap saw a live host that died before
// `connected`); suppressing there strands the conversation with no journal
// history and no scheduled retry, so it always hands over — without probing.
test("an unestablished (never-released) initial attach always hands over", async () => {
  let probed = 0;
  const immediate = await streamLossNeedsImmediateResync(false, async () => {
    probed += 1;
    return { ok: true, json: async () => ({ running: false }) };
  }, false);
  assert.equal(immediate, true, "a pre-release death is an attach failure, not an idle reap");
  assert.equal(probed, 0, "an initial-attach loss must not wait on a probe");
});

test("a released stream keeps the spawn-free probe gate", async () => {
  const immediate = await streamLossNeedsImmediateResync(false, response(true, { running: false }), true);
  assert.equal(immediate, false, "a confirmed reap on an established stream stays closed");
});

test("the stream-loss handoff is gated by the spawn-free probe (#228 review P2)", () => {
  // The coordinator schedule must sit behind the gate, still latch-guarded
  // (#176) and still re-checking generation/session after the probe await.
  const gate = failoverSource.indexOf("streamLossNeedsImmediateResync(");
  const latch = failoverSource.indexOf("if (handedOff) return;");
  const schedule = failoverSource.indexOf("scheduleEventResyncRef.current(sid)");
  assert.ok(latch >= 0 && gate > latch, "the probe must run only once per loss (after the latch)");
  assert.ok(gate >= 0 && schedule > gate, "the resync schedule must sit behind the gate");
  assert.match(failoverSource, /agentRunningRef\.current/, "an active local view must skip the probe and resync");
  assert.match(failoverSource, /if \(isCurrent\(\) && sessionIdRef\.current === sid\) scheduleEventResyncRef\.current\(sid\);/);
  // Round 2: the gate must be told whether a durable window was ever
  // established, so only established views are eligible for suppression.
  // Round 3: "ever established" spans attempts — the flag must also consider
  // the committed durable window, never the attempt-local latch alone (see
  // the reattach regression test below).
  assert.match(failoverSource, /streamLossNeedsImmediateResync\(\s*agentRunningRef\.current,[\s\S]*?\bestablished\b,?\s*\)/,
    "the gate must be told whether a durable window was ever established");
  assert.match(failoverSource, /const established = attempt\.released \|\| windowRef\.current !== null;/,
    "reattaches onto a previously installed window must count as established");
});

// #228 review round 3: `attempt.released` starts false on EVERY connection,
// including a foreground reattach onto a durable window a previous attempt
// already committed. If the events route keeps failing before `connected`
// (HTTP 500 while a foreign CLI holds the session lease), an unconditional
// hand-over on the attempt-local latch alone re-schedules a new attempt every
// second indefinitely — the probe must still run and stop the retries.
test("a failed reattach onto an existing durable window is not an unconditional hand-over", () => {
  const releasedOnly = /const established = attempt\.released;/;
  assert.doesNotMatch(failoverSource, releasedOnly,
    "the gate must not key on the attempt-local latch alone");
  // With the window fact folded in, the established reattach keeps the probe:
  // a settled page whose host is confirmed dead stays closed instead of
  // re-attempting on a 1 s loop.
  assert.equal(failoverSource.indexOf("const established =") < failoverSource.indexOf("streamLossNeedsImmediateResync("), true,
    "the established flag must be computed before the gate runs");
});
