/**
 * Web command compatibility layer for the session host (issue #94, contract
 * §§3–4). The SDK's runRpcMode owns the rpc protocol; this module intercepts
 * the commands whose OLD in-process wrapper behavior differs from the SDK
 * (web-shaped get_state, role-aware set_model, plan mode, fork, bash-only
 * persistence, auto-title, session_info mirrors) and answers them host-side.
 * Everything else is forwarded to the SDK dispatcher verbatim.
 *
 * Ported from lib/rpc-manager.ts @ 822c1cf (AgentSessionWrapper.send and its
 * helpers). Cache invalidation (models-cache/session-reader) stays web-side
 * and is deliberately absent here.
 */
import type { AgentSession, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { SessionManager as SessionManagerClass, tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent";
import {
  buildAvailableSlashCommands,
  type AvailableCommandsSession,
} from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { BUILTIN_SLASH_COMMAND_DEFS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import {
  executeAcpBuiltinSlashCommand,
  type AcpBuiltinSlashCommandResult,
} from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { readPlanFile } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-files";
import {
  readRpcSubagentTranscript,
  RpcSubagentRegistry,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { isSessionSettled } from "@oh-my-pi/pi-coding-agent/session/session-settle";
// The native-continuation arbiter must enforce the SAME auto-advance/cycle
// budget the plugin scheduler enforces (BLOCKER 10), so the exhaustion
// predicate comes from the plugin's own pure protocol module — no drift.
// #220-3: the charge is booked through the plugin's OWN state owner
// (chargeSmartTodoWake -> recordCycleWake -> save), so a native continuation
// is counted against the cycle budget exactly like the plugin's stop-continue
// path — no second bookkeeping rule, and no journal append behind the
// plugin's in-memory state (which its next revision-bearing save would
// clobber).
import { cycleExhausted, type AutoAdvanceCycle } from "../../plugins/smart-todo/src/protocol";
import { chargeSmartTodoWake } from "../../plugins/smart-todo/src/index";
import { calculateTokensPerSecond } from "@oh-my-pi/pi-coding-agent/utils/token-rate";
import type { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { randomBytes } from "crypto";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { getOmpSetting } from "../../lib/omp-setting-access";
import { isNativeGoalCompletionPayload, type NativeGoalCompletionPayload } from "../../lib/goal";
import type { Locale } from "../../lib/i18n/types";
import {
  applyWebPlanModeTransition,
  readPersistedPlanModeState,
  shouldEnterPlanModeOnStartupWeb,
  webPlanModeInfo,
  WEB_DEFAULT_PLAN_FILE_URL,
  type ModeChangeEntryLike,
  type WebPlanModeSession,
} from "../../lib/plan-mode-web";
import { PRESET_FULL } from "../../lib/tool-presets";
import {
  applyTitleLocale,
  buildManualTitleSource,
  fallbackTitle,
  generateSessionTitle,
  mergeTitleMessages,
  normalizeTitleLocale,
  shouldAutoGenerateTitle,
} from "../../lib/session-title";
import { sessionPathKey } from "../../lib/session-path";
import { readSessionHeader } from "../../lib/session-reader";
import type { AgentSessionLike, SlashCommandInfo, ToolInfo } from "../../lib/omp-types";
import { validateAgentImages } from "../../lib/image-attachments";
import type {
  ExtensionUiResponse,
  SessionMessageEntry,
  SessionStatus,
  SubagentSnapshot,
} from "../../lib/types";
import { boundActivePartial, type HostHistoryBoundary, type HostJournalAnchor, type HostRecapFrame, type HostSessionInfoFrame, type HostWaitTimingFrame, type HostWaitToolFrame } from "../../lib/session-host-protocol";
import {
  INITIAL_WAIT_TIMING,
  nextWaitTiming,
  waitTimingChanged,
  waitTimingEventForFrameType,
  type WaitTimingEvent,
  type WaitTimingState,
} from "../../lib/wait-timing";
import { createIdleRecap } from "./idle-recap";
import type { SessionTransport } from "./transport";
import type { WebUiDecoration } from "./ui-decoration";
import { inheritPromptProfile, type ManagedPromptProfile } from "../../lib/prompt-store";
import { afterPlanApprovalText } from "../../lib/prompt-runtime";
import { writePromptBlocksSidecar } from "../../lib/prompt-blocks";

const MAX_SUBAGENT_HISTORY = 128;

/** Wire levels accepted by AgentSession.setThinkingLevel (SDK
 *  ConfiguredThinkingLevel union, rpc-wire.generated.d.ts:277). */
const CONFIGURED_THINKING_LEVELS: Record<string, true> = {
  auto: true, inherit: true, off: true, minimal: true, low: true,
  medium: true, high: true, xhigh: true, max: true,
};

/**
 * Boundary view for the lib helpers that take `AgentSessionLike`
 * (generateSessionTitle). The structural view intentionally widens
 * `modelRegistry.refresh` to `(strategy?: string)`; the SDK narrows it to
 * `ModelRefreshStrategy`, which is not assignable under parameter
 * contravariance. The title helpers never call refresh (they only read
 * getAvailable/getApiKey/resolver), so the view is safe — this is the same
 * boundary the old wrapper crossed by storing `inner: AgentSessionLike`.
 */
type TitleGenerationSession = AgentSessionLike;

/**
 * Boundary view for lib/plan-mode-web helpers. The lib snapshot spells the
 * non-parallel workflow "sequential" while SDK PlanModeState spells it
 * "iterative"; neither value is ever read by these helpers (they only touch
 * enabled/planFilePath/reentry and pass workflow through opaquely), so the
 * views are behavior-identical — same cast boundary as the old wrapper's
 * `inner: AgentSessionLike`.
 */
type WebPlanSession = WebPlanModeSession;

const CODING_TOOL_NAMES: Record<string, true> = Object.fromEntries(
  PRESET_FULL.map((name) => [name, true]),
);

/** SDK dispatcher cases (rpc-mode.ts). Only these are forwarded; anything
 *  else is answered host-side so the SDK's `Unknown command:` never surfaces. */
const SDK_COMMAND_TYPES: Record<string, true> = {
  abort: true,
  abort_and_prompt: true,
  abort_and_restore_queue: true,
  abort_bash: true,
  abort_retry: true,
  bash: true,
  branch: true,
  btw: true,
  btw_cancel: true,
  cancel_subagent: true,
  compact: true,
  cycle_model: true,
  cycle_thinking_level: true,
  export_html: true,
  follow_up: true,
  fork: true,
  get_available_commands: true,
  get_available_models: true,
  get_available_thinking_levels: true,
  get_branch_messages: true,
  get_btw_history: true,
  get_entries: true,
  get_last_assistant_text: true,
  get_login_providers: true,
  get_logout_accounts: true,
  get_messages: true,
  get_messages_page: true,
  get_session_stats: true,
  get_state: true,
  get_subagent_messages: true,
  get_subagents: true,
  get_tree: true,
  goal: true,
  handoff: true,
  live_mute: true,
  live_start: true,
  live_stop: true,
  login: true,
  logout: true,
  negotiate_protocol: true,
  new_session: true,
  open_session: true,
  predict_word: true,
  predict_word_feedback: true,
  promote_queued_message: true,
  prompt: true,
  remove_queued_message: true,
  set_ask_dialog: true,
  set_auto_compaction: true,
  set_auto_retry: true,
  set_cache_warming: true,
  set_event_filter: true,
  set_fast_mode: true,
  set_follow_up_mode: true,
  set_host_tools: true,
  set_host_uri_schemes: true,
  set_interrupt_mode: true,
  set_model: true,
  set_session_name: true,
  set_slow_mode: true,
  set_steering_mode: true,
  set_subagent_subscription: true,
  set_thinking_level: true,
  set_todos: true,
  steer: true,
  steer_subagent: true,
  switch_session: true,
};

/** Commands that must wait for runRpcMode's extension initialization. */
const EXTENSION_GATED_TYPES: Record<string, true> = {
  prompt: true,
  steer: true,
  follow_up: true,
  get_commands: true,
  execute_slash_command: true,
  smart_todo_answer: true,
  smart_todo_start: true,
};

/**
 * A web tool preset names coding tools only; extension tools ride along.
 * A `defaultInactive` extension tool (Smart TODO's `smart_todo`, #209) is the
 * exception: it is switched on by its own extension, so a preset change keeps
 * it only when it is active right now and never activates it.
 */
export function withExtensionTools(session: AgentSession, toolNames: string[]): string[] {
  if (toolNames.length === 0) return [];
  const active = new Set(session.getActiveToolNames());
  const extensionToolNames = session
    .getAllToolNames()
    .filter((name) => CODING_TOOL_NAMES[name] !== true)
    .filter((name) => {
      const tool = session.getToolByName(name) as { defaultInactive?: boolean; hidden?: boolean } | undefined;
      return active.has(name) || !(tool?.defaultInactive === true || tool?.hidden === true);
    });
  return [...new Set([...toolNames, ...extensionToolNames])];
}

/** Tool descriptors for the browser's tool picker. */
function listTools(session: AgentSession): ToolInfo[] {
  return session.getAllToolNames().map((name) => ({
    name,
    description: session.getToolByName(name)?.description ?? "",
  }));
}

function appendSlashCommand(
  commands: SlashCommandInfo[],
  seenNames: Set<string>,
  command: SlashCommandInfo,
): void {
  const name = command.name.trim();
  if (!name || seenNames.has(name)) return;
  seenNames.add(name);
  commands.push({ ...command, name });
}

/**
 * Keep the browser palette aligned with omp's own command registry and
 * discovery pipeline (port of rpc-manager.ts getAvailableSlashCommands).
 */
export async function getAvailableSlashCommands(session: AgentSession): Promise<SlashCommandInfo[]> {
  const commands: SlashCommandInfo[] = [];
  const seenNames = new Set<string>();

  for (const builtin of BUILTIN_SLASH_COMMAND_DEFS) {
    const hint = builtin.inlineHint;
    appendSlashCommand(commands, seenNames, {
      name: builtin.name,
      aliases: builtin.aliases,
      description: builtin.description,
      source: "builtin",
      ...(hint ? { input: { hint } } : {}),
      ...(builtin.subcommands ? { subcommands: builtin.subcommands } : {}),
    });
  }

  // The SDK asks the session whether Spotlight may serve it; the web host has
  // no Spotlight access, so answer false and let /compact advertise only its
  // non-spotlight modes. Forward every member through a facade bound to the
  // REAL session instead of `Object.create(session)`: SDK getters/methods
  // (skills, customCommands, setSlashCommands, …) read private fields, which
  // a prototype-inherited copy does not carry — invoking them on the copy
  // throws "Cannot access invalid private field". Reading the properties
  // here and calling methods as `session.<method>(…)` keeps `this` on the
  // real session, so extension commands are discovered on real sessions.
  const discoverySession: AvailableCommandsSession = {
    get extensionRunner() {
      return session.extensionRunner;
    },
    get customCommands() {
      return session.customCommands;
    },
    get mcpPromptCommands() {
      return session.mcpPromptCommands;
    },
    get skills() {
      return session.skills;
    },
    get skillsSettings() {
      return session.skillsSettings;
    },
    get effectiveExtensionRoots() {
      return session.effectiveExtensionRoots;
    },
    setSlashCommands(slashCommands) {
      session.setSlashCommands(slashCommands);
    },
    get sessionManager() {
      return session.sessionManager;
    },
    isSpotlightCompactionAvailable() {
      return false;
    },
  };
  const discovered = await buildAvailableSlashCommands(discoverySession);
  for (const command of discovered) {
    // Builtins were taken from the complete registry above, including
    // commands without an ACP/text-mode handler such as /plan and /handoff.
    if (command.source === "builtin") continue;
    appendSlashCommand(commands, seenNames, command);
  }

  // Prompt templates are a separate SDK resource from custom commands and
  // file-based commands, so retain them explicitly in the browser contract.
  for (const template of session.promptTemplates) {
    appendSlashCommand(commands, seenNames, {
      name: template.name,
      description: template.description,
      source: "prompt",
      ...(template.source ? { path: template.source } : {}),
    });
  }

  return commands;
}

// ---------------------------------------------------------------------------
// session_info mirror computation (port of runtimeMessageText /
// runtimeMessageActivityMs / runtimeSessionStatus / getRpcSessionInfos).
// ---------------------------------------------------------------------------

function runtimeMessageText(entry: SessionMessageEntry): string {
  if (entry.message.role === "bashExecution" || entry.message.role === "fileMention") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  return content
    .map((block) => block.type === "text" ? block.text : "")
    .filter(Boolean)
    .join(" ");
}

function runtimeMessageActivityMs(entry: SessionMessageEntry): number | undefined {
  if (entry.message.role !== "user" && entry.message.role !== "assistant") return undefined;
  if (typeof entry.message.timestamp === "number") return entry.message.timestamp;
  const timestamp = new Date(entry.timestamp).getTime();
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

/**
 * Coarse {@link SessionStatus} for a live in-memory session, mirroring the
 * SDK's file-tail classification without extra disk I/O (port verbatim).
 */
function runtimeSessionStatus(messages: SessionMessageEntry[], isRunning: boolean): SessionStatus {
  if (isRunning) return "pending";
  const last = messages[messages.length - 1]?.message;
  if (!last) return "unknown";
  switch (last.role) {
    case "assistant":
      if (last.stopReason === "error") return "error";
      if (last.stopReason === "aborted") return "aborted";
      if (last.stopReason === "length") return "interrupted";
      return last.content.some((block) => block.type === "toolCall") ? "interrupted" : "complete";
    case "toolResult":
      return "interrupted";
    case "user":
      return "pending";
    default:
      return "unknown";
  }
}

// ---------------------------------------------------------------------------
// Subagent lifecycle payload shapes (wire frames carry the same payloads the
// old wrapper consumed from session.subscribe).
// ---------------------------------------------------------------------------

interface SubagentLifecyclePayload {
  id?: string;
  index?: number;
  agent?: string;
  agentSource?: "bundled" | "user" | "project";
  description?: string;
  status?: "started" | "completed" | "failed" | "aborted";
  sessionFile?: string;
  parentToolCallId?: string;
}

interface SubagentProgressPayload {
  progress?: { id?: string };
}

interface PromptMeta {
  message: string;
  /** UI locale learned from the prompt frame (#81); drives auto-title prompt. */
  locale?: Locale;
  streamingBehavior?: string;
  /** Client draft identity (#88); rides prompt_result via a host-only frame. */
  promptId?: string;
}

export interface WebCompatOptions {
  session: AgentSession;
  sessionManager: SessionManager;
  settings: Settings;
  promptProfile?: ManagedPromptProfile | null;
  cwd: string;
  transport: SessionTransport;
  /** Decoration is installed by runRpcMode's setToolUIContext callback, which
   *  may run after this module is constructed; absent until then. */
  getDecoration: () => WebUiDecoration | undefined;
  eventBus: EventBus;
  subagentEventBus?: EventBus;
  /** Clean host shutdown: close the shell-owned input → SDK EOF teardown. */
  onShutdown: () => void;
  /** Startup persisted an explicit model default (old wrapper invalidated the
   *  web models cache); carried on the next session_info mirror. */
  modelDefaultChanged?: boolean;
  /** UI locale at host spawn (#189): the idle recap is written in it. */
  locale?: Locale;
}

/** Wire command shape: the transport parses NDJSON; commands carry a string
 *  `type` and optional string `id`. Fields are read with typeof checks at use. */
interface WireCommand {
  type: string;
  id?: string;
  [key: string]: unknown;
}

interface OutboundResponse {
  id?: string;
  command?: string;
  success?: boolean;
  data?: unknown;
  error?: string;
}

interface SlashCommandOutcome {
  handled: boolean;
  output: string[];
  prompt?: string;
}

/** #212: a steer / follow_up admission awaiting its SDK response. The web
 *  wrapper rebuilds steer frames field by field, so the client identity
 *  (clientId / promptId) never reaches the host; the admission is tracked
 *  by the wire request id and the client reconciles by text + kind. */
interface QueuedAdmission {
  kind: "steer" | "follow_up";
  /** Stable host queue identity for this admission (BLOCKER 17):
   *  distinct per admission even for identical message text. */
  queueId: string;
  message: string;
  clientId?: string;
  promptId?: string;
  admittedAt: number;
}

/** Machine-readable flags the answer slash command carries so the plugin
 *  can pass the owner-input identity / expected thread seq to the
 *  authoritative reducer (design §6 / A.5). Appended after the answer
 *  text; `parseSmartTodoAnswerText` strips them again. */
const ANSWER_FLAG_RE = /--(input-event-id|expected-thread-seq|owner-message-id|branch-id|goal-id)=([^\s]+)/g;
const ANSWER_FLAG_IN_TEXT_RE = /(?:^|\s)--(?:input-event-id|expected-thread-seq|owner-message-id|branch-id|goal-id)=[^\s]/;

export interface SmartTodoAnswerMeta {
  inputEventId?: string;
  expectedThreadSeq?: number;
  ownerMessageId?: string;
  /** Scope the answer was written against; the reducer rejects a
   *  mismatch against the committed goal/branch atomically. */
  branchId?: string;
  goalId?: string;
}

/** #212: validate + render the Smart TODO owner-answer slash command.
 *  Whitespace in the answer is collapsed to single spaces: the plugin
 *  parses `/smart-todo answer <id> <text>` by splitting on whitespace, so
 *  a newline would otherwise be indistinguishable from a space anyway and
 *  a multi-line answer must not break the one-line command.
 *
 *  v2: `meta` carries the owner-input identity (`inputEventId`, echoed
 *  as `ownerMessageId` when the caller has no separate message id) and
 *  the `expectedThreadSeq` the reducer compares atomically. The answer
 *  text may not itself contain answer flags. */
export function buildSmartTodoAnswerText(decisionId: unknown, answer: unknown, meta?: SmartTodoAnswerMeta): string {
  if (typeof decisionId !== "string" || !decisionId.trim()) {
    throw new Error("decisionId must be a non-empty string");
  }
  if (typeof answer !== "string" || !answer.trim()) {
    throw new Error("answer must be a non-empty string");
  }
  const id = decisionId.trim();
  if (/\s/.test(id)) throw new Error("decisionId must be a single token");
  const text = answer.trim().replace(/\s+/g, " ");
  if (ANSWER_FLAG_IN_TEXT_RE.test(text)) {
    throw new Error("answer must not contain smart-todo answer flags");
  }
  const flags: string[] = [];
  if (meta) {
    if (meta.inputEventId !== undefined) {
      if (typeof meta.inputEventId !== "string" || !meta.inputEventId.trim() || /\s/.test(meta.inputEventId.trim())) {
        throw new Error("inputEventId must be a single token");
      }
      flags.push(`--input-event-id=${meta.inputEventId.trim()}`);
      const ownerMessageId = meta.ownerMessageId ?? meta.inputEventId;
      if (typeof ownerMessageId !== "string" || !ownerMessageId.trim() || /\s/.test(ownerMessageId.trim())) {
        throw new Error("ownerMessageId must be a single token");
      }
      flags.push(`--owner-message-id=${ownerMessageId.trim()}`);
    }
    if (meta.expectedThreadSeq !== undefined) {
      if (typeof meta.expectedThreadSeq !== "number" || !Number.isInteger(meta.expectedThreadSeq) || meta.expectedThreadSeq < 0) {
        throw new Error("expectedThreadSeq must be a non-negative integer");
      }
      flags.push(`--expected-thread-seq=${meta.expectedThreadSeq}`);
    }
    for (const [key, flag] of [["branchId", "branch-id"], ["goalId", "goal-id"]] as const) {
      const value = meta[key];
      if (value !== undefined) {
        if (typeof value !== "string" || !value.trim() || /\s/.test(value.trim())) {
          throw new Error(`${key} must be a single token`);
        }
        flags.push(`--${flag}=${value.trim()}`);
      }
    }
  }
  return `/smart-todo answer ${id} ${text}${flags.length ? ` ${flags.join(" ")}` : ""}`;
}

/** Inverse of `buildSmartTodoAnswerText`: the bare answer text plus the
 *  owner-input metadata, so the plugin's slash handler (and tests) can
 *  recover the flags without re-parsing them ad hoc. Accepts both the
 *  full command text and the extension args form (`answer d1 …`, the
 *  `/smart-todo` prefix already stripped by the runner). */
export function parseSmartTodoAnswerText(commandText: string): { decisionId: string; answer: string; meta: SmartTodoAnswerMeta } {
  const rest = commandText.replace(/^(?:\/smart-todo\s+)?answer\s+/, "");
  const space = rest.indexOf(" ");
  const decisionId = space === -1 ? rest : rest.slice(0, space);
  let answer = space === -1 ? "" : rest.slice(space + 1);
  const meta: SmartTodoAnswerMeta = {};
  answer = answer.replace(ANSWER_FLAG_RE, (_match, name: string, value: string) => {
    if (name === "input-event-id") meta.inputEventId = value;
    else if (name === "owner-message-id") meta.ownerMessageId = value;
    else if (name === "branch-id") meta.branchId = value;
    else if (name === "goal-id") meta.goalId = value;
    else if (name === "expected-thread-seq" && /^\d+$/.test(value)) meta.expectedThreadSeq = Number(value);
    return "";
  }).trim();
  return { decisionId, answer, meta };
}

/** #212: the Smart TODO start command. Goal auto-start and an explicit
 *  start both go through the extension handler (which owns triggerTurn);
 *  the host only routes it and reports the state change. */
export function buildSmartTodoStartText(): string {
  return "/smart-todo start";
}

export type SmartTodoAttemptStatus = "running" | "completed" | "failed" | "not_found" | "unknown";

/** Summary attempt status from a persisted Smart TODO state entry: the
 *  plugin's rebuild queries this (via `smart_todo_attempt_status`) instead
 *  of assuming "unknown". Pure over the journal state shape. */
export function smartTodoAttemptStatusFromState(state: unknown, attemptId: string): SmartTodoAttemptStatus {
  if (typeof attemptId !== "string" || !attemptId.trim()) return "unknown";
  if (!state || typeof state !== "object" || !("completion" in state)) return "unknown";
  const completion: unknown = state.completion;
  if (!completion || typeof completion !== "object" || !("summaryState" in completion) || !("attemptId" in completion)) return "unknown";
  const c = completion as { summaryState?: unknown; attemptId?: unknown; acknowledged?: unknown };
  if (typeof c.attemptId !== "string" || c.attemptId !== attemptId) return "not_found";
  if (c.summaryState === "acked" && c.acknowledged === true) return "completed";
  if (c.summaryState === "requested" || c.summaryState === "waiting_ack") return "running";
  if (c.summaryState === "failed") return "failed";
  return "unknown";
}

/** True when a journal message entry is a deliverable final assistant text:
 *  non-empty text, no tool calls, and explicitly final (`isFinal` or a
 *  `stop` stopReason). Progress / tool-carrying messages never count. */
function isFinalAssistantMessage(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "message" || !("message" in entry)) return false;
  const message: unknown = entry.message;
  if (typeof message !== "object" || message === null || !("role" in message) || message.role !== "assistant") return false;
  if (!("isFinal" in message) || message.isFinal !== true) {
    if (!("stopReason" in message) || message.stopReason !== "stop") return false;
  }
  if (!("content" in message)) return false;
  if (typeof message.content === "string") return message.content.trim().length > 0;
  if (!Array.isArray(message.content)) return false;
  return message.content.some((block) => typeof block === "object" && block !== null && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string" && block.text.trim().length > 0)
    && !message.content.some((block) => typeof block === "object" && block !== null && "type" in block && block.type === "toolCall");
}

/** Host-authoritative attempt status over the FULL journal (`getEntries`,
 *  not the active branch the plugin sees): the newest `smart-todo-state`
 *  entry binds the attempt, and a final assistant text recorded after it
 *  proves the attempt delivered (`completed`) even when the plugin's
 *  in-memory ack never landed. A persisted requested/waiting_ack binding
 *  with no final text yet is `running` — a timeout or host restart alone
 *  is never proof of non-delivery. No state entry / malformed binding is
 *  `unknown`; a binding for a different attemptId is `not_found`. */
export const SMART_TODO_SUMMARY_RECEIPT_ENTRY = "smart-todo-summary-receipt";

export interface SmartTodoAttemptStatusDetail {
  status: SmartTodoAttemptStatus;
  /** Host-issued run identity from the acceptance receipt. */
  hostRunId?: string;
  /** Durable journal entry id of the terminal final assistant message. */
  finalMessageId?: string;
}

function summaryReceipt(entries: readonly unknown[], attemptId: string, kind: "accepted" | "completed" | "failed"): { hostRunId?: string; finalMessageId?: string; dispatchId?: string } | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "custom" || !("customType" in entry) || entry.customType !== SMART_TODO_SUMMARY_RECEIPT_ENTRY || !("data" in entry) || !entry.data || typeof entry.data !== "object") continue;
    const data = entry.data;
    if (!("kind" in data) || data.kind !== kind || !("attemptId" in data) || data.attemptId !== attemptId) continue;
    return {
      ...("hostRunId" in data && typeof data.hostRunId === "string" ? { hostRunId: data.hostRunId } : {}),
      ...("finalMessageId" in data && typeof data.finalMessageId === "string" ? { finalMessageId: data.finalMessageId } : {}),
      ...("dispatchId" in data && typeof data.dispatchId === "string" ? { dispatchId: data.dispatchId } : {}),
    };
  }
  return undefined;
}

/** Index of the journalled summary dispatch for `attemptId` after
 *  `afterIndex`: the `smart-todo:complete` custom message the SDK
 *  persisted when the request actually entered the transcript. */
function summaryDispatchIndex(entries: readonly unknown[], attemptId: string, afterIndex: number): number {
  for (let i = afterIndex + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "custom_message" || !("customType" in entry) || entry.customType !== "smart-todo:complete" || !("details" in entry) || !entry.details || typeof entry.details !== "object") continue;
    const details = entry.details;
    if (!("smartTodoSummary" in details) || !details.smartTodoSummary || typeof details.smartTodoSummary !== "object") continue;
    const marker = details.smartTodoSummary;
    if ("attemptId" in marker && marker.attemptId === attemptId) return i;
  }
  return -1;
}

function summaryReceiptIndex(entries: readonly unknown[], attemptId: string, kind: "accepted" | "completed" | "failed"): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "custom" || !("customType" in entry) || entry.customType !== SMART_TODO_SUMMARY_RECEIPT_ENTRY || !("data" in entry) || !entry.data || typeof entry.data !== "object") continue;
    const data = entry.data;
    if (!("kind" in data) || data.kind !== kind || !("attemptId" in data) || data.attemptId !== attemptId) continue;
    return i;
  }
  return -1;
}

