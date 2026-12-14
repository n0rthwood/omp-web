import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  INITIAL_WAIT_TIMING,
  applyWaitFrameType,
  nextWaitTiming,
  waitTimingEventForFrameType,
} = await jiti.import("./wait-timing.ts");

const at = (state, kind, now) => nextWaitTiming(state, { kind }, now);

test("admission stamps admittedAt and starts the first segment; agent_start keeps it", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  assert.equal(s.admittedAt, 1_000);
  assert.equal(s.waitStartedAt, 1_000);
  s = at(s, "agent_start", 1_050);
  assert.equal(s.waitStartedAt, 1_000, "segment runs from admission, not agent_start");
});

test("a queued prompt admission updates admittedAt without resetting the segment", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  s = at(s, "prompt_admitted", 5_000);
  assert.equal(s.admittedAt, 5_000);
  assert.equal(s.waitStartedAt, 1_000);
});

test("assistant output ends the segment; message_end starts the next one", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  s = at(s, "assistant_message_start", 3_000);
  assert.equal(s.waitStartedAt, null);
  assert.equal(s.admittedAt, 1_000);
  s = at(s, "message_end", 8_000);
  assert.equal(s.waitStartedAt, 8_000);
  // Repeated still-waiting signals never move an active segment.
  s = at(s, "agent_start", 9_000);
  s = at(s, "message_end", 9_500);
  assert.equal(s.waitStartedAt, 8_000);
});

test("tools end the segment; it restarts only when the last tool drains", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  s = at(s, "tool_start", 2_000);
  s = at(s, "tool_start", 2_100);
  assert.equal(s.waitStartedAt, null);
  assert.equal(s.activeToolCount, 2);
  s = at(s, "tool_end", 6_000);
  assert.equal(s.waitStartedAt, null, "one tool still running");
  s = at(s, "message_end", 6_100);
  assert.equal(s.waitStartedAt, null, "toolResult delivery does not start a segment over running tools");
  s = at(s, "tool_end", 7_000);
  assert.equal(s.waitStartedAt, 7_000);
  assert.equal(s.activeToolCount, 0);
});

test("auto_retry_start restarts the segment (backoff + next attempt)", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  s = at(s, "auto_retry_start", 4_000);
  assert.equal(s.waitStartedAt, 4_000);
  assert.equal(s.admittedAt, 1_000);
});

test("compaction_end restarts the segment only inside an admitted prompt", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  s = at(s, "compaction_end", 30_000);
  assert.equal(s.waitStartedAt, 30_000, "compaction time is not model wait");
  const idle = at(INITIAL_WAIT_TIMING, "compaction_end", 30_000);
  assert.equal(idle.waitStartedAt, null, "idle manual compaction starts no segment");
});

test("agent_end clears the segment but keeps admission until settlement", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  s = at(s, "agent_end", 9_000);
  assert.equal(s.waitStartedAt, null);
  assert.equal(s.admittedAt, 1_000);
  // Queued continuation: next agent_start opens a fresh segment, same admission.
  s = at(s, "agent_start", 9_050);
  assert.equal(s.waitStartedAt, 9_050);
  s = nextWaitTiming(s, { kind: "prompt_settled", hasOpenPrompts: false }, 12_000);
  assert.equal(s.admittedAt, null);
  assert.equal(s.waitStartedAt, null);
});

test("prompt_settled with other prompts open keeps both stamps", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  s = nextWaitTiming(s, { kind: "prompt_settled", hasOpenPrompts: true }, 2_000);
  assert.equal(s.admittedAt, 1_000);
  assert.equal(s.waitStartedAt, 1_000);
});

test("session_settled clears everything", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  s = at(s, "session_settled", 2_000);
  assert.deepEqual(
    { admittedAt: s.admittedAt, waitStartedAt: s.waitStartedAt },
    { admittedAt: null, waitStartedAt: null },
  );
});

test("reload/new-tab: the same stamps yield growing elapsed at later read times", () => {
  // The browser clock is Date.now() - waitStartedAt; nothing client-side is
  // seeded at mount, so two tabs reading the same get_state stamps agree.
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 100_000);
  const elapsedAt = (now) => now - s.waitStartedAt;
  assert.equal(elapsedAt(112_300), 12_300);
  assert.equal(elapsedAt(140_000), 40_000);
  s = at(s, "assistant_message_start", 145_000);
  s = at(s, "message_end", 150_000);
  assert.equal(elapsedAt(151_000), 1_000, "new segment after assistant output");
});

test("frame-type mapping covers segment transitions and ignores the rest", () => {
  let s = at(INITIAL_WAIT_TIMING, "prompt_admitted", 1_000);
  s = applyWaitFrameType(s, "tool_execution_start", 2_000);
  assert.equal(s.waitStartedAt, null);
  s = applyWaitFrameType(s, "tool_execution_end", 5_000);
  assert.equal(s.waitStartedAt, 5_000);
  s = applyWaitFrameType(s, "auto_compaction_end", 9_000);
  assert.equal(s.waitStartedAt, 9_000);
  assert.equal(waitTimingEventForFrameType("message_start"), null, "role check owns message_start");
  assert.equal(waitTimingEventForFrameType("message_update"), null);
  assert.equal(applyWaitFrameType(s, "turn_start", 10_000), s, "unmapped types pass through");
});
