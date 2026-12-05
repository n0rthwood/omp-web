import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { nextWaitStart } = await jiti.import("./useWaitElapsed.ts");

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
