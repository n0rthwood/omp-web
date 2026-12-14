/**
 * Server-owned wait timing (#186 feature B).
 *
 * Two Unix-ms timestamps, stamped by the session host as prompts are admitted
 * and the run crosses phase transitions, so the browser's "waiting for model"
 * clock is `Date.now() - waitStartedAt` on every tab — a reload or a new tab
 * mid-wait shows the same elapsed instead of restarting from zero (the old
 * client-only clock in hooks/useWaitElapsed.ts).
 *
 * - `admittedAt`: when the current prompt was admitted by the SDK (updated by
 *   every later admission, queued prompts included).
 * - `waitStartedAt`: start of the current model-wait SEGMENT. A segment ends
 *   when the model starts streaming (assistant message_start), a tool starts,
 *   or the run ends; the next segment starts at message_end (assistant output
 *   finished, next model call), the last tool's end, an auto-retry start, or
 *   a post-compaction continuation. Repeated "still waiting" signals never
 *   move an active segment's start.
 *
 * Pure reducer shared by the session host (ops/session-host/web-compat.ts,
 * authoritative) and the web-side rpc-manager mirror (lib/rpc-manager.ts,
 * fallback for older hosts). No journal writes, no SDK patch.
 */

export interface WaitTimingState {
  /** Admission time (Unix ms) of the latest admitted prompt, or null when idle. */
  admittedAt: number | null;
  /** Start (Unix ms) of the current model-wait segment, or null outside one. */
  waitStartedAt: number | null;
  /** Tools currently executing (parallel calls overlap); segment restarts at 0. */
  activeToolCount: number;
}

export const INITIAL_WAIT_TIMING: WaitTimingState = {
  admittedAt: null,
  waitStartedAt: null,
  activeToolCount: 0,
};

export type WaitTimingEvent =
  /** SDK accepted a prompt (queued admissions included). */
  | { kind: "prompt_admitted" }
  /** A prompt finished with no other tracked prompt still open. */
  | { kind: "prompt_settled"; hasOpenPrompts: boolean }
  | { kind: "agent_start" }
  | { kind: "agent_end" }
  | { kind: "session_settled" }
  /** Assistant output began streaming (role-checked by the caller). */
  | { kind: "assistant_message_start" }
  | { kind: "message_end" }
  | { kind: "tool_start" }
  | { kind: "tool_end" }
  | { kind: "auto_retry_start" }
  | { kind: "compaction_end" };

/** Start a segment unless one is already running (or tools are executing). */
function startSegment(state: WaitTimingState, now: number): WaitTimingState {
  if (state.waitStartedAt !== null || state.activeToolCount > 0) return state;
  return { ...state, waitStartedAt: now };
}

export function nextWaitTiming(
  state: WaitTimingState,
  event: WaitTimingEvent,
  now: number,
): WaitTimingState {
  switch (event.kind) {
    case "prompt_admitted":
      // Prompt-level stamp always moves; the segment starts only when idle —
      // a prompt queued into a running turn must not reset its wait clock.
      return startSegment({ ...state, admittedAt: now }, now);
    case "prompt_settled":
      return event.hasOpenPrompts ? state : { ...state, admittedAt: null, waitStartedAt: null };
    case "agent_start":
      // Keep an admission-started segment (parity with the pre-#186 client
      // clock, which ran from send); start one for runs nothing admitted
      // through the prompt path (extension-injected turns).
      return startSegment(state, now);
    case "agent_end":
      // Terminal and mid-prompt (willContinue) ends alike: the next segment,
      // if any, is stamped by the following agent_start / message_end.
      // admittedAt survives until prompt settlement.
      return state.waitStartedAt === null ? state : { ...state, waitStartedAt: null };
    case "session_settled":
      return { ...state, admittedAt: null, waitStartedAt: null };
    case "assistant_message_start":
      return state.waitStartedAt === null ? state : { ...state, waitStartedAt: null };
    case "message_end": {
      // Assistant output finished (or a delivery landed): the next model call
      // is a fresh segment. While tools run, tool_end owns the restart.
      const next = startSegment(state, now);
      return next === state && state.waitStartedAt !== null ? state : next;
    }
    case "tool_start":
      return { ...state, waitStartedAt: null, activeToolCount: state.activeToolCount + 1 };
    case "tool_end": {
      const activeToolCount = Math.max(0, state.activeToolCount - 1);
      return startSegment({ ...state, activeToolCount }, now);
    }
    case "auto_retry_start":
      // The backoff + next attempt is a new wait segment.
      return { ...state, waitStartedAt: now };
    case "compaction_end":
      // A continuation model call follows compaction only inside an admitted
      // prompt; an idle manual compaction starts no segment. Restart the
      // segment so compaction time itself is not counted as model wait.
      if (state.admittedAt === null) return state;
      return { ...state, waitStartedAt: state.activeToolCount > 0 ? null : now };
    default:
      return state;
  }
}

/**
 * Map a wire frame TYPE to a timing event. `message_start` is deliberately
 * absent: its segment-ending effect is assistant-only and needs the payload
 * role check (`assistant_message_start`). `prompt_admitted`/`prompt_settled`
 * are response/prompt_result driven, not type driven.
 */
const FRAME_TYPE_EVENTS: Record<string, WaitTimingEvent> = {
  agent_start: { kind: "agent_start" },
  agent_end: { kind: "agent_end" },
  session_settled: { kind: "session_settled" },
  message_end: { kind: "message_end" },
  tool_execution_start: { kind: "tool_start" },
  tool_execution_end: { kind: "tool_end" },
  auto_retry_start: { kind: "auto_retry_start" },
  compaction_end: { kind: "compaction_end" },
  auto_compaction_end: { kind: "compaction_end" },
};

export function waitTimingEventForFrameType(type: string): WaitTimingEvent | null {
  return FRAME_TYPE_EVENTS[type] ?? null;
}

/** Apply a wire frame type; returns the input state unchanged when unmapped. */
export function applyWaitFrameType(
  state: WaitTimingState,
  type: string,
  now: number,
): WaitTimingState {
  const event = waitTimingEventForFrameType(type);
  return event ? nextWaitTiming(state, event, now) : state;
}

export function waitTimingChanged(a: WaitTimingState, b: WaitTimingState): boolean {
  return a.admittedAt !== b.admittedAt || a.waitStartedAt !== b.waitStartedAt;
}