function assistantEntryText(message: unknown): string {
  if (!message || typeof message !== "object" || !("content" in message)) return "";
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.filter((b): b is { type: string; text?: unknown } => typeof b === "object" && b !== null && "type" in b && b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("").trim();
}

export function smartTodoAttemptStatusDetail(entries: readonly unknown[], attemptId: string, runId?: string, liveRun?: boolean): SmartTodoAttemptStatusDetail {
  if (typeof attemptId !== "string" || !attemptId.trim() || !Array.isArray(entries)) return { status: "unknown" };
  let stateIndex = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (typeof entry === "object" && entry !== null && "type" in entry && entry.type === "custom" && "customType" in entry && entry.customType === "smart-todo-state" && "data" in entry && typeof entry.data === "object" && entry.data !== null) {
      stateIndex = i;
      break;
    }
  }
  if (stateIndex === -1) return { status: "unknown" };
  const stateEntry: unknown = entries[stateIndex];
  const state: unknown = typeof stateEntry === "object" && stateEntry !== null && "data" in stateEntry ? stateEntry.data : undefined;
  const base = smartTodoAttemptStatusFromState(state, attemptId);
  if (base === "completed" || base === "failed" || base === "not_found" || base === "unknown") return { status: base };
  const terminal = summaryReceipt(entries, attemptId, "completed");
  if (terminal && (!runId || !terminal.hostRunId || terminal.hostRunId === runId)) return { status: "completed", ...(terminal.hostRunId ? { hostRunId: terminal.hostRunId } : {}), ...(terminal.finalMessageId ? { finalMessageId: terminal.finalMessageId } : {}) };
  const failedReceipt = summaryReceipt(entries, attemptId, "failed");
  if (failedReceipt && (!runId || !failedReceipt.hostRunId || failedReceipt.hostRunId === runId)) return { status: "failed", ...(failedReceipt.hostRunId ? { hostRunId: failedReceipt.hostRunId } : {}) };
  const accepted = summaryReceipt(entries, attemptId, "accepted");
  const acceptedIndex = summaryReceiptIndex(entries, attemptId, "accepted");
  const dispatchIndex = summaryDispatchIndex(entries, attemptId, stateIndex);
  if (dispatchIndex === -1 && !accepted) return { status: "not_found" };
  const boundRunId = typeof state === "object" && state !== null && "completion" in state && typeof state.completion === "object" && state.completion !== null && "runId" in state.completion && typeof state.completion.runId === "string" && state.completion.runId.trim() ? state.completion.runId : undefined;
  // Durable terminal evidence AFTER the dispatch is authoritative even
  // when an accepted receipt exists: a crash after acceptance with only
  // the accepted receipt must not strand the attempt, and a qualifying
  // final / terminal failure recorded in the journal settles it.
  const effectiveBound = boundRunId ?? accepted?.hostRunId ?? runId;
  if (dispatchIndex !== -1 && effectiveBound) {
    for (let i = dispatchIndex + 1; i < entries.length; i++) {
      const entry = entries[i];
      if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "message" || !("message" in entry)) continue;
      const message: unknown = entry.message;
      if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant") continue;
      const entryRunId = "runId" in message && typeof message.runId === "string" ? message.runId : undefined;
      if (entryRunId !== effectiveBound) continue;
      if (typeof runId === "string" && entryRunId !== runId) continue;
      if (isFinalAssistantMessage(entry)) return { status: "completed", ...(accepted?.hostRunId ? { hostRunId: accepted.hostRunId } : {}), ...(typeof entry.id === "string" ? { finalMessageId: entry.id } : {}) };
      const stopReason = "stopReason" in message && typeof message.stopReason === "string" ? message.stopReason : undefined;
      const content = "content" in message ? message.content : undefined;
      const hasToolCall = Array.isArray(content) && content.some((b) => typeof b === "object" && b !== null && "type" in b && b.type === "toolCall");
      if (!hasToolCall && (stopReason === "abort" || stopReason === "aborted" || stopReason === "error" || stopReason === "cancelled" || stopReason === "length" || (stopReason === "stop" && assistantEntryText(message).length === 0))) {
        return { status: "failed", ...(accepted?.hostRunId ? { hostRunId: accepted.hostRunId } : {}) };
      }
    }
  }
  if (accepted) {
    if (acceptedIndex !== -1) {
      for (let i = acceptedIndex + 1; i < entries.length; i++) {
        const entry = entries[i];
        if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "custom_message" || !("customType" in entry) || entry.customType !== "smart-todo:complete" || !("details" in entry) || !entry.details || typeof entry.details !== "object") continue;
        const details = entry.details;
        if (details && typeof details === "object" && "smartTodoSummary" in details && details.smartTodoSummary && typeof details.smartTodoSummary === "object" && "attemptId" in details.smartTodoSummary && typeof details.smartTodoSummary.attemptId === "string" && details.smartTodoSummary.attemptId !== attemptId) {
          return { status: "failed", ...(accepted.hostRunId ? { hostRunId: accepted.hostRunId } : {}) };
        }
      }
    }
    // Live-run reconciliation: an accepted receipt with no live run
    // owning it and no durable terminal evidence is an interrupted
    // attempt, not genuinely running work.
    if (liveRun === false) return { status: "failed", ...(accepted.hostRunId ? { hostRunId: accepted.hostRunId } : {}) };
    return { status: "running", ...(accepted.hostRunId ? { hostRunId: accepted.hostRunId } : {}) };
  }
  return { status: "running" };
}

export function smartTodoAttemptStatusFromEntries(entries: readonly unknown[], attemptId: string, runId?: string, liveRun?: boolean): SmartTodoAttemptStatus {
  return smartTodoAttemptStatusDetail(entries, attemptId, runId, liveRun).status;
}

/** Smart TODO execution arbiter for native-goal continuation. The SDK's
 *  RpcGoalController (`modes/rpc/rpc-goal.ts`) decides continuation solely
 *  from the native goal's enabled/active state — it has no Smart TODO
 *  view. The host therefore arbitrates at the only reachable seam: when
 *  the latest journalled Smart TODO state blocks execution (active
 *  onboarding draft, non-active control, disabled, terminal root, a
 *  failed summary, or an exhausted auto-advance/cycle budget), the host
 *  pauses the native goal, which flips `enabled`/`status` so the SDK's own
 *  `continuationWanted()` gate suppresses the next continuation. No
 *  journalled state = no arbiter. */
const SMART_TODO_ACTIVE_DRAFT_STATUSES: Record<string, true> = {
  draft_grounding: true, draft_clarifying: true, draft_planning: true,
  draft_review: true, draft_publishing: true, draft_proposed: true, draft_blocked: true,
};
export function smartTodoAllowsNativeContinuation(entries: readonly unknown[]): boolean {
  // Post-reset segment only: pre-reset state/draft history is not
  // authority for the new epoch.
  let segmentStart = 0;
  for (let i = entries.length - 1; i >= 0; i--) { const e = entries[i] as { type?: unknown } | null; if (e && typeof e === "object" && e.type === "reset_boundary") { segmentStart = i + 1; break; } }
  let state: unknown;
  for (let i = entries.length - 1; i >= segmentStart; i--) {
    const entry = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | null;
    if (entry && typeof entry === "object" && entry.type === "custom" && entry.customType === "smart-todo-state" && entry.data && typeof entry.data === "object") { state = entry.data; break; }
  }
  // First onboarding: no committed state yet, but a persisted draft
  // entry blocks native continuation exactly like a committed draft.
  for (let i = entries.length - 1; i >= segmentStart; i--) {
    const entry = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | null;
    if (entry && typeof entry === "object" && entry.type === "custom" && entry.customType === "smart-todo-onboarding" && entry.data && typeof entry.data === "object") {
      const draft = (entry.data as { draft?: unknown }).draft;
      if (draft && typeof draft === "object" && typeof (draft as { status?: unknown }).status === "string" && SMART_TODO_ACTIVE_DRAFT_STATUSES[(draft as { status: string }).status]) return false;
      break;
    }
  }
  if (!state || typeof state !== "object") return true;
  const st = state as { disabled?: unknown; onboarding?: { status?: unknown } | null; control?: { mode?: unknown }; nodes?: Array<{ id?: unknown; status?: unknown }>; completion?: { summaryFailed?: unknown }; cycle?: unknown };
  if (st.disabled === true) return false;
  if (st.onboarding && typeof st.onboarding.status === "string" && SMART_TODO_ACTIVE_DRAFT_STATUSES[st.onboarding.status]) return false;
  if (st.control && typeof st.control.mode === "string" && st.control.mode !== "active") return false;
  if (st.completion?.summaryFailed === true) return false;
  // BLOCKER 10: the plugin scheduler refuses to auto-advance once the cycle
  // budget is exhausted (evaluateGates / cycleExhausted). Native
  // continuation is the host's own auto-advance and must obey the same
  // budget, or an exhausted plugin budget would still wake the goal. The
  // journal is untyped: only a real cycle object participates, and a
  // missing/garbage cycle never blocks.
  if (st.cycle && typeof st.cycle === "object" && cycleExhausted(st.cycle as AutoAdvanceCycle)) return false;
  const root = (st.nodes ?? []).find((n) => n.id === "t0");
  if (root && (root.status === "completed" || root.status === "dropped")) return false;
  return true;
}

/** The `deps.querySummaryAttempt` callback the session host passes to the
 *  Smart TODO built-in factory (`ops/session-host/main.ts`), so plugin
 *  rebuilds query the host's full-journal view instead of deriving the
 *  status from the branch snapshot alone. A throwing `getEntries`
 *  propagates and the plugin falls back to its journal-derived status. */
export function createSmartTodoAttemptQuery(sessionManager: { getEntries(): readonly unknown[] }, isLiveRun?: () => boolean | undefined): (attemptId: string, runId?: string) => SmartTodoAttemptStatusDetail {
  return (attemptId, runId) => smartTodoAttemptStatusDetail(sessionManager.getEntries(), attemptId, runId, isLiveRun ? isLiveRun() : undefined);
}

/** Host-side proposal delivery query (D3): a proposal counts as
 *  delivered only when the host journal holds the accepted
 *  `smart-todo:goal-proposal` custom message for this exact
 *  proposalId. Returns undefined when no such entry exists — the
 *  plugin must stay indeterminate rather than re-send blindly. */
