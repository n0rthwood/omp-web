import { apiPath } from "./api-path";

// Client-side helper for POST /api/agent/[id].
//
// Every /api/agent/[id] route returns one of:
//   { success: true, data: <result> }
//   { error: string }              (non-2xx)
//
// Call sites previously repeated the same 5-line fetch block 13× in
// hooks/useAgentSession.ts. This helper collapses that down to one line.

export class AgentCommandError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly accepted?: boolean,
  ) {
    super(message);
    this.name = "AgentCommandError";
  }
}

export function isPromptRejectedError(error: unknown): error is AgentCommandError {
  return error instanceof AgentCommandError
    && error.code === "prompt_rejected"
    && error.accepted === false;
}

/**
 * The human-readable failure reason for an API response: the server's own
 * `error` field when present, otherwise a bare status line. Shared by every
 * client fetch so a rejected request surfaces e.g. "database disk image is
 * malformed" instead of an opaque "HTTP 500" (#83).
 */
export function apiErrorMessage(
  status: number,
  body: { error?: unknown } | null | undefined,
): string {
  return typeof body?.error === "string" && body.error ? body.error : `HTTP ${status}`;
}

export async function sendAgentCommand<T = unknown>(
  sessionId: string,
  command: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(apiPath(`/api/agent/${encodeURIComponent(sessionId)}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    data?: T;
    error?: string;
    code?: string;
    accepted?: boolean;
  };
  if (!res.ok || body.error) {
    throw new AgentCommandError(
      apiErrorMessage(res.status, body),
      res.status,
      body.code,
      body.accepted,
    );
  }
  return body.data as T;
}

export interface SmartTodoAnswerResult {
  decisionId: string;
  handled: boolean;
  /** True when the route returned the previously committed thread message
   *  for this inputEventId instead of appending a duplicate. */
  duplicate?: boolean;
  inputEventId?: string;
  threadMessageId?: string;
  threadMessageSeq?: number;
  threadVersion?: number;
}

export interface SmartTodoAnswerOptions {
  /** Stable owner-input identity. Generate once per submit attempt and reuse
   *  on retry so a re-delivery is idempotent (design §6 / A.5). */
  inputEventId?: string;
  /** Last thread seq the caller saw; the authoritative reducer 409s on a
   *  stale value so an answer never lands on a newer question. */
  expectedThreadSeq?: number;
  ownerMessageId?: string;
  branchId?: string;
  goalId?: string;
}

/** A fresh stable input-event id for one Smart TODO answer attempt. */
export function newSmartTodoInputEventId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `input-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * #212 / Smart TODO v2 (design §6): answer a `waiting_owner` owner decision
 * via the dedicated route, appending to its thread. The request carries a
 * stable `inputEventId` (generated once per attempt, reused on retry) and
 * the decision's current `expectedThreadSeq`; a 409 is thrown as an
 * AgentCommandError with status 409 so callers can refresh and show a
 * conflict message instead of overwriting the newer thread state. A
 * duplicate delivery returns the original commit with `duplicate: true`.
 */
export async function submitSmartTodoAnswer(
  sessionId: string,
  decisionId: string,
  answer: string,
  options: SmartTodoAnswerOptions = {},
): Promise<SmartTodoAnswerResult> {
  const res = await fetch(apiPath(`/api/sessions/${encodeURIComponent(sessionId)}/smart-todo/answer`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      decisionId,
      answer,
      inputEventId: options.inputEventId ?? newSmartTodoInputEventId(),
      ...(options.expectedThreadSeq !== undefined ? { expectedThreadSeq: options.expectedThreadSeq } : {}),
      ...(options.ownerMessageId ? { ownerMessageId: options.ownerMessageId } : {}),
      ...(options.branchId ? { branchId: options.branchId } : {}),
      ...(options.goalId ? { goalId: options.goalId } : {}),
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    data?: SmartTodoAnswerResult;
    error?: string;
    code?: string;
    accepted?: boolean;
  };
  if (!res.ok || body.error) {
    throw new AgentCommandError(
      apiErrorMessage(res.status, body),
      res.status,
      body.code,
      body.accepted,
    );
  }
  return body.data as SmartTodoAnswerResult;
}

/**
 * Mount handshake for the idle recap (#175): ask the session host to re-emit
 * its buffered recap. A recap that fired while no stream was subscribed is
 * dropped by the wrapper (it stays attached, so the host's attach-time
 * delivery never reruns), so a view that mounts later requests it explicitly.
 * The recap itself arrives as a "recap" event on the live stream; the result
 * only says whether the host held one. Send it after the stream is connected,
 * and only for an existing, live session.
 */
export async function requestRecapRedelivery(sessionId: string): Promise<boolean> {
  const data = await sendAgentCommand<{ delivered?: boolean } | null>(sessionId, { type: "recap_redeliver" });
  return data?.delivered === true;
}
