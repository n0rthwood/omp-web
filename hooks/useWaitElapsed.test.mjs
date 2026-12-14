import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { elapsedSinceWaitStart, nextWaitStart } = await jiti.import("./useWaitElapsed.ts");

test("a continuing model wait keeps its start time across repeated waiting_model sets", () => {
  let start = nextWaitStart(null, true, 1_000);
  start = nextWaitStart(start, true, 4_000);
  start = nextWaitStart(start, true, 9_500);
  assert.equal(start, 1_000);
});

test("a new model wait after leaving the phase starts from zero", () => {
  let start = nextWaitStart(null, true, 1_000);
  start = nextWaitStart(start, false, 5_000);
  assert.equal(start, null);
  start = nextWaitStart(start, true, 7_000);
  assert.equal(start, 7_000);
});

test("server-stamped segment: elapsed derives from waitStartedAt, so reload/new tab agree", () => {
  // First mount at t=112.3s into the wait.
  assert.equal(elapsedSinceWaitStart(100_000, 112_300), 12_300);
  // A reload / new tab mounts fresh (no local start) but reads the same
  // server stamp: at t=140s it shows 40s, not a restart from zero.
  assert.equal(elapsedSinceWaitStart(100_000, 140_000), 40_000);
});

test("a new server segment stamp resets the elapsed clock", () => {
  // Assistant output / tool drain / retry stamps a fresh waitStartedAt.
  assert.equal(elapsedSinceWaitStart(150_000, 151_000), 1_000);
  assert.equal(elapsedSinceWaitStart(150_000, 162_500), 12_500);
});

test("a future server stamp (clock skew) clamps to zero, never negative", () => {
  assert.equal(elapsedSinceWaitStart(200_000, 199_000), 0);
});