export function createSmartTodoProposalDeliveryQuery(sessionManager: { getEntries(): readonly unknown[] }): (proposalId: string) => { deliveredSeq: number; deliveredAt?: string } | undefined {
  return (proposalId) => {
    const entries = sessionManager.getEntries();
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { type?: unknown; customType?: unknown; data?: unknown; details?: unknown; timestamp?: unknown };
      if (record.type !== "custom_message" || record.customType !== "smart-todo:goal-proposal") continue;
      // SDK custom_message entries carry metadata in `details`, not
      // `data` (session-entries.ts); `data` is only a legacy fallback.
      const meta = record.details && typeof record.details === "object" ? record.details as { proposalId?: unknown; deliveredSeq?: unknown; deliveredAt?: unknown } : record.data && typeof record.data === "object" ? record.data as { proposalId?: unknown; deliveredSeq?: unknown; deliveredAt?: unknown } : undefined;
      if (meta?.proposalId === proposalId) {
        // Only the send-time reserved seq (in details) preserves
        // delivery ordering against later owner events; an entry
        // minted without one has no authoritative delivery position
        // and is not a delivery (BLOCKER 16).
        if (typeof meta.deliveredSeq !== "number" || !Number.isFinite(meta.deliveredSeq)) return undefined;
        return {
          deliveredSeq: meta.deliveredSeq,
          ...(typeof meta.deliveredAt === "string" ? { deliveredAt: meta.deliveredAt } : typeof record.timestamp === "string" ? { deliveredAt: record.timestamp } : {}),
        };
      }
    }
    return undefined;
  };
}

export interface WebCompat {
  handleInboundFrame(frame: unknown): void;
  /**
   * Decode-free outbound frame TYPE (#175): the transport reports the type of
   * EVERY SDK write, whatever its size, and this drives the idle-recap
   * lifecycle (agent_end arms; agent_start / compaction cancel). It exists
   * because handleOutboundFrame is size-gated: a real agent_end carries
   * `messages` and never reaches it.
   */
  handleOutboundType(type: string): void;
  handleOutboundFrame(frame: unknown): void;
  emitSessionInfo(): void;
  hasLiveSubagents(): boolean;
  /** An idle recap is due (timer armed or ephemeral turn in flight): the idle
   *  reaper must not reap the host (#175). */
  hasPendingRecap(): boolean;
  /** Atomic durable journal/live boundary (#99/#124); awaits in-flight
   *  message persistence, then snapshots flush + seq synchronously. Rejects
   *  (#176) when the wire never settles within the bounded passes — an
   *  incomplete boundary is never returned. */
  captureHistoryBoundary(): Promise<HostHistoryBoundary>;
  /**
   * Admitted prompts still awaiting prompt_result that carry a client draft
   * identity (#88). Journal-mode attach (#99) skips ring replay, so the host
   * re-emits their host_prompt_identity frames at attach — a reattached web
   * wrapper can still settle the original submitter's draft.
   */
  pendingPromptIdentities(): Array<{ id: string; promptId: string; streamingBehavior?: string }>;
  /**
   * Deliver the buffered idle recap (#175): called on every host_attach via
   * the transport's attach callback and by the `recap_redeliver` command.
   * Emits a HostRecapFrame when a recap has landed and reports whether one
   * was emitted; a new recap replaces the buffer, delivery never clears it.
   */
  deliverBufferedRecap(): boolean;
  /** Resolves when runRpcMode has bound extensions (available_commands_update). */
  readonly extensionsReady: Promise<void>;
  dispose(): void;
}

/**
 * Durable journal anchor + atomic wire splice (#99), captured synchronously:
 *   1. flushSync makes every appended entry durable (append-only fast path;
 *      pending rewrites are materialized synchronously by the SDK);
 *   2. stat + cheap SDK accessors snapshot the durable position — no entry
 *      body parsing, no full-entry copying;
 *   3. the CURRENT ring seq completes the boundary: journal ≤ anchor was all
 *      emitted at seq ≤ boundary.seq; live frames after it are post-boundary.
 * A transient (unpersisted) session yields the empty anchor; nothing durable
 * exists, so the whole conversation is live-stream territory.
 * Synchronous CORE only: callers that must cover already-emitted message_end
 * frames use captureDurableJournalBoundary, which settles the SDK's queued
 * persistence first (#124 — flushSync cannot flush an entry the persistence
 * microtask has not appended yet).
 */
export function captureJournalBoundary(sessionManager: SessionManager, currentSeq: () => number): HostHistoryBoundary {
  const anchor: HostJournalAnchor = {
    lastEntryId: null,
    leafId: null,
    entryCount: 0,
    sizeBytes: 0,
    mtimeMs: 0,
  };
  const sessionFile = sessionManager.getSessionFile();
  if (sessionFile && sessionManager.isSessionOnDisk()) {
    sessionManager.flushSync();
    const stat = statSync(sessionFile);
    anchor.sizeBytes = stat.size;
    anchor.mtimeMs = stat.mtimeMs;
    // lastEntryId = PHYSICAL durable tail (bounds reads); leafId = the active
    // branch leaf, which after navigate_tree/fork points mid-file.
    const entries = sessionManager.getEntries();
    anchor.entryCount = entries.length;
    anchor.lastEntryId = entries[entries.length - 1]?.id ?? null;
    anchor.leafId = sessionManager.getLeafId();
  }
  return { seq: currentSeq(), journal: anchor };
}

/** Bounded settle passes: a quiet wire converges in one; continuous streaming
 *  keeps queueing new persistence, so the loop stops at the cap (see below). */
const MAX_PERSISTENCE_SETTLE_PASSES = 20;

/**
 * Durable variant of captureJournalBoundary (#124). The SDK queues
 * message_end persistence BEFORE emitting the frame, so every message_end
 * already on the wire (seq ≤ s0) is registered in the SDK's pending set at
 * call time and is awaited by settleInFlightMessagePersistence. Frames
 * emitted DURING the await queue new persistence and advance the wire seq;
 * re-settle until the wire is quiet, then snapshot synchronously (no await
 * between flush/stat/entries/seq) so the anchor covers every emitted
 * message_end.
 * Bound hit (continuous streaming): FAIL (#176). A boundary captured while
 * the wire is still advancing may cover message_end frames whose journal
 * entries are not durable yet — the completeness invariant refuses it. The
 * caller surfaces a recoverable error (SSE reconnect / route 500); the next
 * capture runs against a settled wire.
 */
export async function captureDurableJournalBoundary(
  session: Pick<AgentSession, "settleInFlightMessagePersistence">,
  sessionManager: SessionManager,
  currentSeq: () => number,
): Promise<HostHistoryBoundary> {
  let quiet = false;
  for (let pass = 0; pass < MAX_PERSISTENCE_SETTLE_PASSES; pass++) {
    const seqBefore = currentSeq();
    try {
      await session.settleInFlightMessagePersistence();
    } catch {
      // allSettled internally, so this should not reject; the quiet check
      // below still decides — a rejecting settle on a quiet wire captures.
    }
    if (currentSeq() === seqBefore) {
      quiet = true;
      break;
    }
  }
  if (!quiet) {
    throw new Error(
      `durable journal boundary did not settle within ${MAX_PERSISTENCE_SETTLE_PASSES} passes (wire still advancing); refusing an incomplete boundary — reconnect and retry`,
    );
  }
  return captureJournalBoundary(sessionManager, currentSeq);
}

