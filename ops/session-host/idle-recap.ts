/**
 * Idle recap for web session hosts (#175). Port of the SDK TUI's idle recap
 * (pi-coding-agent src/modes/controllers/event-controller.ts #scheduleIdleRecap
 * / #runIdleRecap): after a settled turn leaves the session idle past
 * `recap.idleSeconds`, run an ephemeral side-channel turn (the same pipeline
 * as `/btw`; replies are never appended to session history), journal the full
 * text via SessionManager.recordRecap (history.db only), and deliver it to the
 * web tier as a HostRecapFrame. The TUI wiring lives only in interactive mode,
 * so RPC hosts (omp-web session hosts) need this host-side timer.
 */
import type { AgentSession, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { prompt } from "@oh-my-pi/pi-utils";
import { getOmpSetting } from "../../lib/omp-setting-access";
import { listStaticMappings, listStaticMappingsForSession, toStaticMapping, type StaticMappingRecord } from "../../lib/static-mapping-store";
import type { HostRecapReport, HostRecapFrame } from "../../lib/session-host-protocol";
import type { Locale } from "../../lib/i18n/types";
import type { SessionTransport } from "./transport";

/** SDK clamp bounds for recap.idleSeconds (event-controller.ts:100-101). */
const RECAP_IDLE_MIN_SECONDS = 1;
const RECAP_IDLE_MAX_SECONDS = 3600;
/** Fallback when recap.idleSeconds is not a finite number (registry default 240). */
const RECAP_IDLE_DEFAULT_SECONDS = 240;

/**
 * Inline copy of the SDK recap prompt template:
 * node_modules/@oh-my-pi/pi-coding-agent/src/prompts/system/recap-user.md
 * (SDK 19.4.11). Rendered with the same pi-utils `prompt.render` the TUI uses,
 * so the wire prompt matches the terminal byte-for-byte.
 * One deliberate deviation (#189): a `language` line naming the UI locale,
 * so the recap follows the UI language instead of drifting with the chat.
 */
const RECAP_USER_TEMPLATE = `<recap>
User stepped away; returning. Recap: <40 words, 1–2 plain sentences, no markdown. Lead: overall goal, current task; then one next action. Skip: root-cause narrative, fix internals, secondary to-dos, em-dash tangents.
{% if language %}
Write the recap in {{language}}.
{% endif %}
{% if goal %}
Overall goal: {{goal}}
{% endif %}
{% if task %}
Active task: {{task}}
{% endif %}
{% if reports %}
Published reports from this session:
{{reports}}
{% endif %}
</recap>`;

const STATIC_PUBLIC_PATH_RE = /\/static\/([^/?#\s"'<>]+)\/([^/?#\s"'<>]+)/g;

function collectPublicPathIds(value: unknown, ids: Set<string>, seen: Set<object>): void {
  if (typeof value === "string") {
    STATIC_PUBLIC_PATH_RE.lastIndex = 0;
    for (let match = STATIC_PUBLIC_PATH_RE.exec(value); match !== null; match = STATIC_PUBLIC_PATH_RE.exec(value)) {
      try {
        ids.add(decodeURIComponent(match[2]));
      } catch {
        // A truncated percent escape is not a usable mapping id.
      }
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectPublicPathIds(item, ids, seen);
    return;
  }
  for (const item of Object.values(value)) collectPublicPathIds(item, ids, seen);
}

function isToolResultMessage(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.role === "toolResult"
    || record.role === "tool_result"
    || record.type === "toolResult"
    || record.type === "tool_result";
}

function createToolCallIds(messages: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message === null || typeof message !== "object" || Array.isArray(message)) continue;
    const record = message as Record<string, unknown>;
    if (record.role !== "assistant" || !Array.isArray(record.content)) continue;
    for (const block of record.content) {
      if (block === null || typeof block !== "object" || Array.isArray(block)) continue;
      const call = block as Record<string, unknown>;
      if (call.type !== "toolCall") continue;
      const id = typeof call.toolCallId === "string" ? call.toolCallId : call.id;
      if (typeof id !== "string" || id.length === 0) continue;
      const serialized = JSON.stringify(call);
      const normalized = serialized.replace(/\\"/g, '"');
      if (normalized.includes("static-content/cli.ts")
        && /"(?:command|op|action)"\s*:\s*"create"/.test(normalized)) {
        ids.add(id);
      }
    }
  }
  return ids;
}

function recoverPublishedMappingIds(messages: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  const createIds = createToolCallIds(messages);
  for (const message of messages) {
    if (!isToolResultMessage(message) || message.isError === true) continue;
    const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
    if (!toolCallId || !createIds.has(toolCallId)) continue;
    collectPublicPathIds(message, ids, new Set());
  }
  return ids;
}

function reportFromMapping(mapping: StaticMappingRecord): HostRecapReport {
  const response = toStaticMapping(mapping);
  return {
    id: response.id,
    label: response.label,
    publicPath: response.publicPath,
    createdAt: response.createdAt,
  };
}

/**
 * Resolve reports from the session stamp first, then recover legacy mappings
 * from tool-result output in this session's in-memory transcript. A stamped
 * row from another session is never admitted by the journal fallback.
 */
export function collectRecapReports(
  session: Pick<AgentSession, "sessionId" | "messages">,
): HostRecapReport[] {
  const sessionId = session.sessionId.trim();
  const reports = new Map<string, HostRecapReport>();
  for (const mapping of listStaticMappingsForSession(sessionId)) {
    reports.set(mapping.id, {
      id: mapping.id,
      label: mapping.label,
      publicPath: mapping.publicPath,
      createdAt: mapping.createdAt,
    });
  }

  const journalIds = recoverPublishedMappingIds(session.messages);
  for (const mapping of listStaticMappings()) {
    if (mapping.state !== "active" || !journalIds.has(mapping.id)) continue;
    if (mapping.sessionId !== undefined && mapping.sessionId !== sessionId) continue;
    reports.set(mapping.id, reportFromMapping(mapping));
  }

  return [...reports.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

function reportsPromptText(reports: readonly HostRecapReport[]): string {
  return reports.map((report) => `${report.label}: ${report.publicPath}`).join("\n");
}

/**
 * 1-based ordinal of the user turn a recap summarizes (#203): the count of
 * `message.role === "user"` entries on the session's active branch at recap
 * time (same definition as the session-list `userMessages` count). Prefers
 * `sessionManager.getBranchView()` then `getBranch()`; when neither accessor
 * exists (or throws), falls back to counting `session.messages`. Returns
 * undefined when the count is 0 or cannot be computed, so callers omit the
 * `turn` key entirely.
 */
export function countRecapTurn(
  session: Pick<AgentSession, "messages">,
  sessionManager: Pick<SessionManager, "getBranchView" | "getBranch">,
): number | undefined {
  const accessors: Array<(() => readonly unknown[] | undefined) | undefined> = [
    typeof sessionManager.getBranchView === "function" ? () => sessionManager.getBranchView() : undefined,
    typeof sessionManager.getBranch === "function" ? () => sessionManager.getBranch() : undefined,
  ];
  for (const accessor of accessors) {
    if (!accessor) continue;
    let branch: readonly unknown[] | undefined;
    try {
      branch = accessor();
    } catch {
      continue;
    }
    if (!Array.isArray(branch)) continue;
    let count = 0;
    for (const entry of branch) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (!("type" in entry) || entry.type !== "message") continue;
      if (!("message" in entry)) continue;
      const message = entry.message;
      if (message !== null && typeof message === "object" && "role" in message && message.role === "user") {
        count += 1;
      }
    }
    return count > 0 ? count : undefined;
  }
  if (!Array.isArray(session?.messages)) return undefined;
  let count = 0;
  for (const message of session.messages) {
    if (message !== null && typeof message === "object" && "role" in message && message.role === "user") {
      count += 1;
    }
  }
  return count > 0 ? count : undefined;
}

/** Output language named in the recap prompt for a UI locale (#189).
 *  Missing/unknown locales default to English, matching the UI default. */
export function recapOutputLanguage(locale?: Locale): string {
  return locale === "zh-CN" ? "Chinese (简体中文)" : "English";
}

/** Render the SDK recap template with the UI-locale output instruction. */
export function buildRecapPrompt(goal: string, locale?: Locale, reports: readonly HostRecapReport[] = []): string {
  return prompt.render(RECAP_USER_TEMPLATE, {
    goal,
    task: "",
    language: recapOutputLanguage(locale),
    reports: reportsPromptText(reports),
  });
}

export interface IdleRecapOptions {
  session: AgentSession;
  sessionManager: SessionManager;
  settings: Settings;
  transport: SessionTransport;
  /** Host teardown gate (web-compat's `disposed` flag): a recap that lands
   *  after dispose emits nothing. */
  isDisposed: () => boolean;
  /** UI locale at host spawn (#189): the recap is written in this language
   *  regardless of the conversation language. Defaults to English. */
  locale?: Locale;
}

export interface IdleRecap {
  /** Arm the idle timer after a terminal agent_end; cancels any pending arm. */
  arm(): void;
  /** Cancel the pending timer AND abort an in-flight ephemeral recap turn.
   *  Keeps the buffered text (arm() calls it too): see clearBuffered(). */
  cancel(): void;
  /** True while a recap is due: the idle timer is armed or its ephemeral turn
   *  is in flight. The idle reaper must not reap the host while this holds
   *  (`recap.idleSeconds` can exceed the reaper's idle window). */
  pending(): boolean;
  /** Latest recap text for host_attach / recap_redeliver delivery; undefined
   *  until one lands. A new recap replaces the buffer; delivery never clears it. */
  bufferedRecap(): string | undefined;
  /** Reports paired with the latest buffered recap, when any. */
  bufferedReports(): HostRecapReport[] | undefined;
  /** Turn ordinal paired with the latest buffered recap, when determined (#203). */
  bufferedTurn(): number | undefined;
  /** Drop the buffered text and its report metadata: new work superseded it,
   *  so a host that stays alive must not replay an hours-old recap on a later mount. */
  clearBuffered(): void;
  /** Final teardown: cancel the timer and any in-flight turn. */
  dispose(): void;
}

export function createIdleRecap(options: IdleRecapOptions): IdleRecap {
  const { session, sessionManager, settings, transport, isDisposed } = options;
  let timer: Timer | undefined;
  let abort: AbortController | undefined;
  let buffered: string | undefined;
  let bufferedReports: HostRecapReport[] | undefined;
  let bufferedTurn: number | undefined;
  let disposed = false;

  /**
   * Idle gate shared by the timer fire and the post-reply re-check (TUI
   * parity: a stale recap must never paint over fresh work).
   *
   * `hasOpenPrompt` is deliberately NOT part of the ARM gate: on the wire
   * `prompt_result` follows `agent_end` (rpc-prompt-results.ts observe()
   * writes prompt_result after the agent_end frame, via setImmediate), so an
   * admitted prompt is still open at arm time. By the fire-time re-check
   * prompt_result has landed for any settled turn, so including it there is
   * correct: an open prompt 240s after arm means the session never settled.
   */
  function idleConditionsHold(): boolean {
    if (disposed || isDisposed()) return false;
    if (session.isStreaming) return false;
    if (session.isCompacting) return false;
    if (session.isBashRunning) return false;
    if (transport.hasOpenPrompt()) return false;
    return true;
  }

  /** Goal anchor: live goal objective, falling back to the session name
   *  (TUI #idleRecapGoalText). The web host has no controller todo state, so
   *  the template's `task` slot stays empty. */
  function recapGoalText(): string {
    const objective = session.getGoalModeState()?.goal.objective?.trim();
    if (objective) return objective;
    return sessionManager.getSessionName()?.trim() ?? "";
  }

  function runRecap(): void {
    if (!idleConditionsHold()) return;
    if (!session.model) return;
    if (session.messages.length === 0) return;
    const reports = collectRecapReports(session);
    const turn = countRecapTurn(session, sessionManager);
    const promptText = buildRecapPrompt(recapGoalText(), options.locale, reports);
    const controller = new AbortController();
    abort = controller;
    void (async () => {
      try {
        const { replyText } = await session.runEphemeralTurn({ promptText, tools: false, signal: controller.signal });
        // Superseded by a newer arm/cancel, aborted, disposed, or the session
        // went busy while the side turn ran: drop the reply.
        if (abort !== controller || controller.signal.aborted) return;
        if (!idleConditionsHold()) return;
        if (!replyText.trim()) return;
        sessionManager.recordRecap(replyText);
        buffered = replyText;
        bufferedReports = reports.length > 0 ? reports : undefined;
        bufferedTurn = turn;
        const frame: HostRecapFrame = {
          type: "recap",
          text: replyText,
          sessionId: session.sessionId,
          ...(reports.length > 0 ? { reports } : {}),
          ...(turn !== undefined ? { turn } : {}),
        };
        transport.emitHostFrame(frame);
      } catch (error) {
        // An abort is the supersede path, not a failure. Real errors (e.g. a
        // model that rejects tools:false) log only; no frame is emitted.
        if (!controller.signal.aborted) {
          console.error("[pi-web] idle recap turn failed:", error instanceof Error ? (error.stack ?? error.message) : String(error));
        }
      } finally {
        if (abort === controller) abort = undefined;
      }
    })();
  }

  function arm(): void {
    cancel();
    if (disposed) return;
    // Disabled ⇒ no timer ever (registry default: enabled).
    if (getOmpSetting<boolean>(settings, "recap.enabled") === false) return;
    // Arm gate: terminal turn-end with the session genuinely idle, a model to
    // ask, and history to recap. Anything that moved between arm and fire is
    // caught by the fire-time re-check.
    if (session.isStreaming || session.isCompacting || session.isBashRunning) return;
    if (!session.model) return;
    if (session.messages.length === 0) return;
    const raw = getOmpSetting<number>(settings, "recap.idleSeconds");
    const seconds = Number.isFinite(raw) ? raw : RECAP_IDLE_DEFAULT_SECONDS;
    const clamped = Math.max(RECAP_IDLE_MIN_SECONDS, Math.min(RECAP_IDLE_MAX_SECONDS, seconds));
    timer = setTimeout(() => {
      timer = undefined;
      runRecap();
    }, clamped * 1000);
    // The recap timer must never keep the host process alive on its own
    // (idle.ts reaper pattern).
    timer.unref?.();
  }

  function cancel(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    abort?.abort();
    abort = undefined;
  }

  function dispose(): void {
    disposed = true;
    cancel();
  }

  return {
    arm,
    cancel,
    pending: () => timer !== undefined || abort !== undefined,
    bufferedRecap: () => buffered,
    bufferedReports: () => bufferedReports?.map((report) => ({ ...report })),
    bufferedTurn: () => bufferedTurn,
    clearBuffered: () => {
      buffered = undefined;
      bufferedReports = undefined;
      bufferedTurn = undefined;
    },
    dispose,
  };
}
