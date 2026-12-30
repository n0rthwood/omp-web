// #212: validation helpers for POST /api/sessions/[id]/smart-todo/answer.
// Kept outside the Next.js route module because a route file may only export
// its HTTP handlers and segment config.

export class SmartTodoAnswerValidationError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "SmartTodoAnswerValidationError";
  }
}

export function parseSmartTodoAnswerBody(body: unknown): { decisionId: string; answer: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new SmartTodoAnswerValidationError("Request body must be a JSON object", 400);
  }
  const { decisionId, answer } = body as { decisionId?: unknown; answer?: unknown };
  if (typeof decisionId !== "string" || !decisionId.trim()) {
    throw new SmartTodoAnswerValidationError("decisionId must be a non-empty string", 400);
  }
  const id = decisionId.trim();
  if (/\s/.test(id)) {
    throw new SmartTodoAnswerValidationError("decisionId must be a single token", 400);
  }
  if (typeof answer !== "string" || !answer.trim()) {
    throw new SmartTodoAnswerValidationError("answer must be a non-empty string", 400);
  }
  const text = answer.trim();
  if (text.length > 10000) {
    throw new SmartTodoAnswerValidationError("answer must be at most 10000 characters", 400);
  }
  return { decisionId: id, answer: text };
}

/** The decision in the newest journal state, or null when there is no
 *  Smart TODO state / no such decision. */
export function findSmartTodoDecision(
  state: unknown,
  decisionId: string,
): Record<string, unknown> | null {
  if (typeof state !== "object" || state === null || Array.isArray(state)) return null;
  if (!("decisions" in state)) return null;
  const decisions: unknown = state.decisions;
  if (!Array.isArray(decisions)) return null;
  const found = decisions.find(
    (d): d is Record<string, unknown> =>
      typeof d === "object" && d !== null && !Array.isArray(d) && "id" in d && d.id === decisionId,
  );
  return found ?? null;
}
