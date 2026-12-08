// #175 S2 through the REAL web wrapper (lib/rpc-manager.ts) over a real UDS
// transport + real web-compat + real idle recap (ops/session-host fixture):
//   W1 a recap that fires while a listener is subscribed reaches it live, but a
//      listener that subscribes AFTERWARDS (a page mounting later) is never
//      replayed it — the wrapper stays attached, so nothing re-delivers by
//      itself; `recap_redeliver` round-trips through the wrapper's pending
//      command machinery ({ delivered }) and the re-emitted frame reaches the
//      late listener with a hostSeq past the live copy (so the SSE splice,
//      `hostSeq > boundary.seq`, lets it through). Already-subscribed listeners
//      get it again too — which is why the client dedupes by text.
//   W2 a recap superseded by the next turn is not redelivered.
// Individually runnable: bun test lib/rpc-manager-recap-redeliver.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// Lease/agent-dir isolation must precede the SDK load (see
// rpc-manager-history-boundary.test.mjs): importing the wrapper pulls it in.
const leaseBase = mkdtempSync(join(tmpdir(), "omp175-lease-"));
const savedOwnersDir = process.env.PI_TEST_SESSION_OWNERS_DIR;
process.env.PI_TEST_SESSION_OWNERS_DIR = join(leaseBase, "owners");
const { setAgentDir } = await import("@oh-my-pi/pi-utils/dirs");
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
setAgentDir(join(leaseBase, "agent"));

const { AgentSessionWrapper } = await import("./rpc-manager.ts");
const { agentEndLine, makeRecapHost, openClient, until } = await import("../ops/session-host/idle-recap-fixture.mjs");

after(() => {
  if (savedOwnersDir === undefined) delete process.env.PI_TEST_SESSION_OWNERS_DIR;
  else process.env.PI_TEST_SESSION_OWNERS_DIR = savedOwnersDir;
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else setAgentDir(savedAgentDir);
  globalThis.__ompSessions = new Map();
  globalThis.__ompStartLocks = new Map();
  rmSync(leaseBase, { recursive: true, force: true });
});

/** Real wrapper whose stdin is the host's inbound command path and whose raw
 *  tap is fed by a real attached UDS client (exactly what main.ts serves). */
async function attachWrapper(t, host) {
  const collector = await openClient(host.transport);
  const connection = {
    isClosed: false,
    process: {
      stdin: { write(chunk) { host.compat.handleInboundFrame(JSON.parse(String(chunk))); } },
      exited: new Promise(() => {}),
      peekStderr: () => "",
      kill() {},
    },
    detach() { this.isClosed = true; },
    feedStdout() {},
  };
  const wrapper = new AgentSessionWrapper(
    connection,
    { sessionId: "recap-session", sessionFile: "", cwd: "/" },
    { attach: () => {}, terminate: { allowed: false } },
  );
  const pump = setInterval(() => {
    while (collector.frames.length > 0) {
      wrapper.handleRawStdout(Buffer.from(`${JSON.stringify(collector.frames.shift())}\n`));
    }
  }, 5);
  t.after(() => {
    clearInterval(pump);
    wrapper.destroy();
    collector.socket.end();
  });
  return wrapper;
}

const recapsOf = (events) => events.filter((event) => event.type === "recap");

test("W1: a page mounting after the recap fired gets it only through recap_redeliver, over the real wrapper (#175 S2)", { timeout: 30000 }, async (t) => {
  const TEXT = "Fixing the login redirect; next, add the regression test.";
  const host = await makeRecapHost(t, { reply: () => TEXT });
  const wrapper = await attachWrapper(t, host);

  const subscribed = [];
  wrapper.onEvent((event) => subscribed.push(event));

  host.transport.stdoutAdapter.write(agentEndLine());
  await until(() => recapsOf(subscribed).length === 1, "live recap at the subscribed listener");
  const live = recapsOf(subscribed)[0];
  assert.equal(live.text, TEXT);
  assert.equal(live.sessionId, "recap-session");
  assert.equal(typeof live.hostSeq, "number");

  // A page mounting now subscribes after the fact: nothing replays it.
  const late = [];
  wrapper.onEvent((event) => late.push(event));
  await Bun.sleep(100);
  assert.equal(recapsOf(late).length, 0, "the wrapper never replays a recap to a late listener by itself");

  // The mount handshake: a normal wrapper command, answered by the host.
  assert.deepEqual(await wrapper.send({ type: "recap_redeliver" }), { delivered: true });
  await until(() => recapsOf(late).length === 1, "redelivered recap at the late listener");
  const redelivered = recapsOf(late)[0];
  assert.equal(redelivered.text, TEXT);
  assert.equal(redelivered.sessionId, "recap-session");
  assert.ok(redelivered.hostSeq > live.hostSeq, "past the live copy, so the SSE hostSeq splice lets it through");
  assert.equal(host.calls.length, 1, "no new ephemeral turn");
  assert.deepEqual(host.recorded, [TEXT], "no new journal write");

  // Every subscribed stream gets the re-emitted frame (hence client-side dedupe).
  await until(() => recapsOf(subscribed).length === 2, "re-emission also reaches the already-subscribed listener");
});

test("W2: after the next turn starts, recap_redeliver answers delivered:false and nothing reaches the listener", { timeout: 30000 }, async (t) => {
  const host = await makeRecapHost(t, { reply: () => "A recap." });
  const wrapper = await attachWrapper(t, host);
  const events = [];
  wrapper.onEvent((event) => events.push(event));

  host.transport.stdoutAdapter.write(agentEndLine());
  await until(() => recapsOf(events).length === 1, "live recap");
  host.transport.stdoutAdapter.write('{"type":"agent_start"}\n');

  assert.deepEqual(await wrapper.send({ type: "recap_redeliver" }), { delivered: false });
  await Bun.sleep(100);
  assert.equal(recapsOf(events).length, 1, "stale recap not replayed");
});
