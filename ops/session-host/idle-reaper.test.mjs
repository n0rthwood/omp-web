// #175 S1 regression: recap.idleSeconds can reach 3600 s while the reaper's
// idle window is 10 minutes, so a settled host used to be reaped with a recap
// still due (the recap — and its in-memory buffer — died with the process).
// The reaper's activity guard now includes the pending recap, and its re-arm
// logic is unchanged: it keeps watching and reaps once the recap is delivered.
// Individually runnable: bun test ops/session-host/idle-reaper.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { startIdleReaper } from "./idle.ts";

/** Minimal surface isSessionSettled + the reaper's own guards read. */
function settledSession() {
  return {
    isRunActive: false,
    isStreaming: false,
    hasAdmittedSubmission: false,
    queuedMessageCount: 0,
    wakeSources: undefined,
    isBashRunning: false,
    isCompacting: false,
  };
}

function startReaper({ pending, idleMs = 25 }) {
  const reaped = [];
  const reaper = startIdleReaper({
    session: settledSession(),
    transport: { hasOpenPrompt: () => false },
    hasLiveSubagents: () => false,
    hasPendingRecap: pending,
    onReap: () => { reaped.push(Date.now()); },
    idleMs,
  });
  return { reaper, reaped };
}

async function until(pred, what, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

test("a settled host with no recap due is reaped after the idle window (baseline)", async (t) => {
  const { reaper, reaped } = startReaper({ pending: () => false });
  t.after(() => reaper.stop());
  await until(() => reaped.length === 1, "idle reap");
});

test("never reaps while a recap is pending; reaps once it clears (#175 S1)", async (t) => {
  let pending = true;
  const { reaper, reaped } = startReaper({ pending: () => pending });
  t.after(() => reaper.stop());

  // Six idle windows with a recap due: the guard re-arms every time.
  await Bun.sleep(160);
  assert.equal(reaped.length, 0, "host must outlive the idle window while a recap is due");

  pending = false;
  await until(() => reaped.length === 1, "reap after the recap is delivered");
  await Bun.sleep(80);
  assert.equal(reaped.length, 1, "reaps exactly once");
});

test("a recap armed mid-window holds off a reap that was already scheduled", async (t) => {
  let pending = false;
  const { reaper, reaped } = startReaper({ pending: () => pending, idleMs: 60 });
  t.after(() => reaper.stop());
  // agent_end arrives inside the first window: the recap timer arms and the
  // reaper's tick finds it pending instead of reaping.
  await Bun.sleep(20);
  pending = true;
  await Bun.sleep(200);
  assert.equal(reaped.length, 0);
  pending = false;
  await until(() => reaped.length === 1, "reap after the recap landed");
});