export function createWebCompat(options: WebCompatOptions): WebCompat {
  const { session, sessionManager, settings, cwd, transport, onShutdown } = options;

  // Named boundary adapters (see type justifications above): only the lib
  // helper call groups below consume these views; everything else uses the
  // real AgentSession.
  const webSession = session as unknown as TitleGenerationSession;
  const webPlanSession = session as unknown as WebPlanSession;

  // BLOCKER 11 (native create/resume gate): the SDK's RpcGoalController gates
  // continuation solely on the native goal's own enabled/active state, so a
  // `goal create`/`goal resume` RPC forwarded while idle would schedule an
  // execution turn straight from `#enter` — with no agent_end for the host's
  // agent_end arbiter below to observe. Inject that same arbiter
  // (smartTodoAllowsNativeContinuation) as the controller's continuation gate:
  // the SDK consults it before EVERY continuation enqueue (create/resume,
  // agent_end, session-change re-schedule), and it already enforces the unified
  // auto-advance/wake budget (cycleExhausted) plus the onboarding-draft,
  // control-mode, summaryFailed and terminal-root gates. Reading the full
  // journal on each call keeps it in step with the latest committed state.
  // The native GOAL's durable state is never mutated by the gate; it only
  // withholds the enqueue, so a later owner action resumes continuation
  // normally.
  //
  // #220-3: a native goal continuation is charged into the unified wake
  // budget when it is actually DELIVERED to an agent turn — not at the gate,
  // and not when promptCustomMessage resolves. The SDK's RpcGoalController
  // consults session.goalContinuationGate when it SCHEDULES a continuation
  // AND when it ADMITS it (rpc-goal.ts #scheduleContinuation), and probes it
  // on session changes; charging there spends wakes without dispatch — with
  // one wake left the schedule probe would consume it and the admission would
  // then REJECT the continuation that should have run. The gate therefore
  // stays READ-ONLY. Charging at promptCustomMessage RESOLUTION is too late
  // as well: that promise resolves only after the ENTIRE agent run —
  // post-prompt recovery and the session_stop hooks included (agent-session.ts
  // #promptWithMessage awaits the full run before returning true) — so the
  // plugin's own stop-continue scheduler can spend the same last wake inside
  // session_stop before the host's charge lands, exceeding maxAutoWakes; and
  // an owner input opening a fresh cycle in that window would receive the
  // previous turn's charge. The earliest host-observable pickup point is the
  // agent loop's message_start for the custom message: the run has started
  // and the message has reached the turn, yet the run has not ended — so the
  // charge lands well before stop arbitration. A dispatch that is blocked,
  // dropped or refused never starts a run and never emits message_start, so
  // it stays charge-free. Each delivery is charged exactly once through the
  // plugin's state owner (chargeSmartTodoWake -> recordCycleWake -> save), so
  // the plugin's in-memory state, persistedRevision and the durable store
  // move together: a host journal append would be clobbered by the plugin's
  // next revision-bearing save reusing the revision number. What gets charged
  // is owned by the plugin's epoch-scoped state, so a reset with no new Smart
  // TODO state charges nothing and never republishes a pre-reset snapshot.
  const chargeNativeContinuationWake = (): void => {
    try {
      chargeSmartTodoWake(sessionManager.getSessionId(), "native_goal_continuation");
    } catch { /* budget bookkeeping must never block the continuation itself */ }
  };
  session.goalContinuationGate = () => smartTodoAllowsNativeContinuation(sessionManager.getEntries());
  // Delivery observation: subscribe to the session's agent event stream and
  // charge when the goal-continuation custom message actually reaches an
  // agent turn (message_start). The agent emits it synchronously to
  // subscribers as the run loop takes the message in — after actual pickup (a
  // blocked, dropped or refused dispatch never starts a run, so it stays
  // charge-free) and before the run ends (so the charge lands before the
  // session_stop arbitration that would otherwise spend the same wake). This
  // is a read-only side subscriber: the session's own event pipeline and the
  // controller's promptCustomMessage promise are untouched. A session whose
  // agent exposes no subscribe (minimal test stubs) is simply not observed.
  // session.agent is typed as the SDK's Agent; the listener reads only a few
  // event fields, so cast to the minimal subscribe shape (test stubs may omit
  // subscribe) and narrow the event at runtime with `in` guards.
  const agentStream = session.agent as unknown as { subscribe?: (listener: (event: unknown) => void) => () => void } | undefined;
  let unsubscribeDelivery: (() => void) | undefined;
  if (agentStream && typeof agentStream.subscribe === "function") {
    unsubscribeDelivery = agentStream.subscribe((event) => {
      try {
        if (event && typeof event === "object" && "type" in event && event.type === "message_start" && "message" in event) {
          const message = event.message;
          if (message && typeof message === "object" && "role" in message && "customType" in message && message.role === "custom" && message.customType === "goal-continuation") {
            chargeNativeContinuationWake();
          }
        }
      } catch { /* budget bookkeeping must never break the run */ }
    });
  }

  // Shadow registry: runRpcMode's own registry is a local const, unreachable
  // from here. This one subscribes to the same bus for snapshots/transcript
  // resolution only; subscription level stays "off" and output is a no-op, so
  // it never emits wire frames (the SDK registry owns those).
  const subagents = new RpcSubagentRegistry(options.subagentEventBus ?? options.eventBus, () => {});
  const subagentHistory = new Map<string, SubagentSnapshot>();
  const promptMeta = new Map<string, PromptMeta>();
  // #212 steer / follow_up admissions, keyed by wire request id.
  const queuedAdmissions = new Map<string, QueuedAdmission>();
  // Queue identity is unique across host restarts (BLOCKER 12): the plugin
  // persists owner-input records (journal state.inputs) across restarts, so
  // a restarted host reusing `host-queue-1` would collide with the previous
  // instance's withdrawn/applied id — the new admission would be skipped at
  // registration and applied as the old record. A per-instance random prefix
  // keeps every id distinct for good; the serial stays deterministic within
  // one instance.
  const queueIdPrefix = `host-queue-${randomBytes(5).toString("hex")}`;
  let queueSerial = 0;
  // Queue edits forwarded to the SDK, keyed by wire request id. The
  // host publishes NO response/status for these until the SDK's own
  // response arrives in handleOutboundFrame: the SDK response is the
  // single, actual removal/promotion result (BLOCKER 17).
  interface PendingQueueEdit {
    kind: "remove_queued_message" | "promote_queued_message";
    queueId?: string;
    admissionKey?: string;
    message: string;
    queue: "steering" | "followUp";
  }
  const pendingQueueEdits = new Map<string, PendingQueueEdit>();
  // §10 long `wait` tool calls, keyed by toolCallId, for elapsed/status
  // visibility and get_state recovery. A steer aborts a waiting tool in
  // the SDK; the resulting tool_execution_end is what flips the client
  // from waiting to interrupted. Each entry carries the run generation
  // (incremented per agent_start) so a late end from an old run cannot
  // clear a new run's wait.
  const waitToolStarts = new Map<string, { startedAt: number; runId: number }[]>();
  // Starts whose run settled without a tool_execution_end: retained as
  // orphans (not dropped) so a late stale end arriving after a new
  // same-ID start consumes its own orphan generation, never the new
  // start. The end frame carries no generation, so an unprovable
  // ending must not guess.
  const waitOrphans = new Map<string, { startedAt: number; runId: number }[]>();
  // Smart TODO v2: an accepted answer/start starts work that finishes
  // asynchronously (the thread judge may run its own turn). The sync
  // broadcast at command time is joined by a second, async one emitted
  // when the next run settles, so panels refetch the judge's outcome
  // even though no command is in flight then (design §6.3/§11).
  const pendingAsyncStateChanges = new Map<string, { decisionId?: string; phase: "thread_judge_complete" | "start_complete" }>();
  // Smart TODO native-goal completions already closed via completeGoalFromTool,
  // keyed by completionId. The plugin records each acked payload exactly once;
  // this set keeps a host retry / journal re-scan from closing it twice, and a
  // durable `smart-todo-native-goal-completed` journal entry (checked by
  // `isCompletedNativeGoal`) keeps it true across a host restart, when this
  // in-memory set is empty.
  const completedNativeGoalCompletions = new Set<string>();
  const NATIVE_GOAL_COMPLETED_ENTRY = "smart-todo-native-goal-completed";
  // Summary receipts: accepted attempts awaiting their terminal final
  // message (attemptId -> host-issued run identity).
  const acceptedSummaryReceipts = new Map<string, { hostRunId: string; dispatchId?: string; generation: number }>();
  const writtenSummaryReceipts = new Set<string>();
  function writeSummaryReceipt(data: { kind: "accepted" | "completed" | "failed"; attemptId: string; hostRunId: string; dispatchId?: string; finalMessageId?: string }): void {
    const key = `${data.kind}:${data.attemptId}:${data.dispatchId ?? ""}`;
    if (writtenSummaryReceipts.has(key)) return;
    const manager = sessionManager as unknown as { appendCustomEntry?: (customType: string, data: unknown) => unknown; flushSync?: () => unknown };
    if (typeof manager.appendCustomEntry !== "function") return;
    try {
      manager.appendCustomEntry(SMART_TODO_SUMMARY_RECEIPT_ENTRY, data);
      writtenSummaryReceipts.add(key);
      if (typeof manager.flushSync === "function") manager.flushSync();
    } catch { /* receipt is re-derived from the journalled dispatch on query */ }
  }

  interface PendingTerminalObservation {
    beforeCount: number;
    stopReason?: string;
    messageText: string;
    hasToolCall: boolean;
    candidates: Array<{ attemptId: string; hostRunId: string; dispatchId?: string; generation: number }>;
  }
  const pendingTerminals: PendingTerminalObservation[] = [];
  const pendingTerminalAttempts = new Set<string>();
  let processingPendingTerminals = false;
  function queueTerminalObservation(obs: PendingTerminalObservation): void {
    pendingTerminals.push(obs);
    for (const c of obs.candidates) pendingTerminalAttempts.add(c.attemptId);
    void processPendingTerminals();
  }
  async function processPendingTerminals(): Promise<void> {
    if (processingPendingTerminals || disposed) return;
    processingPendingTerminals = true;
    try {
      // Defer at least one microtask: the frame is observed before
      // persistence lands, and the caller may still be appending the
      // durable entry for this dispatch.
      await Promise.resolve();
      while (pendingTerminals.length > 0) {
        const obs = pendingTerminals.shift()!;
        // The SDK queues message persistence BEFORE emitting message_end,
        // so the durable entry may not exist yet at frame time. Settle
        // the queued persistence, then bind by POSITION: the first
        // assistant entry appended after the pre-frame tail is the
        // entry produced by this dispatch — never text matching (an
        // older identical reply would be misbound) and never the
        // ephemeral RPC msg-N.
        try {
          const settler = session as unknown as { settleInFlightMessagePersistence?: () => Promise<unknown> };
          if (typeof settler.settleInFlightMessagePersistence === "function") await settler.settleInFlightMessagePersistence();
        } catch { /* scan what is durable; no entry means no completed receipt */ }
        let entryId: string | undefined;
        let stopReason = obs.stopReason;
        let messageText = obs.messageText;
        let hasToolCall = obs.hasToolCall;
        try {
          const entries = sessionManager.getEntries() as Array<{ type?: unknown; id?: unknown; message?: unknown }>;
          for (let i = obs.beforeCount; i < entries.length; i++) {
            const entry = entries[i];
            if (entry?.type !== "message" || !entry.message || typeof entry.message !== "object" || !("role" in entry.message) || entry.message.role !== "assistant") continue;
            if (typeof entry.id === "string") entryId = entry.id;
            if ("stopReason" in entry.message && typeof entry.message.stopReason === "string") stopReason = entry.message.stopReason;
            if ("content" in entry.message) {
              const content = entry.message.content;
              if (typeof content === "string") messageText = content.trim();
              else if (Array.isArray(content)) {
                messageText = content.filter((b): b is { type: string; text?: unknown } => typeof b === "object" && b !== null && "type" in b && b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("").trim();
                hasToolCall = content.some((b) => typeof b === "object" && b !== null && "type" in b && b.type === "toolCall");
              }
            }
            break;
          }
        } catch { /* journal unavailable: fail-safe below */ }
        const qualifying = stopReason === "stop" && messageText.length > 0 && !hasToolCall;
        const terminalFailure = stopReason === "abort" || stopReason === "aborted" || stopReason === "error" || stopReason === "cancelled" || stopReason === "length" || (stopReason === "stop" && !hasToolCall && messageText.length === 0);
        for (const candidate of obs.candidates) {
          const live = acceptedSummaryReceipts.get(candidate.attemptId);
          if (!live || live.generation !== candidate.generation) continue;
          if (!qualifying && !terminalFailure) continue;
          acceptedSummaryReceipts.delete(candidate.attemptId);
          if (!qualifying) {
            writeSummaryReceipt({ kind: "failed", attemptId: candidate.attemptId, hostRunId: candidate.hostRunId, ...(candidate.dispatchId ? { dispatchId: candidate.dispatchId } : {}) });
            continue;
          }
          if (!entryId) {
            // No durable entry produced by this dispatch: do not
            // fabricate a completed receipt from the ephemeral frame
            // id. Restore the receipt so a run-boundary termination
            // fails it instead of stranding or falsely completing it.
            acceptedSummaryReceipts.set(candidate.attemptId, candidate);
            continue;
          }
          writeSummaryReceipt({ kind: "completed", attemptId: candidate.attemptId, hostRunId: candidate.hostRunId, ...(candidate.dispatchId ? { dispatchId: candidate.dispatchId } : {}), finalMessageId: entryId });
        }
        for (const c of obs.candidates) {
          if (!pendingTerminals.some((o) => o.candidates.some((x) => x.attemptId === c.attemptId))) pendingTerminalAttempts.delete(c.attemptId);
        }
      }
    } finally {
      processingPendingTerminals = false;
    }
  }

  /** Durable marker scan: a completionId already closed in a previous host
   *  process, recorded in the session journal after completeGoalFromTool(). */
  function hasDurableNativeGoalCompletion(goalId: string, completionId: string): boolean {
    try {
      const entries = sessionManager.getEntries() as Array<{ type?: unknown; customType?: unknown; data?: unknown }>;
      for (const entry of entries) {
        if (entry?.type === "custom" && entry.customType === NATIVE_GOAL_COMPLETED_ENTRY && entry.data && typeof entry.data === "object" && (entry.data as { completionId?: unknown }).completionId === completionId && (entry.data as { goalId?: unknown }).goalId === goalId) return true;
      }
    } catch { /* fall through to the in-memory set only */ }
    return false;
  }

  /** Terminate every accepted receipt left open at a run boundary: a
   *  cancellation, abort, empty or error ending never produces a
   *  qualifying final, so the receipt must be failed against its own
   *  dispatch generation instead of staying "running" forever. */
  function terminateOpenSummaryReceipts(): void {
    for (const [attemptId, receipt] of [...acceptedSummaryReceipts]) {
      // A terminal observation still settling persistence owns this
      // receipt; failing it here would race the durable binding.
      if (pendingTerminalAttempts.has(attemptId)) continue;
      acceptedSummaryReceipts.delete(attemptId);
      writeSummaryReceipt({ kind: "failed", attemptId, hostRunId: receipt.hostRunId, ...(receipt.dispatchId ? { dispatchId: receipt.dispatchId } : {}) });
    }
  }
  /** Drain the latest unconsumed `smart-todo-completion` journal payload
   *  (or an explicit payload) exactly once, only while its goal is the
   *  active native goal. Returns null when there is nothing to drain or
   *  the payload is already deduped; throws when the goal is not active
   *  (callers that auto-drain swallow that, the explicit command does not). */
  /** Current branch only (leaf -> root): acknowledgment history on
   *  other branches never authorizes this branch's completion. */
  function branchEntries(): Array<{ type?: unknown; customType?: unknown; data?: unknown; parentId?: unknown }> {
    const manager = sessionManager as unknown as { getLeafId?: () => string | null; getEntry?: (id: string) => { parentId?: unknown } | undefined };
    if (typeof manager.getLeafId === "function" && typeof manager.getEntry === "function") {
      const chain: Array<{ type?: unknown; customType?: unknown; data?: unknown; parentId?: unknown }> = [];
      const seen = new Set<string>();
    let id = manager.getLeafId();
    while (typeof id === "string" && !seen.has(id)) {
      seen.add(id);
      const entry = manager.getEntry(id) as { type?: unknown; customType?: unknown; data?: unknown; parentId?: unknown } | undefined;
      if (!entry) break;
      // Reset boundary: eligibility scans only cover the current
      // post-reset segment; pre-reset payload/state/draft history must
      // never authorize a completion in the new epoch.
      if (entry.type === "reset_boundary") break;
      chain.unshift(entry);
      id = typeof entry.parentId === "string" ? entry.parentId : null;
    }
    if (chain.length > 0) return chain;
  }
  const all = sessionManager.getEntries() as Array<{ type?: unknown; customType?: unknown; data?: unknown; parentId?: unknown }>;
  let start = 0;
  for (let i = all.length - 1; i >= 0; i--) { if (all[i]?.type === "reset_boundary") { start = i + 1; break; } }
  return all.slice(start);
  }

  function committedCompletionPayload(entries: Array<{ type?: unknown; customType?: unknown; data?: unknown }>, goalId: string, completionId: string): NativeGoalCompletionPayload | undefined {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry?.type !== "custom" || entry.customType !== "smart-todo-completion" || !entry.data || typeof entry.data !== "object") continue;
      const payload = (entry.data as { payload?: unknown }).payload;
      if (isNativeGoalCompletionPayload(payload) && payload.goalId === goalId && payload.completionId === completionId) return payload;
    }
    return undefined;
  }

  /** Resolve the current scoped acknowledgment first: explicit payloads
   *  must match a committed entry on the current branch; auto drains
   *  take the newest unconsumed committed entry. */
  function resolveNativeGoalCompletion(explicit?: NativeGoalCompletionPayload): NativeGoalCompletionPayload | undefined {
    const entries = branchEntries();
    if (explicit) return committedCompletionPayload(entries, explicit.goalId, explicit.completionId);
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry?.type !== "custom" || entry.customType !== "smart-todo-completion" || !entry.data || typeof entry.data !== "object") continue;
      const payload = (entry.data as { payload?: unknown }).payload;
      if (isNativeGoalCompletionPayload(payload)) return payload; // dedup is re-checked inside the serialized drain
    }
    return undefined;
  }

  // Explicit and automatic drains share ONE function and serialize on
  // the resolved payload's actual identity (goalId:completionId), so a
  // second drain cannot pass dedup before the first records success.
  const drainChains = new Map<string, Promise<unknown>>();
  function drainSmartTodoCompletionSerialized(explicit?: NativeGoalCompletionPayload): Promise<{ completed: boolean; goalId: string; completionId: string; deduped?: boolean } | null> {
    const payload = resolveNativeGoalCompletion(explicit);
    if (!payload) {
      if (explicit) return Promise.reject(new Error("smart_todo_complete_goal: no committed Smart TODO acknowledgment for this completion"));
      return Promise.resolve(null);
    }
    const key = `${payload.goalId}:${payload.completionId}`;
    const previous = drainChains.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => drainSmartTodoCompletion(payload));
    const stored = run.catch(() => {});
    drainChains.set(key, stored);
    void stored.then(() => { if (drainChains.get(key) === stored) drainChains.delete(key); });
    return run;
  }
  async function drainSmartTodoCompletion(payload: NativeGoalCompletionPayload): Promise<{ completed: boolean; goalId: string; completionId: string; deduped?: boolean } | null> {
    const dedupKey = `${payload.goalId}:${payload.completionId}`;
    if (completedNativeGoalCompletions.has(dedupKey) || hasDurableNativeGoalCompletion(payload.goalId, payload.completionId)) {
      return { completed: true, deduped: true, goalId: payload.goalId, completionId: payload.completionId };
    }
    // Revalidate the CURRENT authoritative state inside the serialized
    // drain: a historical smart-todo-completion entry must not authorize
    // completion once the newest state no longer acknowledges this exact
    // branch/goal/completionVersion/attempt. When no state entry exists
    // the committed entry alone stands (legacy sessions).
    {
      let newestState: Record<string, unknown> | undefined;
      for (const entry of branchEntries()) {
        if (entry.type === "custom" && entry.customType === "smart-todo-state" && entry.data && typeof entry.data === "object") newestState = entry.data as Record<string, unknown>;
      }
      if (newestState) {
        const completion = newestState.completion;
        const stateGoalId = typeof newestState.goalId === "string" ? newestState.goalId : undefined;
        const completionMatches = completion !== null && typeof completion === "object" && "summaryState" in completion && "acknowledged" in completion && "completionId" in completion
          && completion.summaryState === "acked" && completion.acknowledged === true && completion.completionId === payload.completionId
          && (!("completionVersion" in completion) || typeof completion.completionVersion !== "number" || payload.completionVersion === undefined || completion.completionVersion === payload.completionVersion)
          && (!("attemptId" in completion) || typeof completion.attemptId !== "string" || payload.attemptId === undefined || completion.attemptId === payload.attemptId)
          && (stateGoalId === undefined || stateGoalId === payload.goalId);
        if (!completionMatches) {
          throw new Error("smart_todo_complete_goal: newest Smart TODO state no longer acknowledges this completion");
        }
      }
    }
    // Active onboarding draft refuses the host completion path too
    // (first onboarding has no committed state to revalidate above).
    {
      let draftActive = false;
      for (const entry of branchEntries()) {
        if (entry.type === "custom" && entry.customType === "smart-todo-onboarding" && entry.data && typeof entry.data === "object") {
          const draft = "draft" in entry.data ? entry.data.draft : undefined;
          if (draft && typeof draft === "object" && "status" in draft && typeof draft.status === "string" && SMART_TODO_ACTIVE_DRAFT_STATUSES[draft.status]) draftActive = true;
        }
        if (entry.type === "custom" && entry.customType === "smart-todo-state" && entry.data && typeof entry.data === "object" && "onboarding" in entry.data) {
          const onboarding = entry.data.onboarding;
          draftActive = onboarding !== null && typeof onboarding === "object" && "status" in onboarding && typeof onboarding.status === "string" && SMART_TODO_ACTIVE_DRAFT_STATUSES[onboarding.status];
        }
      }
      if (draftActive) throw new Error("smart_todo_complete_goal: an onboarding draft is active");
    }
    const active = session.getGoalModeState();
    if (!active || !active.enabled || active.goal.id !== payload.goalId || active.goal.status !== "active") {
      throw new Error("smart_todo_complete_goal: payload goal is not an enabled active native goal");
    }
    const goal = await session.goalRuntime.completeGoalFromTool();
    await recordDurableNativeGoalCompletion(payload);
    transport.emitHostFrame({ type: "smart-todo:state-changed", sessionId: session.sessionId });
    return { completed: true, goalId: typeof goal.id === "string" ? goal.id : payload.goalId, completionId: payload.completionId };
  }

  /** Record a successful close durably (journal entry + flush) so a host
   *  restart cannot re-fire completeGoalFromTool() for this completionId.
   *  The in-memory set is updated first so a same-process retry dedupes even
   *  if the durable write fails; a failed durable write is surfaced, not
   *  swallowed, because it is exactly the restart-safety guarantee. */
  async function recordDurableNativeGoalCompletion(payload: NativeGoalCompletionPayload): Promise<void> {
    // Durable first, in-memory second: a failed append/flush throws so
    // no drain reports success the restart cannot reproduce, and the
    // serialization chain blocks any second drain meanwhile.
    const manager = sessionManager as unknown as { appendCustomEntry?: (customType: string, data: unknown) => unknown; flush?: () => Promise<unknown>; flushSync?: () => unknown };
    if (typeof manager.appendCustomEntry !== "function") throw new Error("smart_todo_complete_goal: durable completion record unavailable");
    manager.appendCustomEntry(NATIVE_GOAL_COMPLETED_ENTRY, { completionId: payload.completionId, goalId: payload.goalId });
    if (typeof manager.flush === "function") await manager.flush();
    else if (typeof manager.flushSync === "function") manager.flushSync();
    completedNativeGoalCompletions.add(`${payload.goalId}:${payload.completionId}`);
  }

  /** Queue one async state-changed per subject; the next settled run
   *  flushes them (a subject already queued is not duplicated). */
  function queueAsyncStateChange(key: string, phase: "thread_judge_complete" | "start_complete", decisionId?: string): void {
    if (disposed) return;
    pendingAsyncStateChanges.set(key, { ...(decisionId !== undefined ? { decisionId } : {}), phase });
  }

  /** Emit the queued async broadcasts: called when a run settles
   *  (message_end / agent_end / session_settled). */
  function flushAsyncStateChanges(): void {
    if (pendingAsyncStateChanges.size === 0) return;
    const pending = [...pendingAsyncStateChanges.values()];
    pendingAsyncStateChanges.clear();
    for (const entry of pending) {
      transport.emitHostFrame({
        type: "smart-todo:state-changed",
        sessionId: session.sessionId,
        async: true,
        phase: entry.phase,
        ...(entry.decisionId !== undefined ? { decisionId: entry.decisionId } : {}),
      });
    }
  }
  let waitRunSeq = 0;
  let autoTitleInFlight = false;
  let forceEmptySystemPrompt = false;
  let disposed = false;
  let lastSessionName = sessionManager.getSessionName();
  let promptBlocksCaptured = false;
  /**
   * #185: persist rendered system blocks next to the journal so the prompts
   * inspector can serve them after this host exits. First capture happens at
   * the first agent_start, when the per-turn before_agent_start override
   * (managed append etc.) is live in session.systemPrompt; get_prompt_inspection
   * refreshes it. Failures never break the session.
   */
  function capturePromptBlocks(force = false): void {
    if (promptBlocksCaptured && !force) return;
    try {
      const sessionFile = sessionManager.getSessionFile() ?? session.sessionFile;
      if (!sessionFile) return;
      const blocks = [...session.systemPrompt];
      if (blocks.length === 0) return;
      writePromptBlocksSidecar(sessionFile, blocks);
      promptBlocksCaptured = true;
    } catch { /* inspector nicety only; never fail the turn */ }
  }

  // #175 idle recap: timer + ephemeral side turn, armed on terminal
  // agent_end, cancelled by any activity (prompt, agent_start, compaction,
  // shutdown, dispose).
  const recap = createIdleRecap({
    session,
    sessionManager,
    settings,
    transport,
    isDisposed: () => disposed,
    ...(options.locale ? { locale: options.locale } : {}),
  });

  /** Latest in-flight assistant partial (#99), fed by the outbound tap. */
  let activePartial: { message: unknown; messageId?: string } | undefined;

  /**
   * #186 feature B: server-owned prompt admission + model-wait segment
   * starts (Unix ms). Stamped here at admission responses and outbound
   * phase transitions; pushed to attached clients as host_wait_timing
   * frames (transport emits them before the SDK frame that caused the
   * change) and carried in get_state for reload/new-tab snapshots.
   */
  let waitTiming: WaitTimingState = { ...INITIAL_WAIT_TIMING };
  function applyWaitTimingEvent(event: WaitTimingEvent): void {
    const next = nextWaitTiming(waitTiming, event, Date.now());
    const changed = waitTimingChanged(waitTiming, next);
    waitTiming = next;
    if (!changed) return;
    const frame: HostWaitTimingFrame = {
      type: "host_wait_timing",
      admittedAt: next.admittedAt,
      waitStartedAt: next.waitStartedAt,
    };
    transport.emitHostFrame(frame);
  }

  const { promise: extensionsReady, resolve: markExtensionsBound } = Promise.withResolvers<void>();
  let extensionsBound = false;

  function respondSuccess(id: unknown, command: string, data?: object | null): void {
    transport.emitHostFrame({
      id,
      type: "response",
      command,
      success: true,
      ...(data !== undefined ? { data } : {}),
    });
  }

  function respondError(id: unknown, command: string, message: string): void {
    transport.emitHostFrame({ id, type: "response", command, success: false, error: message });
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /** Background a long host-side command; the response lands when it settles. */
  function runHostCommand(id: unknown, command: string, operation: () => Promise<object | null | undefined>): void {
    void (async () => {
      try {
        const data = await operation();
        respondSuccess(id, command, data);
      } catch (error) {
        respondError(id, command, errorMessage(error));
      }
    })();
  }

  // -------------------------------------------------------------------------
  // Subagent history (bounded port of rememberSubagentSnapshot /
  // rememberSubagentFrame / getSubagentSnapshots).
  // -------------------------------------------------------------------------

  function rememberSubagentSnapshot(snapshot: SubagentSnapshot): void {
    subagentHistory.set(snapshot.id, snapshot);
    if (subagentHistory.size <= MAX_SUBAGENT_HISTORY) return;
    const removable = [...subagentHistory.values()]
      .filter((entry) => entry.status !== "pending" && entry.status !== "running")
      .sort((left, right) => left.lastUpdate - right.lastUpdate);
    while (subagentHistory.size > MAX_SUBAGENT_HISTORY && removable.length > 0) {
      const oldest = removable.shift();
      if (oldest) subagentHistory.delete(oldest.id);
    }
  }

  function rememberSubagentFrame(frame: { type: string; payload?: unknown }): void {
    if (frame.type === "subagent_progress") {
      const payload = frame.payload as SubagentProgressPayload | undefined;
      const id = payload?.progress?.id;
      if (!id) return;
      const live = subagents.getSubagents().find((entry) => entry.id === id);
      if (live) {
        const snapshot = live as unknown as SubagentSnapshot;
        rememberSubagentSnapshot(snapshot);
      }
      return;
    }
    if (frame.type !== "subagent_lifecycle") return;
    const payload = frame.payload as SubagentLifecyclePayload | undefined;
    if (!payload?.id || !payload.status) return;
    const live = subagents.getSubagents().find((entry) => entry.id === payload.id);
    if (payload.status === "started") {
      if (live) {
        const snapshot = live as unknown as SubagentSnapshot;
        rememberSubagentSnapshot(snapshot);
      }
      return;
    }
    const liveSnapshot = live as unknown as SubagentSnapshot | undefined;
    const previous = liveSnapshot ?? subagentHistory.get(payload.id);
    const terminalStatus: SubagentSnapshot["status"] = payload.status === "failed"
      ? "failed"
      : payload.status === "aborted"
        ? "aborted"
        : "completed";
    rememberSubagentSnapshot({
      id: payload.id,
      index: payload.index ?? previous?.index ?? 0,
      agent: payload.agent ?? previous?.agent ?? payload.id,
      agentSource: payload.agentSource ?? previous?.agentSource ?? "bundled",
      description: payload.description ?? previous?.description,
      status: terminalStatus,
      task: previous?.task,
      assignment: previous?.assignment,
      sessionFile: payload.sessionFile ?? previous?.sessionFile,
      lastUpdate: Date.now(),
      parentToolCallId: payload.parentToolCallId ?? previous?.parentToolCallId,
      progress: previous?.progress
        ? { ...previous.progress, status: terminalStatus }
        : undefined,
    });
  }

  function getSubagentSnapshots(): SubagentSnapshot[] {
    for (const live of subagents.getSubagents()) {
      const snapshot = live as unknown as SubagentSnapshot;
      rememberSubagentSnapshot(snapshot);
    }
    const snapshots = new Map(subagentHistory);
    for (const live of subagents.getSubagents()) {
      const snapshot = live as unknown as SubagentSnapshot;
      snapshots.set(snapshot.id, snapshot);
    }
    return [...snapshots.values()].sort((left, right) => {
      const leftActive = left.status === "pending" || left.status === "running";
      const rightActive = right.status === "pending" || right.status === "running";
      if (leftActive !== rightActive) return leftActive ? -1 : 1;
      if (leftActive) return left.index - right.index || left.id.localeCompare(right.id);
      return right.lastUpdate - left.lastUpdate || left.id.localeCompare(right.id);
    });
  }

  // -------------------------------------------------------------------------
  // Plan mode (port of syncPlanModeFromSession / handlePlanProposal).
  // -------------------------------------------------------------------------

  // #228 R4: buildSessionContext() renders the whole model branch — O(journal)
  // synchronous work on the host event loop. syncPlanModeFromSession() runs on
  // every prompt and every 1s state poll (buildWebState), and used to rebuild
  // the full context each time just to read `.messages.length`; the startup
  // check it feeds only ever tests `=== 0`. A user message on the model branch
  // is always rendered, so one found after the last reset boundary proves a
  // non-zero count and skips the build entirely. Only a brand-new chat (no
  // user message yet) — or one cleared since — pays for the exact build, and
  // its emitted window is tiny there.
  function startupSessionMessageCount(): number {
    // #228 review P2: scan the ACTIVE model branch — the same (non-copying)
    // view buildSessionContext() renders — NOT getEntries(). The journal array
    // includes abandoned branches: navigating back to the first user message
    // moves the leaf to its parent, leaving an empty model context while the
    // abandoned user message is still in the journal, and scanning it wrongly
    // reported non-zero and suppressed the startup auto-plan. Entry kinds the
    // context render never emits as messages (compaction, model_change, …)
    // between the leaf and the last boundary can still make this
    // conservatively non-zero; a false "non-zero" merely skips the startup
    // auto-plan — never mis-enters it — so the shortcut stays safe.
    if (typeof sessionManager.getModelBranchView !== "function") {
      return sessionManager.buildSessionContext().messages.length;
    }
    const branch = sessionManager.getModelBranchView();
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index];
      // Scanning backward, the first reset boundary hit is the last one:
      // anything before it is not emitted, so a user message there proves
      // nothing about the current context.
      if (entry.type === "reset_boundary") break;
      if (entry.type === "message" && entry.message.role === "user") return 1;
    }
    return sessionManager.buildSessionContext().messages.length;
  }

  function syncPlanModeFromSession(): void {
    let state = session.getPlanModeState();
    if (!state) {
      // Boundary: lib snapshot spells the non-parallel workflow "sequential",
      // SDK PlanModeState spells it "iterative". The lib only ever writes
      // "sequential" for legacy journal entries and the SDK never reads
      // workflow, so translating keeps both vocabularies lossless.
      const persisted = readPersistedPlanModeState(
        sessionManager.getEntries() as ModeChangeEntryLike[],
      );
      state = persisted && {
        enabled: persisted.enabled,
        planFilePath: persisted.planFilePath,
        ...(persisted.workflow
          ? { workflow: persisted.workflow === "sequential" ? "iterative" as const : "parallel" as const }
          : {}),
        ...(persisted.reentry !== undefined ? { reentry: persisted.reentry } : {}),
      };
      if (state) session.setPlanModeState(state);
    }
    if (state?.enabled) {
      session.setPlanProposalHandler((title) => handlePlanProposal(title));
    }
    if (!session.getPlanModeState()?.enabled && shouldEnterPlanModeOnStartupWeb(
      sessionManager.getEntries() as ModeChangeEntryLike[],
      startupSessionMessageCount(),
      {
        defaultOnStartup: getOmpSetting<boolean>(settings, "plan.defaultOnStartup"),
        enabled: getOmpSetting<boolean>(settings, "plan.enabled"),
      },
    )) {
      applyWebPlanModeTransition(
        webPlanSession,
        true,
        (title) => handlePlanProposal(title),
        getOmpSetting<boolean>(settings, "plan.enabled"),
      );
      transport.emitHostFrame({
        type: "mode_change",
        mode: "plan",
        planFilePath: WEB_DEFAULT_PLAN_FILE_URL,
      });
    }
  }

  async function handlePlanProposal(title: string): Promise<{
    content: Array<{ type: "text"; text: string }>;
    details?: unknown;
  }> {
    const state = session.getPlanModeState();
    if (!state?.enabled) {
      throw new Error("Plan mode is not active.");
    }

    const review = await session.preparePlanForReview(title);
    const planFilePath = review.details?.planFilePath;
    const resolvedTitle = review.details?.title;
    if (!planFilePath || !resolvedTitle) {
      throw new Error("The proposed plan could not be resolved.");
    }

    const planContent = await readPlanFile(planFilePath, {
      cwd,
      localProtocolOptions: {
        getArtifactsDir: () => sessionManager.getArtifactsDir(),
        getSessionId: () => sessionManager.getSessionId(),
      },
    });
    if (!planContent?.trim()) {
      throw new Error(`Plan file not found at ${planFilePath}`);
    }

    const decoration = options.getDecoration();
    if (!decoration) throw new Error("Plan mode is not active.");
    const responseValue = await decoration.requestPlanReview(resolvedTitle, planFilePath, planContent);
    let choice: { action?: unknown; feedback?: unknown } = {};
    try {
      choice = JSON.parse(responseValue) as { action?: unknown; feedback?: unknown };
    } catch {
      // Treat malformed or stale browser responses as a request to keep planning.
    }

    const details = { planFilePath, title: resolvedTitle, planExists: true };
    if (choice.action === "approve") {
      session.setPlanReferencePath(planFilePath);
      session.setPlanProposalHandler(null);
      session.setPlanModeState(undefined);
      sessionManager.appendModeChange("none");
      transport.emitHostFrame({ type: "mode_change", mode: "none" });
      return {
        content: [{
          type: "text",
          text: afterPlanApprovalText(`Plan approved at ${planFilePath}. Plan mode exited; proceed with the implementation.`, options.promptProfile ?? null),
        }],
        details,
      };
    }

    if (state.planFilePath !== planFilePath) {
      session.setPlanModeState({ ...state, planFilePath });
      sessionManager.appendModeChange("plan", { planFilePath });
    }
    const feedback = typeof choice.feedback === "string" ? choice.feedback.trim() : "";
    return {
      content: [{
        type: "text",
        text: [
          "Plan refinement requested.",
          feedback ? `User feedback:\n${feedback}` : "",
          `Update the plan file, then write ${resolvedTitle} to xd://propose again when ready.`,
        ].filter(Boolean).join("\n\n"),
      }],
      details,
    };
  }

  // -------------------------------------------------------------------------
  // Forced-empty system prompt + bash-only persistence (ports).
  // -------------------------------------------------------------------------

  function applyForcedEmptySystemPrompt(): void {
    const ownsSystem = options.promptProfile?.values.baseTemplate !== undefined || !!options.promptProfile?.values.append;
    if (forceEmptySystemPrompt && !ownsSystem && session.agent.state) {
      session.agent.state.systemPrompt = [];
    }
  }

  function persistBashOnlySession(): void {
    const sessionFile = sessionManager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile)) return;

    const header = sessionManager.getHeader();
    if (!header) return;

    const content = [header, ...sessionManager.getEntries()]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n";
    writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx" });

    // omp normally delays the first flush until an assistant message exists.
    // A leading shell command has no assistant message, so mark this SDK
    // manager as flushed after writing its own generated entries. The SDK
    // exposes no public setter for this internal flag.
    const flushable = sessionManager as unknown as { flushed: boolean };
    flushable.flushed = true;
  }

  // -------------------------------------------------------------------------
  // Auto-title (port of maybeAutoGenerateTitle; cache invalidation stays
  // web-side, so only the rename event + mirror are emitted here).
  // -------------------------------------------------------------------------

  /** Learn the UI locale from a wire frame (#81): when the client sends a
   *  locale, normalize it and install the shared title prompt on the session
   *  so SDK-internal retitling follows it. Old clients send none. */
  function learnedTitleLocale(command: WireCommand): Locale | undefined {
    if (typeof command.locale !== "string" || !command.locale.trim()) return undefined;
    const locale = normalizeTitleLocale(command.locale);
    applyTitleLocale(webSession, locale);
    return locale;
  }

  async function maybeAutoGenerateTitle(message: string, locale?: Locale) {
    const commandNames = new Set(
      (session.extensionRunner?.getRegisteredCommands() ?? []).map((command) => command.name),
    );
    const eligible = shouldAutoGenerateTitle({
      message,
      hasSessionName: Boolean(sessionManager.getSessionName()),
      piNoTitle: process.env.PI_NO_TITLE,
      extensionCommandNames: commandNames,
    });
    if (!eligible) return;
    if (autoTitleInFlight) return;
    autoTitleInFlight = true;

    try {
      let title: string | undefined;
      try {
        title = (await generateSessionTitle(webSession, message, locale))?.title;
      } catch (error) {
        console.error("[pi-web] auto title generation failed:", errorMessage(error));
      }
      title ||= fallbackTitle(message);
      if (!title || disposed) return;
      // Re-check after generation: a concurrent manual "Generate title"
      // click may have already named the session while this was in flight.
      if (sessionManager.getSessionName()) return;
      const applied = await sessionManager.setSessionName(title, "auto");
      if (!applied) return;

      transport.emitHostFrame({ type: "session_renamed", title, sessionId: session.sessionId });
      emitSessionInfo();
    } catch (error) {
      console.error("[pi-web] auto title generation failed:", errorMessage(error));
    } finally {
      autoTitleInFlight = false;
    }
  }

  // -------------------------------------------------------------------------
  // session_info mirror (contract §4; sibling HostSessionInfoFrame shape).
  // -------------------------------------------------------------------------

  function hostIsRunning(): boolean {
    return (
      session.isStreaming
      || session.isCompacting
      || session.isBashRunning
      || subagents.getSubagents().length > 0
      || transport.hasOpenPrompt()
    );
  }

  function emitSessionInfo(): void {
    if (disposed) return;
    const header = sessionManager.getHeader();
    const entries = sessionManager.getEntries() as unknown as Array<
      { type: string; timestamp: string } | SessionMessageEntry
    >;
    const messages = entries.filter((entry): entry is SessionMessageEntry => entry.type === "message");
    const firstUserMessage = messages.find((entry) => entry.message.role === "user");
    let userMessages = 0;
    let assistantMessages = 0;
    let toolResultMessages = 0;
    for (const entry of messages) {
      if (entry.message.role === "user") userMessages++;
      else if (entry.message.role === "assistant") assistantMessages++;
      else if (entry.message.role === "toolResult") toolResultMessages++;
    }
    const sessionFile = sessionManager.getSessionFile() ?? session.sessionFile;
    const persisted = Boolean(sessionFile && existsSync(sessionFile));
    const isRunning = hostIsRunning();

    // An ensure_session call creates an idle, empty runtime while the composer
    // loads commands. Do not leak it into history before a prompt is accepted.
    if (!persisted && (!isRunning || !firstUserMessage)) {
      // Suppressed runtimes get NO discovery sidecar; drop a stale one so a
      // restarted web does not rediscover an idle empty ensure_session host.
      try { unlinkSync(discoverySidecarPath()); } catch { /* never written */ }
      return;
    }

    const created = header?.timestamp
      ?? entries[0]?.timestamp
      ?? new Date().toISOString();
    const headerTimestamp = new Date(created).getTime();
    let lastActivityMs = Number.isNaN(headerTimestamp) ? Date.now() : headerTimestamp;
    for (const message of messages) {
      const activityMs = runtimeMessageActivityMs(message);
      if (activityMs !== undefined) lastActivityMs = Math.max(lastActivityMs, activityMs);
    }

    const name = sessionManager.getSessionName();
    if (name && name !== lastSessionName) {
      lastSessionName = name;
      transport.emitHostFrame({ type: "session_renamed", title: name, sessionId: session.sessionId });
    }
    const frame: HostSessionInfoFrame = {
      type: "session_info",
      sessionId: header?.id ?? session.sessionId,
      sessionFile: sessionFile ?? "",
      cwd: header?.cwd ?? cwd,
      ...(name ? { name } : {}),
      created,
      modified: new Date(lastActivityMs).toISOString(),
      messageCount: messages.length,
      userMessages,
      assistantMessages,
      toolResultMessages,
      firstMessage: firstUserMessage ? runtimeMessageText(firstUserMessage) || "(no messages)" : "(no messages)",
      persisted,
      status: runtimeSessionStatus(messages, isRunning),
      isRunning,
      ...(options.modelDefaultChanged ? { modelDefaultChanged: true } : {}),
    };
    writeDiscoverySidecar(frame);
    transport.emitHostFrame(frame);
  }

  /** Discovery sidecar lives next to the socket, keyed by the requested key. */
  function discoverySidecarPath(): string {
    return join(dirname(transport.socketPath), `${transport.socketKey}.info`);
  }

  /**
   * Atomically publish the emitted session_info frame so a restarted web can
   * rediscover this host without attaching (contract §3/§5). write tmp +
   * rename so a concurrent refreshHostDiscovery never sees a torn file.
   */
  function writeDiscoverySidecar(frame: HostSessionInfoFrame): void {
    const sidecar = { pid: process.pid, socketKey: transport.socketKey, info: frame };
    const target = discoverySidecarPath();
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(sidecar), "utf8");
      renameSync(tmp, target);
    } catch {
      try { unlinkSync(tmp); } catch { /* best effort */ }
    }
  }

  // -------------------------------------------------------------------------
  // Host-intercepted command bodies.
  // -------------------------------------------------------------------------

  function buildWebState(): Record<string, unknown> {
    // Plan mode may live only in the session journal (fresh host for a
    // TUI-planned session); surface it before reading observable state.
    syncPlanModeFromSession();
    const model = session.model;
    const contextUsage = session.getContextUsage();
    const queuedMessages = session.getQueuedMessages();
    const decoration = options.getDecoration();
    return {
      sessionId: session.sessionId,
      sessionFile: session.sessionFile ?? "",
      isStreaming: session.isStreaming,
      isBashRunning: session.isBashRunning,
      isCompacting: session.isCompacting,
      admittedAt: waitTiming.admittedAt,
      waitStartedAt: waitTiming.waitStartedAt,
      // §10: active waits for reload / re-attach recovery (explicit [],
      // never omitted, so clients can distinguish "no waits" from an
      // older host that carries no set at all).
      activeWaits: [...waitToolStarts.entries()].flatMap(([toolCallId, stack]) => stack.map((entry) => ({
        toolCallId,
        startedAt: entry.startedAt,
        runId: entry.runId,
      }))),
      autoCompactionEnabled: session.autoCompactionEnabled,
      autoRetryEnabled: session.autoRetryEnabled,
      model: model ? { id: model.id, provider: model.provider } : undefined,
      messageCount: 0,
      pendingMessageCount: session.queuedMessageCount,
      queuedMessages: {
        steering: [...queuedMessages.steering],
        followUp: [...queuedMessages.followUp],
        liveSteered: queuedMessages.liveSteered,
      },
      contextUsage: contextUsage
        ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
        : null,
      systemPrompt: [session.agent.state?.systemPrompt ?? ""].flat().join("\n"),
      thinkingLevel: session.agent.state?.thinkingLevel ?? "off",
      extensionStatuses: decoration?.getExtensionStatuses() ?? [],
      extensionWidgets: decoration?.getExtensionWidgets() ?? [],
      subagents: getSubagentSnapshots(),
      planMode: webPlanModeInfo(webPlanSession, getOmpSetting<boolean>(settings, "plan.enabled")),
      // SDK RpcSessionState equivalents the host can read directly. The
      // wrapper owns isPromptRunning; dumpTools is omitted (the web UI never
      // consumed it from the old wrapper either).
      steeringMode: session.steeringMode,
      followUpMode: session.followUpMode,
      interruptMode: session.interruptMode,
      sessionName: session.sessionName,
      queuedMessageCount: session.queuedMessageCount,
      hasPendingAsyncWork: session.wakeSources !== undefined,
      // The SDK's goal-turn probe lives inside runRpcMode; session_settled
      // frames close any goal-scheduled gap the host cannot see here.
      isSettled: isSessionSettled(session),
      todoPhases: session.getTodoPhases(),
      fastModeEnabled: session.isFastModeEnabled(),
      // TUI composer parity (interactive-mode.ts#tokenRateLabel): the
      // kernel-weighted live meter, which keeps its last reading between
      // turns. The whole-message average covers a host that has not streamed
      // a message in this process yet (fresh attach on a historical session).
      tokensPerSecond: session.tokenRate.rate()
        ?? calculateTokensPerSecond(session.messages, session.isStreaming),
      fastModeActive: session.isFastModeActive(),
      slowModeSupported: session.isSlowModeSupported(),
      slowModeEnabled: session.isSlowModeEnabled(),
      slowModeScope: session.getSlowModeScope(),
      usageLimit: session.getUsageLimitState(),
      goal: session.getGoalModeState() ?? null,
      // Bounded mid-turn snapshot (#99): a browser subscribing mid-stream must
      // see the partial message's already-emitted text without any historical
      // replay. Latest snapshot only; the wrapper overlays its fresher copy.
      activePartial: activePartial ? boundActivePartial(activePartial.message, activePartial.messageId) : null,
    };
  }

  async function executeFork(entryId: string): Promise<{ cancelled: boolean; newSessionId?: string }> {
    if (session.isBashRunning) {
      throw new Error("Cannot fork while a shell command is running");
    }
    const currentSessionFile = session.sessionFile;
    if (!currentSessionFile) return { cancelled: true };

    const entry = sessionManager.getEntry(entryId);
    if (!entry) throw new Error("Invalid entry ID for forking");

    const sessionDir = sessionManager.getSessionDir();
    // A branch writer owns the new child's lease. Reopening it through a
    // second manager cannot release that first writer's ownership.
    const forkManager = entry.parentId
      ? await SessionManagerClass.open(currentSessionFile, sessionDir)
      : SessionManagerClass.create(sessionManager.getCwd(), sessionDir);
    try {
      if (!entry.parentId) await forkManager.newSession({ parentSession: currentSessionFile });
      else if (!forkManager.createBranchedSession(entry.parentId)) throw new Error("Failed to create forked session");
      inheritPromptProfile(sessionManager, forkManager);
      await forkManager.ensureOnDisk();
      forkManager.flushSync();
      return { cancelled: false, newSessionId: forkManager.getSessionId() };
    } finally {
      await forkManager.close();
    }
  }

  /**
   * DELETE semantics moved host-side (issue #94; port of the old
   * app/api/sessions/[id] DELETE handler): the lease-owning host reparents
   * direct children onto this session's parent, unlinks the journal, and
   * tears itself down AFTER the response — the route treats it as terminal.
   * Child journals owned by a foreign live lease are never rewritten here
   * (contract §5: web never writes foreign sessions); they are reported in
   * `refusedForeign` instead of being silently forked or skipped.
   */
  async function executeDeleteSession(): Promise<{ reparented: number; refusedForeign: string[] }> {
    const filePath = sessionManager.getSessionFile();
    if (!filePath) throw new Error("Session not found");

    // Read only the bounded header before deleting.
    const parentSessionPath = readSessionHeader(filePath)?.parentSession;
    const targetPathKey = sessionPathKey(filePath);
    const dir = dirname(filePath);
    let reparented = 0;
    const refusedForeign: string[] = [];
    try {
      const files = readdirSync(dir).filter(
        (file) => file.endsWith(".jsonl") && sessionPathKey(join(dir, file)) !== targetPathKey
      );
      for (const file of files) {
        const childPath = join(dir, file);
        try {
          const content = readFileSync(childPath, "utf8");
          const lines = content.split("\n");
          const header = JSON.parse(lines[0]) as { type?: string; id?: string; parentSession?: string };
          if (
            header.type !== "session" ||
            !header.parentSession ||
            sessionPathKey(header.parentSession) !== targetPathKey
          ) continue;
          // Probe-and-release around the write (main.ts startup precedent):
          // the raw OS lease is same-process NON-reentrant, so it must not be
          // held across SessionManager.open's own refcounted claim. A null
          // probe means another live process owns the child — refuse it.
          const probe = header.id ? tryAcquireSessionLease(header.id) : null;
          if (!probe) {
            refusedForeign.push(childPath);
            continue;
          }
          probe.release();
          // Reparent through SessionManager: open claims nothing, the write
          // claims the child lease, close gives it up.
          const childManager = await SessionManagerClass.open(childPath);
          try {
            const childHeader = childManager.getHeader();
            if (!childHeader) throw new Error("missing session header");
            childHeader.parentSession = parentSessionPath;
            lines[0] = JSON.stringify(childHeader);
            writeFileSync(childPath, lines.join("\n"));
            reparented++;
          } finally {
            await childManager.close();
          }
        } catch { /* skip malformed */ }
      }
    } catch { /* skip if dir unreadable */ }

    // Seal + close BEFORE unlinking: seal fences queued tail rewrites so no
    // deferred publish resurrects the journal after the unlink, and close
    // releases this host's lease on the target.
    sessionManager.seal();
    await sessionManager.close();
    unlinkSync(filePath);
    return { reparented, refusedForeign };
  }

  function queuedMessageText(message: unknown): string {
    if (typeof message === "string") return message;
    const text = message !== null && typeof message === "object" && "text" in message
      ? message.text
      : undefined;
    return String(text ?? "");
  }

  async function executeExtensionCommand(message: string): Promise<boolean> {
    if (!message.startsWith("/")) return false;
    const space = message.indexOf(" ");
    const name = space === -1 ? message.slice(1) : message.slice(1, space);
    const args = space === -1 ? "" : message.slice(space + 1);
    const runner = session.extensionRunner;
    const command = runner?.getCommand(name);
    if (!runner || !command) return false;
    const ctx = runner.createCommandContext(command.extensionPath);
    await runner.runScoped(() => command.handler(args, ctx));
    return true;
  }

  async function executeSlashCommand(message: string): Promise<SlashCommandOutcome> {
    const output: string[] = [];
    const result: AcpBuiltinSlashCommandResult = await executeAcpBuiltinSlashCommand(message, {
      session: session as never,
      sessionManager,
      settings,
      cwd,
      output: (text) => {
        output.push(text);
      },
      refreshCommands: () => {},
      reloadPlugins: async () => {
        await extensionsReady;
        options.getDecoration()?.clearDecoration();
        await session.reload();
        await session.refreshSkills();
        applyForcedEmptySystemPrompt();
      },
    });
    if (result === false) {
      if (await executeExtensionCommand(message)) return { handled: true, output };
      return { handled: false, output };
    }
    return {
      handled: true,
      output,
      ...("prompt" in result ? { prompt: result.prompt } : {}),
    };
  }

  async function executeBashCommand(command: WireCommand): Promise<object | null> {
    if (session.isStreaming || session.isCompacting || session.isBashRunning || transport.hasOpenPrompt()) {
      throw new Error("Cannot run a shell command while the session is busy");
    }
    const running = session.executeBash(
      String(command.command ?? ""),
      undefined,
      { excludeFromContext: command.excludeFromContext as boolean | undefined },
    );
    // Bash has no wire lifecycle events: publish the running mirror at start
    // (the SDK installs its abort controller synchronously unless a user_bash
    // hook intercepts) and again when the command settles, so the discovery
    // sidecar's isRunning stays fresh during bash-only activity.
    emitSessionInfo();
    try {
      const result = await running;
      persistBashOnlySession();
      return result;
    } finally {
      emitSessionInfo();
    }
  }

  async function executeAutoName(command: WireCommand) {
    const locale = learnedTitleLocale(command);
    // Manual title context (#81): last 3 user prompts + last 3 assistant
    // feedback messages over durable journal messages merged with live
    // agent state, so a just-finished exchange whose journal append is
    // still queued is not omitted from the selection.
    const source = buildManualTitleSource(mergeTitleMessages(
      sessionManager.buildSessionContext().messages,
      session.agent.state.messages,
    ));
    if (!source) return { title: null, skipped: true };
    let title: string | undefined;
    try {
      title = (await generateSessionTitle(webSession, source, locale))?.title;
    } catch (error) {
      console.error("[pi-web] manual title generation failed:", errorMessage(error));
    }
    title ||= fallbackTitle(source);
    if (!title) return { title: null, skipped: true };
    const written = await sessionManager.setSessionName(title, "user");
    if (!written) {
      // A source-"user" write is only refused when the session was released
      // (or the cleaned title came back empty) — same 409 wording the old
      // auto-name route returned, so the web route can map it unchanged.
      throw new Error("The session was closed while its title was being generated. Please try again.");
    }
    transport.emitHostFrame({ type: "session_renamed", title, sessionId: session.sessionId });
    emitSessionInfo();
    return { title };
  }

  async function getSubagentMessages(command: WireCommand): Promise<object> {
    const subagentId = typeof command.subagentId === "string" ? command.subagentId : undefined;
    const sessionFile = typeof command.sessionFile === "string" ? command.sessionFile : undefined;
    const fromByte = typeof command.fromByte === "number" ? command.fromByte : undefined;
    if (fromByte !== undefined && !Number.isFinite(fromByte)) {
      throw new Error("fromByte must be a finite number");
    }
    let transcriptFile: string;
    try {
      transcriptFile = subagents.resolveSessionFile({ subagentId, sessionFile });
    } catch (error) {
      // Terminal subagents evicted from the live registry keep their file in
      // the bounded history snapshot (old wrapper parity).
      const remembered = subagentId ? subagentHistory.get(subagentId)?.sessionFile : undefined;
      let fallback = remembered ?? sessionFile;
      if (!fallback && subagentId) {
        // #137: a RESTARTED host has neither registry nor history, but every
        // subagent transcript persists on disk next to the parent journal:
        // <parentDir>/<parentStem>/<AgentId>.jsonl (SDK sub-sessions layout).
        // Resolve it so finished subagents stay drillable after reload/reap.
        const parentFile = sessionManager.getSessionFile() ?? session.sessionFile;
        if (parentFile?.endsWith(".jsonl")) {
          const candidate = `${parentFile.slice(0, -6)}/${subagentId}.jsonl`;
          if (await Bun.file(candidate).exists()) fallback = candidate;
        }
      }
      if (!fallback) throw error;
      transcriptFile = fallback;
    }
    return readRpcSubagentTranscript(transcriptFile, fromByte);
  }

  // -------------------------------------------------------------------------
  // Inbound routing.
  // -------------------------------------------------------------------------

  function handleInboundFrame(frame: unknown): void {
    if (disposed || !frame || typeof frame !== "object" || !("type" in frame)) return;
    if (typeof frame.type !== "string") return;
    // Boundary: the transport already parsed NDJSON; commands are wire-shaped
    // objects with a discriminant `type` and optional `id`.
    const command = frame as WireCommand;
    const type = command.type;
    const id = command.id;

    if (type === "new_session" || type === "open_session" || type === "switch_session" || type === "branch") {
      respondError(id, type, "Open or create conversations through the web conversation routes; a session host cannot switch identity or reuse another conversation's prompt profile.");
      return;
    }

    // Host-owned wire commands never reach the SDK.
    if (type === "extension_ui_response") {
      const response = frame as unknown as ExtensionUiResponse;
      const resolved = options.getDecoration()?.resolveResponse(response.id, response) ?? false;
      if (!resolved) transport.forwardToSdk(frame);
      return;
    }
    if (type === "extension_ui_input") {
      options.getDecoration()?.handleInput(command.id ?? "", command.data);
      return;
    }
    if (type === "shutdown") {
      recap.cancel();
      options.getDecoration()?.cancelAllPending();
      respondSuccess(id, "shutdown");
      onShutdown();
      return;
    }

    void (async () => {
      try {
        if (EXTENSION_GATED_TYPES[type] && !extensionsBound) await extensionsReady;
        // Scoped/rotated Settings clones do not own the global file watcher.
        // Re-read native injection settings at user prompt boundaries while
        // keeping runtime model overrides and the managed prompt profile pinned.
        if (type === "prompt" || type === "abort_and_prompt") await settings.reloadFromDisk();
        if (type === "prompt" || type === "steer" || type === "follow_up") {
          syncPlanModeFromSession();
          const imageError = validateAgentImages(command.images);
          if (imageError) throw new Error(imageError);
        }

        switch (type) {
          case "get_prompt_inspection":
            capturePromptBlocks(true);
            respondSuccess(id, type, {
              systemPromptBlocks: [...session.systemPrompt],
              profile: options.promptProfile?.marker ?? null,
            });
            return;
          case "prompt": {
            recap.cancel();
            if (session.isBashRunning) {
              throw new Error("Cannot send a prompt while a shell command is running");
            }
            const locale = learnedTitleLocale(command);
            if (typeof id === "string") {
              promptMeta.set(id, {
                message: String(command.message ?? ""),
                ...(locale ? { locale } : {}),
                ...(typeof command.streamingBehavior === "string" ? { streamingBehavior: command.streamingBehavior } : {}),
                ...(typeof command.promptId === "string" && command.promptId ? { promptId: command.promptId } : {}),
              });
            }
            transport.forwardToSdk(frame);
            return;
          }
          case "abort_and_prompt": {
            recap.cancel();
            const locale = learnedTitleLocale(command);
            if (typeof id === "string") {
              promptMeta.set(id, {
                message: String(command.message ?? ""),
                ...(locale ? { locale } : {}),
                ...(typeof command.promptId === "string" && command.promptId ? { promptId: command.promptId } : {}),
              });
            }
            transport.forwardToSdk(frame);
            return;
          }
          case "steer":
          case "follow_up": {
            const queueId = `${queueIdPrefix}-${++queueSerial}`;
            if (typeof id === "string") {
              queuedAdmissions.set(id, {
                kind: type,
                queueId,
                message: String(command.message ?? ""),
                ...(typeof command.clientId === "string" && command.clientId ? { clientId: command.clientId } : {}),
                ...(typeof command.promptId === "string" && command.promptId ? { promptId: command.promptId } : {}),
                admittedAt: Date.now(),
              });
            }
            // Carry the stable queueId on the forwarded frame so the
            // admission, the SDK queue and any removal name one identity
            // (BLOCKER 17). The admission is retained after the SDK
            // response (below) until removal/application settles it.
            transport.forwardToSdk(typeof frame === "object" && frame !== null ? { ...frame, queueId } : frame);
            return;
          }
          case "remove_queued_message": {
            // Host queue removal (BLOCKER 17): name the admission by its
            // stable queueId when supplied (exact identity, even for
            // duplicate texts), else by FIFO text+kind. Removal goes
            // through the SDK's promptResults.withdraw path — forward
            // the command so the SDK takes the queued message back and
            // reports its prompt `aborted`, returning restorable
            // content. The admission is retained until the SDK
            // response proves removal; the host publishes nothing yet.
            const text = String(command.message ?? command.text ?? "");
            const queue = command.queue === "steering" ? "steering" : "followUp";
            const suppliedQueueId = typeof command.queueId === "string" && command.queueId ? command.queueId : undefined;
            let queueId: string | undefined;
            let admissionKey: string | undefined;
            for (const [key, admission] of queuedAdmissions) {
              if (suppliedQueueId && admission.queueId === suppliedQueueId) { queueId = admission.queueId; admissionKey = key; break; }
              if (!suppliedQueueId && admission.message === text && ((queue === "steering" && admission.kind === "steer") || (queue === "followUp" && admission.kind === "follow_up"))) { queueId = admission.queueId; admissionKey = key; break; }
            }
            if (typeof id === "string") pendingQueueEdits.set(id, { kind: "remove_queued_message", ...(queueId ? { queueId } : {}), ...(admissionKey ? { admissionKey } : {}), message: text, queue });
            const forwarded = typeof frame === "object" && frame !== null ? { ...frame, ...(queueId ? { queueId } : {}) } : frame;
            transport.forwardToSdk(forwarded);
            return;
          }
          case "promote_queued_message": {
            const text = String(command.message ?? command.text ?? "");
            const suppliedQueueId = typeof command.queueId === "string" && command.queueId ? command.queueId : undefined;
            let queueId: string | undefined;
            for (const admission of queuedAdmissions.values()) {
              if (suppliedQueueId && admission.queueId === suppliedQueueId) { queueId = admission.queueId; break; }
              if (!suppliedQueueId && admission.kind === "follow_up" && admission.message === text) { queueId = admission.queueId; break; }
            }
            // Forward to the SDK (queueId-aware removal/promotion in
            // the SDK patch); the status is published only from the
            // SDK response, never from a host-side guess.
            if (typeof id === "string") pendingQueueEdits.set(id, { kind: "promote_queued_message", ...(queueId ? { queueId } : {}), message: text, queue: "followUp" });
            transport.forwardToSdk(typeof frame === "object" && frame !== null ? { ...frame, ...(queueId ? { queueId } : {}) } : frame);
            return;
          }
          case "smart_todo_answer": {
            // #212: dedicated owner-answer command. The route pre-validates
            // against the journal; this re-validates shape host-side, runs
            // the extension command (which appends the owner thread message
            // and queues the thread judge), then broadcasts state-changed
            // so every panel refetches immediately instead of on the next
            // poll. The inputEventId / expectedThreadSeq / scope ride the
            // slash text as flags (see parseSmartTodoAnswerText); the
            // reducer records the owner source id on the thread message.
            // `handled` alone is NOT success: the extension swallows
            // reducer rejections into a UI notify, so commitment is
            // verified against the newest `smart-todo-state` journal
            // entry after the command runs, and the structured result
            // carries the committed message id/seq or the failure.
            const decisionId = String(command.decisionId ?? "").trim();
            const meta = {
              ...(typeof command.inputEventId === "string" && command.inputEventId ? { inputEventId: command.inputEventId } : {}),
              ...(typeof command.ownerMessageId === "string" && command.ownerMessageId ? { ownerMessageId: command.ownerMessageId } : {}),
              ...(typeof command.expectedThreadSeq === "number" && Number.isInteger(command.expectedThreadSeq) && command.expectedThreadSeq >= 0
                ? { expectedThreadSeq: command.expectedThreadSeq }
                : {}),
              ...(typeof command.branchId === "string" && command.branchId ? { branchId: command.branchId } : {}),
              ...(typeof command.goalId === "string" && command.goalId ? { goalId: command.goalId } : {}),
            };
            runHostCommand(id, type, async () => {
              const base = {
                decisionId,
                ...(meta.inputEventId ? { inputEventId: meta.inputEventId } : {}),
                ...(meta.ownerMessageId ? { ownerMessageId: meta.ownerMessageId } : {}),
                ...(meta.expectedThreadSeq !== undefined ? { expectedThreadSeq: meta.expectedThreadSeq } : {}),
                ...(meta.branchId ? { branchId: meta.branchId } : {}),
                ...(meta.goalId ? { goalId: meta.goalId } : {}),
              };
              const findCommitted = (): { threadMessageId: string; threadMessageSeq: number; threadVersion?: number } | null => {
                if (!meta.inputEventId && !meta.ownerMessageId) return null;
                const keys = new Set([meta.inputEventId, meta.ownerMessageId].filter((v): v is string => !!v));
                const entries = sessionManager.getEntries() as Array<{ type?: unknown; customType?: unknown; data?: unknown }>;
                for (let i = entries.length - 1; i >= 0; i--) {
                  const entry = entries[i];
                  if (entry?.type !== "custom" || entry.customType !== "smart-todo-state" || typeof entry.data !== "object" || entry.data === null) continue;
                  const state = entry.data as { decisions?: unknown; versions?: { threadVersion?: unknown }; branchId?: unknown; goalId?: unknown; migratedFromV2?: unknown };
                  // Branch/goal scope, fail closed — except migrated
                  // states, whose canonical identity legacy clients
                  // never name: a MISSING scope is tolerated there
                  // (ingress applies the same rule), a mismatched one
                  // is not.
                  const migrated = state.migratedFromV2 === true;
                  if (typeof state.branchId === "string" && state.branchId && meta.branchId !== undefined && meta.branchId !== state.branchId) return null;
                  if (typeof state.goalId === "string" && state.goalId && meta.goalId !== undefined && meta.goalId !== state.goalId) return null;
                  if (!migrated && typeof state.branchId === "string" && state.branchId && meta.branchId === undefined) return null;
                  if (!migrated && typeof state.goalId === "string" && state.goalId && meta.goalId === undefined) return null;
                  const decision = Array.isArray(state.decisions) ? state.decisions.find((d): d is { id?: unknown; thread?: unknown } => typeof d === "object" && d !== null && (d as { id?: unknown }).id === decisionId) : undefined;
                  if (decision && Array.isArray(decision.thread)) {
                    for (const message of decision.thread) {
                      if (typeof message !== "object" || message === null) continue;
                      const m = message as { seq?: unknown; evidence?: unknown; inputEventId?: unknown; role?: unknown };
                      // Only an owner-role thread message is a committed
                      // owner answer; agent/judge text is not evidence.
                      if (m.role !== undefined && m.role !== "owner") continue;
                      if (typeof m.seq === "number" && Number.isFinite(m.seq) && ((typeof m.evidence === "string" && keys.has(m.evidence)) || (typeof m.inputEventId === "string" && keys.has(m.inputEventId)))) {
                        return {
                          threadMessageId: `${decisionId}:${Math.floor(m.seq)}`,
                          threadMessageSeq: Math.floor(m.seq),
                          ...(typeof state.versions?.threadVersion === "number" ? { threadVersion: Math.floor(state.versions.threadVersion) } : {}),
                        };
                      }
                    }
                  }
                  break; // newest state entry only: older ones predate this answer
                }
                return null;
              };
              const before = findCommitted();
              if (before) {
                return { ...base, handled: true, committed: true, duplicate: true, ...before };
              }
              const result = await executeSlashCommand(buildSmartTodoAnswerText(command.decisionId, command.answer, meta));
              if (!result.handled) return { ...base, handled: false, committed: false, error: `Smart TODO did not handle the answer for ${decisionId}` };
              const committed = findCommitted();
              if (!committed) {
                // Structured conflict (BLOCKER 19): the extension swallows
                // reducer rejections into a UI notify, so re-derive the
                // reason from the newest journal state instead of
                // returning a generic uncommitted error.
                const entries = sessionManager.getEntries() as Array<{ type?: unknown; customType?: unknown; data?: unknown }>;
                let reason = `Smart TODO did not commit an answer for ${decisionId}`;
                let code: "branch_mismatch" | "goal_mismatch" | "missing_branch" | "missing_goal" | "stale_thread_seq" | "not_waiting_owner" | "uncommitted" = "uncommitted";
                let currentThreadSeq: number | undefined;
                let stateBranchId: string | undefined;
                let stateGoalId: string | undefined;
                for (let i = entries.length - 1; i >= 0; i--) {
                  const entry = entries[i];
                  if (entry?.type !== "custom" || entry.customType !== "smart-todo-state" || typeof entry.data !== "object" || entry.data === null) continue;
                  const st = entry.data as { decisions?: unknown; branchId?: unknown; goalId?: unknown; migratedFromV2?: unknown };
                  if (typeof st.branchId === "string" && st.branchId) stateBranchId = st.branchId;
                  if (typeof st.goalId === "string" && st.goalId) stateGoalId = st.goalId;
                  const decision = Array.isArray(st.decisions) ? st.decisions.find((d): d is { id?: unknown; status?: unknown; thread?: unknown } => typeof d === "object" && d !== null && (d as { id?: unknown }).id === decisionId) : undefined;
                  if (decision && Array.isArray(decision.thread)) {
                    currentThreadSeq = decision.thread.reduce((max, m) => (typeof (m as { seq?: unknown }).seq === "number" ? Math.max(max, (m as { seq: number }).seq) : max), 0);
                    // Structured conflict code, never wording parsing
                    // (BLOCKER 19): scope is checked when supplied;
                    // migrated states tolerate a missing scope, real
                    // states do not. A resolved/waiting_agent decision
                    // is a conflict too, with its own code.
                    if (meta.branchId && stateBranchId && meta.branchId !== stateBranchId) { code = "branch_mismatch"; reason = `branchId mismatch for ${decisionId}: state is ${stateBranchId}`; }
                    else if (meta.goalId && stateGoalId && meta.goalId !== stateGoalId) { code = "goal_mismatch"; reason = `goalId mismatch for ${decisionId}: state is ${stateGoalId}`; }
                    else if (st.migratedFromV2 !== true && stateBranchId && meta.branchId === undefined) { code = "missing_branch"; reason = `branchId is required for ${decisionId}: state is branch-scoped`; }
                    else if (st.migratedFromV2 !== true && stateGoalId && meta.goalId === undefined) { code = "missing_goal"; reason = `goalId is required for ${decisionId}: state is goal-scoped`; }
                    else if (decision.status !== "waiting_owner") { code = "not_waiting_owner"; reason = `owner decision ${decisionId} is ${typeof decision.status === "string" ? decision.status : "not waiting on the owner"}`; }
                    else if (meta.expectedThreadSeq !== undefined && currentThreadSeq !== meta.expectedThreadSeq) { code = "stale_thread_seq"; reason = `stale expectedThreadSeq for ${decisionId}: expected ${currentThreadSeq}`; }
                  }
                  break;
                }
                return { ...base, handled: true, committed: false, error: reason, conflict: { code, decisionId, ...(meta.inputEventId ? { inputEventId: meta.inputEventId } : {}), ...(meta.branchId ? { branchId: meta.branchId } : {}), ...(meta.goalId ? { goalId: meta.goalId } : {}), ...(meta.expectedThreadSeq !== undefined ? { expectedThreadSeq: meta.expectedThreadSeq } : {}), reason, ...(currentThreadSeq !== undefined ? { currentThreadSeq } : {}), ...(stateBranchId ? { stateBranchId } : {}), ...(stateGoalId ? { stateGoalId } : {}) } };
              }
              transport.emitHostFrame({
                type: "smart-todo:state-changed",
                sessionId: session.sessionId,
                decisionId,
              });
              queueAsyncStateChange(decisionId, "thread_judge_complete", decisionId);
              return { ...base, handled: true, committed: true, duplicate: false, ...committed };
            });
            return;
          }
          case "smart_todo_start": {
            runHostCommand(id, type, async () => {
              const result = await executeSlashCommand(buildSmartTodoStartText());
              if (result.handled) {
                transport.emitHostFrame({ type: "smart-todo:state-changed", sessionId: session.sessionId });
                queueAsyncStateChange("start", "start_complete");
              }
              return { handled: result.handled };
            });
            return;
          }
          case "smart_todo_attempt_status": {
            // B2 host query seam: same full-journal derivation the plugin's
            // deps.querySummaryAttempt callback uses on rebuild
            // (createSmartTodoAttemptQuery), so the wire answer and the
            // in-process answer can never diverge.
            runHostCommand(id, type, async () => {
              const attemptId = typeof command.attemptId === "string" ? command.attemptId : "";
              const detail = smartTodoAttemptStatusDetail(sessionManager.getEntries(), attemptId, typeof command.runId === "string" ? command.runId : undefined, typeof session.isStreaming === "boolean" ? session.isStreaming : undefined);
              return { attemptId, status: detail.status, ...(typeof command.runId === "string" ? { runId: command.runId } : {}), ...(detail.hostRunId ? { hostRunId: detail.hostRunId } : {}), ...(detail.finalMessageId ? { finalMessageId: detail.finalMessageId } : {}) };
            });
            return;
          }
          case "smart_todo_complete_goal": {
            // Smart TODO native-goal close (design A.1 / t5.3.3). The SDK
            // `goal` wire command has no `complete` op, so the host calls
            // session.goalRuntime.completeGoalFromTool() directly. The plugin
            // has no host-command channel: on ack it records the
            // buildNativeGoalCompletion payload exactly once as a
            // `smart-todo-completion` journal entry (+ durable store event).
            // This command either takes an explicit `payload` (validated as
            // acked + Smart TODO sourced) or, with no payload, drains the
            // latest unconsumed journal entry. Either way it only fires
            // when the payload's goalId is the session's active native goal,
            // and at most once per completionId.
            runHostCommand(id, type, async () => {
              const raw = command.payload;
              if (raw !== undefined && !isNativeGoalCompletionPayload(raw)) {
                throw new Error("smart_todo_complete_goal: invalid or unacked completion payload");
              }
              const drained = await drainSmartTodoCompletionSerialized(raw as NativeGoalCompletionPayload | undefined);
              if (!drained) throw new Error("smart_todo_complete_goal: no acked Smart TODO completion payload");
              return drained;
            });
            return;
          }

          case "get_history_anchor":
            // #99: fresh atomic boundary for EACH browser subscription.
            // Host-owned control: settle in-flight message persistence
            // (#124), then durable flush + seq snapshot synchronously;
            // never forwarded to the SDK, never a historical dump.
            respondSuccess(id, type, await captureDurableJournalBoundary(session, sessionManager, () => transport.currentSeq()));
            return;
          case "get_state":
            // Auto-drain: an acked Smart TODO completion recorded after the
            // last settle must close the native goal without a separate
            // command. Best effort — a not-yet-active goal leaves the
            // payload unconsumed for a later boundary.
            void drainSmartTodoCompletionSerialized().catch(() => {});
            respondSuccess(id, type, buildWebState());
            return;
          case "get_subagents":
            respondSuccess(id, type, { subagents: getSubagentSnapshots() });
            return;
          case "get_subagent_messages":
            runHostCommand(id, type, () => getSubagentMessages(command));
            return;
          case "recap_redeliver":
            // #175: re-emit the buffered idle recap on request. Premise: the
            // web wrapper attaches ONCE and stays attached after its last SSE
            // listener leaves, so onAttach (deliverBufferedRecap) never runs
            // again for a page that mounts later — and a recap that fired
            // while no listener was subscribed is dropped at the wrapper.
            // Redelivery is therefore a command a mounting view sends, not a
            // function of attach. Idempotent and side-effect free: no new
            // ephemeral turn, no recordRecap, buffer untouched; answers
            // `delivered:false` when nothing is buffered.
            respondSuccess(id, type, { delivered: deliverBufferedRecap() });
            return;

          case "set_model": {
            const provider = String(command.provider ?? "");
            const modelId = String(command.modelId ?? "");
            const role = typeof command.role === "string" ? command.role : undefined;
            const selector = `${provider}/${modelId}`;
            let model = session.modelRegistry.find(provider, modelId);
            if (!model) {
              await session.modelRegistry.refresh("offline");
              model = session.modelRegistry.find(provider, modelId);
            }
            if (!model) throw new Error(`Model not found: ${selector}`);
            // omp records the role a model change came from, so the transcript
            // and the `/model` carousel agree on which role is currently driving.
            await session.setModel(model, role);
            respondSuccess(id, type, { id: model.id, provider: model.provider, ...(role ? { role } : {}) });
            return;
          }
          case "set_role_model": {
            const role = String(command.role ?? "");
            const model = session.resolveRoleModel(role);
            if (!model) throw new Error(`No model configured for role "${role}"`);
            await session.setModel(model, role);
            respondSuccess(id, type, { id: model.id, provider: model.provider, role });
            return;
          }

          case "fork": {
            const result = await executeFork(String(command.entryId ?? ""));
            respondSuccess(id, type, result);
            // The browser opens the forked session as a new conversation; this
            // host's session is finished (old wrapper shut down here too).
            if (!result.cancelled) onShutdown();
            return;
          }
          case "navigate_tree": {
            if (session.isBashRunning) {
              throw new Error("Cannot navigate while a shell command is running");
            }
            const result = await session.navigateTree(String(command.targetId ?? ""), {});
            respondSuccess(id, type, { cancelled: result.cancelled });
            return;
          }
          case "set_thinking_level": {
            const level = String(command.level ?? "");
            if (!CONFIGURED_THINKING_LEVELS[level]) {
              throw new Error(`Unknown thinking level: ${level}`);
            }
            session.setThinkingLevel(level as ConfiguredThinkingLevel);
            // setThinkingLevel clamps xhigh→high for models where
            // supportsXhigh()===false. If the model has DeepSeek thinking compat
            // (reasoningEffortMap maps xhigh→max), force the state back so the
            // compat layer can use it correctly. SDK 18.10.4 removed "deepseek"
            // from the OpenAIReasoningFormat union, but models.yml compat is
            // user-supplied JSON — read it through a boundary view so a legacy
            // dialect still triggers the force (old wrapper behavior verbatim).
            const compat = session.model?.compat as { thinkingFormat?: string } | undefined;
            if (level === "xhigh" && compat?.thinkingFormat === "deepseek" && session.agent.state) {
              session.agent.state.thinkingLevel = ThinkingLevel.XHigh;
            }
            respondSuccess(id, type);
            return;
          }
          case "set_plan_mode": {
            // Rehydrate first: on a restarted host the live SDK state is empty
            // even when the journal still says plan mode, and the toggle must
            // land on the persisted mode rather than a stale default.
            syncPlanModeFromSession();
            const planMode = applyWebPlanModeTransition(
              webPlanSession,
              command.enabled === true,
              (title) => handlePlanProposal(title),
              getOmpSetting<boolean>(settings, "plan.enabled"),
            );
            transport.emitHostFrame({
              type: "mode_change",
              mode: planMode.enabled ? "plan" : "none",
              ...(planMode.planFilePath ? { planFilePath: planMode.planFilePath } : {}),
            });
            respondSuccess(id, type, { planMode });
            return;
          }

          case "compact":
            recap.cancel();
            runHostCommand(id, type, async () => {
              const pending = session.compact(command.customInstructions as string | undefined);
              // compact() installs its controller synchronously: isCompacting
              // is already true. Mirror start/end so the sidecar stays fresh.
              emitSessionInfo();
              try {
                return (await pending) ?? null;
              } finally {
                emitSessionInfo();
              }
            });
            return;
          case "set_session_name": {
            const name = typeof command.name === "string" ? command.name.trim() : "";
            if (!name) throw new Error("Session name cannot be empty");
            await sessionManager.setSessionName(name, "user");
            respondSuccess(id, type);
            emitSessionInfo();
            return;
          }
          case "get_session_stats":
            respondSuccess(id, type, {
              ...session.getSessionStats(),
              sessionName: sessionManager.getSessionName(),
            });
            return;
          case "clear_queue": {
            // Full clear only: omp has no single-item dequeue, and clear+requeue
            // races against the agent loop pulling messages mid-flight.
            const cleared = session.clearQueue();
            respondSuccess(id, type, {
              steering: cleared.steering.map(queuedMessageText),
              followUp: cleared.followUp.map(queuedMessageText),
            });
            return;
          }
          case "get_tools": {
            const active = new Set<string>(session.getActiveToolNames());
            respondSuccess(id, type, listTools(session).map((tool) => ({
              name: tool.name,
              description: tool.description,
              active: active.has(tool.name),
            })));
            return;
          }
          case "get_commands":
            runHostCommand(id, type, async () => ({ commands: await getAvailableSlashCommands(session) }));
            return;
          case "execute_slash_command":
            runHostCommand(id, type, () => executeSlashCommand(String(command.message ?? "")));
            return;
          case "set_tools": {
            const toolNames = Array.isArray(command.toolNames) ? command.toolNames.map(String) : [];
            forceEmptySystemPrompt = toolNames.length === 0;
            await session.setActiveToolsByName(withExtensionTools(session, toolNames));
            applyForcedEmptySystemPrompt();
            respondSuccess(id, type);
            return;
          }
          case "reload":
            runHostCommand(id, type, async () => {
              await extensionsReady;
              options.getDecoration()?.clearDecoration();
              await session.reload();
              await session.refreshSkills();
              applyForcedEmptySystemPrompt();
              return { success: true };
            });
            return;
          case "abort_compaction":
            session.abortCompaction();
            respondSuccess(id, type);
            return;
          case "bash":
            runHostCommand(id, type, () => executeBashCommand(command));
            return;
          case "auto_name":
            runHostCommand(id, type, () => executeAutoName(command));
            return;
          case "delete_session":
            // Backgrounded like other long host commands so shutdown/abort/
            // get_state can overtake the directory scan. Terminal: the
            // response lands BEFORE onShutdown (route contract).
            void (async () => {
              try {
                const data = await executeDeleteSession();
                respondSuccess(id, type, data);
                options.getDecoration()?.cancelAllPending();
                onShutdown();
              } catch (error) {
                respondError(id, type, errorMessage(error));
              }
            })();
            return;

          default:
            if (Object.hasOwn(SDK_COMMAND_TYPES, type)) {
              transport.forwardToSdk(frame);
            } else {
              respondError(id, type, `Unsupported command: ${type}`);
            }
            return;
        }
      } catch (error) {
        respondError(id, type, errorMessage(error));
      }
    })();
  }

  // -------------------------------------------------------------------------
  // Outbound observation (tap on SDK output; host frames bypass the tap).
  // -------------------------------------------------------------------------

  /**
   * Decode-free outbound frame TYPE tap (#175). Drives the idle-recap
   * lifecycle for frames of ANY size; it cannot ride handleOutboundFrame,
   * which only sees frames within the transport's tap prefix (a real
   * agent_end carries `messages`, tens of MiB in long sessions).
   */
  function handleOutboundType(type: string): void {
    if (disposed) return;
    const waitEvent = waitTimingEventForFrameType(type);
    if (waitEvent) applyWaitTimingEvent(waitEvent);
    if (type === "agent_start") {
      // A new turn (or a queued continuation draining after a non-terminal
      // agent_end) supersedes any pending recap AND its text: cancel() keeps
      // the buffer, so a host that stays alive would otherwise replay an
      // hours-old recap on a later mount.
      recap.cancel();
      recap.clearBuffered();
      capturePromptBlocks();
      // §10: new run generation — waits started from here belong to it.
      waitRunSeq += 1;
    } else if (type === "agent_end") {
      recap.arm();
      // Native-continuation arbitration (see smartTodoAllowsNativeContinuation):
      // the SDK continuation gate only reads the native goal, so pause it
      // when Smart TODO state blocks execution; the SDK then suppresses
      // its own continuation. Resume stays an explicit owner action.
      terminateOpenSummaryReceipts();
      try {
        const goalState = session.getGoalModeState();
        const runtime = session.goalRuntime as { pauseGoal?: () => Promise<unknown> } | undefined;
        if (goalState?.enabled && goalState.goal.status === "active" && typeof runtime?.pauseGoal === "function" && !smartTodoAllowsNativeContinuation(sessionManager.getEntries())) {
          void runtime.pauseGoal().catch(() => {});
        }
      } catch { /* arbitration is best-effort; the goal gate still applies */ }
    } else if (type === "agent_settled" || type === "session_settled") {
      // §10: confirmed termination — waits not ended by their own
      // tool_execution_end are stale for the live map, but retain them
      // as orphans: a late stale end arriving after a new same-ID
      // start must consume its own generation, not the new start.
      for (const [id, stack] of waitToolStarts) {
        const orphan = waitOrphans.get(id) ?? [];
        orphan.push(...stack);
        waitOrphans.set(id, orphan);
      }
      waitToolStarts.clear();
      terminateOpenSummaryReceipts();
    } else if (type === "auto_compaction_start") {
      recap.cancel();
    }
  }

  function handleOutboundFrame(frame: unknown): void {
    if (disposed || !frame || typeof frame !== "object" || !("type" in frame)) return;
    const type = frame.type;
    if (typeof type !== "string") return;

    // #212: long `wait` tool visibility. Steer already interrupts a waiting
    // tool in the SDK (interruptible); the start/end frames are the only
    // durable signal the client has that a wait is in flight and how long
    // it ran, so surface them as host frames instead of leaving the chat
    // with a bare running-tools label.
    if (type === "tool_execution_start" || type === "tool_execution_end") {
      const toolCallId = "toolCallId" in frame && typeof frame.toolCallId === "string" ? frame.toolCallId : undefined;
      const toolName = "toolName" in frame && typeof frame.toolName === "string" ? frame.toolName : undefined;
      if (toolCallId && toolName === "wait") {
        if (type === "tool_execution_start") {
          const entry = { startedAt: Date.now(), runId: waitRunSeq };
          // FIFO per toolCallId (SHOULD-FIX 25): a reused id queues
          // generations; an end consumes the OLDEST start, so a stale
          // end from a previous run cannot delete the new entry.
          const stack = waitToolStarts.get(toolCallId) ?? [];
          stack.push(entry);
          waitToolStarts.set(toolCallId, stack);
          const waitingFrame: HostWaitToolFrame = {
            type: "host_wait_tool",
            status: "waiting",
            toolCallId,
            startedAt: entry.startedAt,
            runId: entry.runId,
          };
          transport.emitHostFrame(waitingFrame);
        } else {
          // Orphans first, then FIFO live starts (SHOULD-FIX 25): the
          // SDK end frame carries no generation, so an end consumes
          // the oldest unprovable start — an orphaned previous-run
          // start before any live one. The emitted frame preserves
          // that start's originating runId.
          const orphanStack = waitOrphans.get(toolCallId) ?? [];
          let entry = orphanStack.shift();
          if (orphanStack.length > 0) waitOrphans.set(toolCallId, orphanStack);
          else waitOrphans.delete(toolCallId);
          if (!entry) {
            const stack = waitToolStarts.get(toolCallId) ?? [];
            entry = stack.shift();
            if (stack.length > 0) waitToolStarts.set(toolCallId, stack);
            else waitToolStarts.delete(toolCallId);
          }
          const endedFrame: HostWaitToolFrame = {
            type: "host_wait_tool",
            status: "ended",
            toolCallId,
            ...(entry ? { startedAt: entry.startedAt, elapsedMs: Date.now() - entry.startedAt, runId: entry.runId } : {}),
          };
          transport.emitHostFrame(endedFrame);
        }
      }
      return;
    }

    if (type === "available_commands_update") {
      // Emitted after runRpcMode's initializeExtensions — the host's
      // extensions-bound signal (contract §2 ordering).
      if (!extensionsBound) {
        extensionsBound = true;
        applyForcedEmptySystemPrompt();
        markExtensionsBound();
      }
      return;
    }

    // #99 active-partial tracking (small lifecycle frames only; the giant
    // accumulated message_update snapshots never reach this tap past the
    // bounded prefix). message_end settles the partial into the journal.
    if (type === "message_start" || type === "message_update") {
      const message = "message" in frame ? frame.message : undefined;
      // Summary acceptance receipt: the host observed the summary
      // request custom message actually start a run.
      if (type === "message_start" && typeof message === "object" && message !== null && "role" in message && message.role === "custom" && "customType" in message && message.customType === "smart-todo:complete" && "details" in message && message.details && typeof message.details === "object" && "smartTodoSummary" in message.details && message.details.smartTodoSummary && typeof message.details.smartTodoSummary === "object") {
        const marker = message.details.smartTodoSummary;
        if ("attemptId" in marker && typeof marker.attemptId === "string" && marker.attemptId) {
          // Shared dispatch identity: adopt the plugin-persisted runId
          // from the marker when present so host, plugin and journal
          // agree; only mint a host id when the marker carries none.
          const markerRunId = "runId" in marker && typeof marker.runId === "string" && marker.runId.trim() ? marker.runId : undefined;
          const hostRunId = markerRunId ?? `host-run-${waitRunSeq}-${acceptedSummaryReceipts.size}`;
          acceptedSummaryReceipts.set(marker.attemptId, { hostRunId, generation: waitRunSeq, ...("dispatchId" in marker && typeof marker.dispatchId === "string" ? { dispatchId: marker.dispatchId } : {}) });
          writeSummaryReceipt({ kind: "accepted", attemptId: marker.attemptId, hostRunId, ...("dispatchId" in marker && typeof marker.dispatchId === "string" ? { dispatchId: marker.dispatchId } : {}) });
        }
      }
      if (typeof message === "object" && message !== null && "role" in message && message.role === "assistant") {
        activePartial = {
          message,
          ...("messageId" in frame && typeof frame.messageId === "string" ? { messageId: frame.messageId } : {}),
        };
        // #186: assistant output streaming ends the model-wait segment.
        applyWaitTimingEvent({ kind: "assistant_message_start" });
      }
      return;
    }
    if (type === "message_end") {
      activePartial = undefined;
      const message = "message" in frame ? frame.message : undefined;
      const isAssistant = typeof message === "object" && message !== null && "role" in message && message.role === "assistant";
      if (acceptedSummaryReceipts.size > 0 && isAssistant) {
        const stopReason = "stopReason" in message && typeof message.stopReason === "string" ? message.stopReason : undefined;
        const content = "content" in message ? message.content : undefined;
        const messageText = typeof content === "string" ? content.trim() : Array.isArray(content) ? content.filter((b): b is { type: string; text?: unknown } => typeof b === "object" && b !== null && "type" in b && b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("").trim() : "";
        const hasToolCall = Array.isArray(content) && content.some((b) => typeof b === "object" && b !== null && "type" in b && b.type === "toolCall");
        const qualifying = stopReason === "stop" && messageText.length > 0 && !hasToolCall;
        const terminalFailure = stopReason === "abort" || stopReason === "aborted" || stopReason === "error" || stopReason === "cancelled" || stopReason === "length" || (stopReason === "stop" && !hasToolCall && messageText.length === 0);
        // A tool-carrying / toolUse message is mid-run, not a terminal
        // ending: queue nothing and keep the receipt open. Terminal
        // observations are committed only after the SDK persistence
        // that precedes this frame settles (see
        // processPendingTerminals), binding by journal position.
        if (qualifying || terminalFailure) {
          const candidates = [...acceptedSummaryReceipts.entries()]
            .filter(([, receipt]) => receipt.generation === waitRunSeq)
            .map(([attemptId, receipt]) => ({ attemptId, hostRunId: receipt.hostRunId, ...(receipt.dispatchId ? { dispatchId: receipt.dispatchId } : {}), generation: receipt.generation }));
          if (candidates.length > 0) {
            let beforeCount = 0;
            try { beforeCount = sessionManager.getEntries().length; } catch { /* scan from 0 on settle */ }
            queueTerminalObservation({ beforeCount, ...(stopReason ? { stopReason } : {}), messageText, hasToolCall, candidates });
          }
        }
      }
      flushAsyncStateChanges();
      return;
    }

    if (type === "subagent_lifecycle" || type === "subagent_progress") {
      rememberSubagentFrame(frame as { type: string; payload?: unknown });
      return;
    }

    if (type === "prompt_result") {
      const id = "id" in frame && typeof frame.id === "string" ? frame.id : undefined;
      const meta = id ? promptMeta.get(id) : undefined;
      if (id) promptMeta.delete(id);
      if (id && meta?.promptId) {
        // The SDK prompt_result cannot carry promptId. Emit a host-only
        // identity frame from the observation tap: ring-append + client
        // enqueue happen BEFORE the observed SDK bytes, so a wrapper that
        // reattached after a web restart settles the original submitter.
        transport.emitHostFrame({
          type: "host_prompt_identity",
          id,
          promptId: meta.promptId,
          ...(meta.streamingBehavior ? { streamingBehavior: meta.streamingBehavior } : {}),
        });
      }
      applyWaitTimingEvent({ kind: "prompt_settled", hasOpenPrompts: promptMeta.size > 0 });
      emitSessionInfo();
      return;
    }

    if (type === "agent_end" || type === "session_settled" || type === "session_renamed"
      || type === "auto_compaction_start" || type === "auto_compaction_end") {
      if (type === "agent_end" || type === "session_settled") {
        activePartial = undefined;
        // Smart TODO v2: the run that consumed an answer (or start) has
        // settled — flush the queued async state-change broadcasts.
        flushAsyncStateChanges();
        // Auto-drain an acked Smart TODO completion payload at this host
        // boundary (once, deduped durably by completionId).
        void drainSmartTodoCompletionSerialized().catch(() => {});
      }
      emitSessionInfo();
      return;
    }

    if (type === "response") {
      const response = frame as OutboundResponse;
      // abort_and_restore_queue: the SDK withdrew the queued user input
      // before aborting. Withdraw each restored admission through the
      // SAME plugin path as remove_queued_message (queueId == plugin
      // input eventId), so queued input records do not go stale when
      // the queue is restored instead of removed. Identity comes from
      // the SDK's queueId when present; a queueId-less entry (older
      // SDK / fitted response) falls back to FIFO text+kind matching
      // against host admissions, and unmatched entries are left alone
      // rather than guessed at.
      if (response.command === "abort_and_restore_queue" && typeof response.id === "string" && response.success === true) {
        const data = response.data && typeof response.data === "object" ? response.data as Record<string, unknown> : undefined;
        const queues: Array<{ entries: unknown; kind: "steer" | "follow_up"; queue: "steering" | "followUp" }> = [
          { entries: data?.steering, kind: "steer", queue: "steering" },
          { entries: data?.followUp, kind: "follow_up", queue: "followUp" },
        ];
        for (const { entries, kind, queue } of queues) {
          if (!Array.isArray(entries)) continue;
          for (const entry of entries) {
            if (!entry || typeof entry !== "object") continue;
            const e = entry as Record<string, unknown>;
            const text = typeof e.text === "string" ? e.text : "";
            let queueId = typeof e.queueId === "string" && e.queueId ? e.queueId : undefined;
            let admissionKey: string | undefined;
            for (const [key, admission] of queuedAdmissions) {
              if (queueId && admission.queueId === queueId) { admissionKey = key; break; }
              if (!queueId && admission.kind === kind && admission.message === text) { queueId = admission.queueId; admissionKey = key; break; }
            }
            if (admissionKey !== undefined) queuedAdmissions.delete(admissionKey);
            if (queueId) void executeSlashCommand(`/smart-todo withdraw ${queueId}`).catch(() => {});
            const restorable: Record<string, unknown> = { ...(queueId ? { queueId } : {}), message: text, queue };
            if (Array.isArray(e.images)) restorable.images = e.images;
            else if (e.imagesDropped === true) restorable.imagesDropped = true;
            if (e.richText !== undefined) restorable.richText = e.richText;
            transport.emitHostFrame({ type: "queued_message_status", kind, status: "restored", message: text, ...(queueId ? { queueId } : {}), restorable });
          }
        }
      }
      // Queue edits resolve here, from the SDK's own response only
      // (BLOCKER 17): one response, actual removal, restorable
      // attachments from the SDK result. The host admission is
      // dropped only when the SDK proves it removed the message; a
      // not_found / failed edit leaves the admission (and the
      // plugin's queued input) intact. Promotion keeps the
      // admission: the message still exists, now on steering.
      if ((response.command === "remove_queued_message" || response.command === "promote_queued_message")
        && typeof response.id === "string") {
        const pending = pendingQueueEdits.get(response.id);
        if (pending) {
          pendingQueueEdits.delete(response.id);
          const data = response.data && typeof response.data === "object" ? response.data as Record<string, unknown> : undefined;
          const kind = pending.queue === "steering" ? "steer" : "follow_up";
          if (response.success === true && pending.kind === "remove_queued_message" && data?.removed === true) {
            if (pending.admissionKey !== undefined) queuedAdmissions.delete(pending.admissionKey);
            // Invoke the plugin's withdrawal reducer for the exact
            // admission (queueId == plugin input eventId), so the
            // queued input is withdrawn and control recomputed —
            // never left queued by a host-only removal (BLOCKER 17).
            if (pending.queueId) void executeSlashCommand(`/smart-todo withdraw ${pending.queueId}`).catch(() => {});
            const restorable: Record<string, unknown> = { ...(pending.queueId ? { queueId: pending.queueId } : {}), message: typeof data.text === "string" && data.text ? data.text : pending.message, queue: pending.queue };
            if (Array.isArray(data.images)) restorable.images = data.images;
            else if (data.imagesDropped === true) restorable.imagesDropped = true;
            if (data.richText !== undefined) restorable.richText = data.richText;
            transport.emitHostFrame({ type: "queued_message_status", kind, status: "removed", message: restorable.message, ...(pending.queueId ? { queueId: pending.queueId } : {}), restorable });
          } else if (response.success === true && pending.kind === "promote_queued_message" && data?.promoted === true) {
            transport.emitHostFrame({ type: "queued_message_status", kind: "follow_up", status: "promoted", message: pending.message, ...(pending.queueId ? { queueId: pending.queueId } : {}) });
          } else {
            transport.emitHostFrame({ type: "queued_message_status", kind, status: response.success === true ? "not_found" : "failed", message: pending.message, ...(pending.queueId ? { queueId: pending.queueId } : {}), ...(response.success !== true && typeof response.error === "string" ? { error: response.error } : {}) });
          }
        }
      }
      // #212: steer / follow_up admissions resolve here. Broadcast the
      // queue receipt so the optimistic client message flips sending ->
      // queued (or failed) even if the queue_update frame is lost.
      if ((response.command === "steer" || response.command === "follow_up")
        && typeof response.id === "string") {
        const admission = queuedAdmissions.get(response.id);
        if (admission) {
          // Retain the admission after the SDK response (BLOCKER 17):
          // removal by queueId must still find it. It is dropped on
          // removal, or when a failed admission never entered the queue.
          if (response.success !== true) queuedAdmissions.delete(response.id);
          transport.emitHostFrame({
            type: "queued_message_status",
            kind: admission.kind,
            status: response.success === true ? "queued" : "failed",
            queueId: admission.queueId,
            message: admission.message,
            ...(admission.clientId ? { clientId: admission.clientId } : {}),
            ...(admission.promptId ? { promptId: admission.promptId } : {}),
            ...(response.success !== true && typeof response.error === "string" ? { error: response.error } : {}),
          });
        }
      }
      const promptId = (response.command === "prompt" || response.command === "abort_and_prompt")
        && typeof response.id === "string" ? response.id : undefined;
      if (promptId !== undefined) {
        if (response.success === true) {
          // Prompt admitted: surface the transient session in history now.
          emitSessionInfo();
          const meta = promptMeta.get(promptId);
          if (meta && !meta.streamingBehavior) {
            void maybeAutoGenerateTitle(meta.message, meta.locale);
          }
          // Local extension outcome (rpc-mode.ts:1875 agentInvoked:false) never
          // emits prompt_result — release the admission or the bash/idle guards
          // stay busy forever. Normal admissions carry no data; keep those open
          // until prompt_result (queued turns settle later). A local outcome
          // admitted no turn: settle the wait timing instead of stamping it.
          if (response.data !== null && typeof response.data === "object"
            && "agentInvoked" in response.data && response.data.agentInvoked === false) {
            promptMeta.delete(promptId);
            applyWaitTimingEvent({ kind: "prompt_settled", hasOpenPrompts: promptMeta.size > 0 });
            transport.releasePrompt(promptId);
          } else {
            applyWaitTimingEvent({ kind: "prompt_admitted" });
          }
        } else {
          // Admission error: the SDK discards the ticket, no prompt_result follows.
          transport.releasePrompt(promptId);
        }
      }
      return;
    }
  }

  /** #175: emit the buffered idle recap; false when none is held. */
  function deliverBufferedRecap(): boolean {
    if (disposed) return false;
    const text = recap.bufferedRecap();
    if (text === undefined) return false;
    const reports = recap.bufferedReports();
    const turn = recap.bufferedTurn();
    const frame: HostRecapFrame = {
      type: "recap",
      text,
      sessionId: session.sessionId,
      ...(reports && reports.length > 0 ? { reports } : {}),
      ...(turn !== undefined ? { turn } : {}),
    };
    transport.emitHostFrame(frame);
    return true;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    unsubscribeDelivery?.();
    recap.dispose();
    subagents.dispose();
    subagentHistory.clear();
    promptMeta.clear();
    queuedAdmissions.clear();
    pendingQueueEdits.clear();
    waitToolStarts.clear();
    waitOrphans.clear();
    pendingAsyncStateChanges.clear();
  }

  return {
    handleInboundFrame,
    handleOutboundFrame,
    handleOutboundType,
    emitSessionInfo,
    hasLiveSubagents: () => subagents.getSubagents().length > 0,
    hasPendingRecap: () => recap.pending(),
    captureHistoryBoundary: () => captureDurableJournalBoundary(session, sessionManager, () => transport.currentSeq()),
    pendingPromptIdentities: () => [...promptMeta.entries()]
      .filter((entry): entry is [string, PromptMeta & { promptId: string }] => typeof entry[1].promptId === "string" && entry[1].promptId.length > 0)
      .map(([id, meta]) => ({
        id,
        promptId: meta.promptId,
        ...(meta.streamingBehavior ? { streamingBehavior: meta.streamingBehavior } : {}),
      })),
    deliverBufferedRecap,
    extensionsReady,
    dispose,
  };
}
