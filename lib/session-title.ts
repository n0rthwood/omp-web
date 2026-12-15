import { generateSessionTitle as generateOmpSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { isLowSignalTitleInput } from "@oh-my-pi/pi-coding-agent/tiny/text";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSessionLike } from "./omp-types";
import type { Locale } from "./i18n/types";

const MAX_TITLE_LENGTH = 150;

export interface GeneratedSessionTitle {
  title: string;
}

/**
 * Shared title system prompt (#81), one variant per UI locale. Both the
 * automatic after-message path and the manual "Generate title" button
 * generate through {@link generateSessionTitle} with this prompt, and the
 * same text is installed via `setTitleSystemPrompt` when a locale is learned
 * so SDK replan/drift retitling follows the UI locale instead of reverting
 * to the SDK's default English prompt. The decline form matches the SDK's
 * appended marker instruction exactly.
 */
const TITLE_PROMPT_ZH_CN = [
  "用简体中文写一句概括任务目标的标题,长度控制在约40个汉字以内(硬上限 80 个字符、12 个词),能短则短。",
  "标题要点明任务要达成的目标或结果,不要照抄或轻微改写用户原话。",
  "输入可能是一条用户消息,也可能是一段包含多轮用户与助手对话的片段;要概括整个对话呈现的目标,目标随对话演变时以最新进展为准,不要只看第一轮。",
  "人名、产品名、代码标识符等专有名词和技术术语必须逐字保留原文,不要翻译或改写。",
  "不要在标题里加入 GitHub issue 编号或圆括号标注,这部分由系统另行添加。",
  "如果没有具体任务(只是打招呼或闲聊),回答 \u003ctitle\u003enone\u003c/title\u003e。",
].join("\n");

const TITLE_PROMPT_EN = [
  "Write one short title in English that captures the goal of the task, about 3 to 7 words (hard cap: 80 characters, 12 words); shorter is better.",
  "The title must name the goal or outcome to achieve; do not copy or lightly paraphrase the user's own words.",
  "The input may be a single user message or a conversation excerpt with several user and assistant turns; summarize the goal the whole conversation shows, weighting the latest turns when the goal evolved, and do not title from the first turn alone.",
  "Preserve proper names, product names, code identifiers and technical terms verbatim; do not translate or rewrite them.",
  "Do not add GitHub issue numbers or parenthetical annotations to the title; the system adds those separately.",
  "If there is no concrete task (a greeting or small talk only), reply \u003ctitle\u003enone\u003c/title\u003e.",
].join("\n");

/** The SDK's appended marker instruction tells the model to answer <title>none</title> for no-task; treat that literal as a decline. */
export function isDeclinedTitle(title: string): boolean {
  return title.toLowerCase() === "none";
}

/** Coerce an untrusted locale value (wire/body field from an old or new
 *  client) to a supported UI locale. Anything Chinese-flavoured maps to
 *  zh-CN; everything else, including missing/garbage values, defaults to en. */
export function normalizeTitleLocale(value: unknown): Locale {
  if (typeof value !== "string") return "en";
  const lower = value.trim().toLowerCase();
  return lower === "zh" || lower.startsWith("zh-") || lower.startsWith("zh_") ? "zh-CN" : "en";
}

/** The shared locale-aware title system prompt (#81). */
export function sessionTitleSystemPrompt(locale: unknown): string {
  return normalizeTitleLocale(locale) === "zh-CN" ? TITLE_PROMPT_ZH_CN : TITLE_PROMPT_EN;
}

/** Install the shared prompt on the session so SDK-internal retitling
 *  (replan refresh, drift refresh, `/rename`) uses the UI locale instead of
 *  the SDK's default English prompt. Best-effort: the seam is optional on
 *  the structural session view and older sessions may lack it. */
export function applyTitleLocale(session: AgentSessionLike, locale: unknown): void {
  try {
    session.setTitleSystemPrompt?.(sessionTitleSystemPrompt(locale));
  } catch { /* title prompt is a nicety; never fail a turn over it */ }
}

/**
 * Registered extension slash-command names visible to a session (e.g. from
 * `AgentSessionLike.extensionRunner.getRegisteredCommands()`), kept as a
 * plain set so {@link shouldAutoGenerateTitle} stays pure and unit-testable
 * without an `AgentSessionLike` fixture.
 */
export interface AutoTitleGateInput {
  /** The literal text of the first real user submission. */
  message: string;
  /**
   * True once the session already carries a name, from either "user" or
   * "auto" source. The SDK gate skips re-titling on this alone
   * (agent-session.ts:6370); the web auto path mirrors it — only an unnamed
   * session is eligible. The manual "Generate title" button bypasses this
   * gate entirely to force-regenerate.
   */
  hasSessionName: boolean;
  /**
   * `$env.PI_NO_TITLE` in the SDK gate; omp-web runs AgentSessions
   * in-process, so `process.env.PI_NO_TITLE` is the same value.
   */
  piNoTitle: string | undefined;
  /** Extension-registered slash-command names visible to the session. */
  extensionCommandNames: ReadonlySet<string>;
}

/**
 * Mirrors the SDK's local-extension-command check
 * (agent-session.ts:6364-6369): a `/name` or `/name arg…` submission whose
 * `name` resolves to a registered extension command is a command
 * invocation, not a task description, and must never drive a title.
 */
function isLocalExtensionCommand(message: string, commandNames: ReadonlySet<string>): boolean {
  if (!message.startsWith("/")) return false;
  const space = message.indexOf(" ");
  const name = space === -1 ? message.slice(1) : message.slice(1, space);
  return name.length > 0 && commandNames.has(name);
}

/**
 * Whether a browser session's first real user message should trigger
 * automatic title generation (issue #20). Mirrors
 * `AgentSession.maybeStartTitleGeneration`'s skip gates
 * (agent-session.ts:6363-6372) so the web trigger matches CLI/TUI: skip a
 * local extension command, a session that already has a name, `PI_NO_TITLE`,
 * and low-signal openers (greetings, acks, bare numbers — the SDK's own
 * {@link isLowSignalTitleInput}).
 *
 * Pure and side-effect free. A passing gate only means "eligible to
 * generate" — the caller still must not force-overwrite: re-check
 * `hasSessionName` after generation completes, since a concurrent manual
 * click (or a second call racing this one) may have named the session while
 * generation was in flight.
 */
export function shouldAutoGenerateTitle(input: AutoTitleGateInput): boolean {
  if (input.hasSessionName) return false;
  if (input.piNoTitle) return false;
  if (isLocalExtensionCommand(input.message, input.extensionCommandNames)) return false;
  if (isLowSignalTitleInput(input.message)) return false;
  return true;
}

/** Plain text of a session message, ignoring images and tool blocks. */
function messageText(message: AgentMessage): string {
  const content = (message as { content: unknown }).content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } =>
      typeof block === "object" && block !== null && (block as { type?: string }).type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/** First user turn on the session's current branch. */
export function findFirstUserMessage(messages: readonly AgentMessage[]): string | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = messageText(message);
    if (text) return text;
  }
  return undefined;
}

/**
 * Text to base a session title on: the first user turn, or — after a full
 * compaction replaced the history — the compaction summary (upstream #381).
 */
export function findFirstTitleSource(messages: readonly AgentMessage[]): string | undefined {
  const userText = findFirstUserMessage(messages);
  if (userText) return userText;
  const summary = (messages as ReadonlyArray<{ role?: string; summary?: unknown }>)
    .find((m) => m.role === "compactionSummary" && typeof m.summary === "string")
    ?.summary as string | undefined;
  return summary?.trim() ? summary : undefined;
}

/** One user/assistant turn selected as title context (#81). */
export interface TitleConversationTurn {
  role: "user" | "assistant";
  text: string;
}

/** Manual title context shape (#81): the last three user prompts and the
 *  last three assistant feedback messages. */
export const MANUAL_TITLE_TURN_LIMITS = { user: 3, assistant: 3 } as const;

/** Per-turn cap when formatting manual title context, so one pasted wall of
 *  text cannot blow the tiny title model's context. */
const MAX_MANUAL_TITLE_TURN_CHARS = 2000;

/**
 * Select the conversation turns that describe what a session is about now:
 * the most recent user and assistant messages (3 + 3 by default), returned
 * in chronological order. Only text blocks contribute (thinking, tool
 * calls/results and images never do, via {@link messageText}); assistant
 * turns that ended in error/abort are excluded too, since their text is
 * interrupted output rather than feedback. Fewer turns come back when the
 * history has fewer.
 */
export function selectTitleConversation(
  messages: readonly AgentMessage[],
  limits: { user?: number; assistant?: number } = {},
): TitleConversationTurn[] {
  const maxUser = limits.user ?? MANUAL_TITLE_TURN_LIMITS.user;
  const maxAssistant = limits.assistant ?? MANUAL_TITLE_TURN_LIMITS.assistant;
  interface IndexedTurn { index: number; role: "user" | "assistant"; text: string }
  const entries: IndexedTurn[] = [];
  messages.forEach((message, index) => {
    if (message.role !== "user" && message.role !== "assistant") return;
    if (message.role === "assistant" && "stopReason" in message) {
      if (message.stopReason === "error" || message.stopReason === "aborted") return;
    }
    const text = messageText(message);
    if (text) entries.push({ index, role: message.role, text });
  });
  const keptIndexes: number[] = [];
  const keepLast = (role: "user" | "assistant", max: number) => {
    if (max > 0) {
      for (const entry of entries.filter((e) => e.role === role).slice(-max)) keptIndexes.push(entry.index);
    }
  };
  keepLast("user", maxUser);
  keepLast("assistant", maxAssistant);
  return entries
    .filter((e) => keptIndexes.includes(e.index))
    .map((e) => ({ role: e.role, text: e.text }));
}

/**
 * Title source for the manual "Generate title" button (#81): the last 3 user
 * prompts + last 3 assistant feedback messages, formatted as a chat envelope
 * the title model reads as a multi-turn conversation (the same envelope the
 * SDK's replan titling builds, so its preprocessing passes it through
 * untouched). A lone user turn stays plain text, preserving the historical
 * single-message behaviour. Falls back to {@link findFirstTitleSource} (the
 * compaction summary) when no usable turn remains.
 */
export function buildManualTitleSource(messages: readonly AgentMessage[]): string | undefined {
  const turns = selectTitleConversation(messages);
  if (turns.length === 0) return findFirstTitleSource(messages);
  if (turns.length === 1 && turns[0].role === "user") return turns[0].text;
  const body = turns
    .map((turn) => `\u003c${turn.role}\u003e\n${turn.text.slice(0, MAX_MANUAL_TITLE_TURN_CHARS).trimEnd()}\n\u003c/${turn.role}\u003e`)
    .join("\n\n");
  return `\u003cchat\u003e\n${body}\n\u003c/chat\u003e`;
}

/** Dedupe key for {@link mergeTitleMessages}: role + timestamp + text. */
function titleMessageMergeKey(message: AgentMessage): string {
  const timestamp = "timestamp" in message ? String(message.timestamp ?? "") : "";
  const summary = "summary" in message && typeof message.summary === "string" ? message.summary : "";
  return `${message.role}|${timestamp}|${summary || messageText(message)}`;
}

/**
 * Merge journal-derived branch messages with the live agent state (#81).
 * `buildSessionContext()` only sees journal entries, which the SDK appends
 * on a queued persistence microtask, so the newest exchange can exist in
 * `agent.state.messages` before it is durable — sourcing from either list
 * alone can title from a stale prefix. The merge keeps durable (branch)
 * order first, then appends live-only messages in live order (the
 * unflushed tail), deduplicating by role + timestamp + text. Legitimate
 * repeats carrying the same millisecond collapse; harmless at title
 * context's last-3+3 scale.
 */
export function mergeTitleMessages(
  durable: readonly AgentMessage[],
  live: readonly AgentMessage[],
): AgentMessage[] {
  if (durable.length === 0) return [...live];
  if (live.length === 0) return [...durable];
  const seen = new Set();
  const merged: AgentMessage[] = [];
  for (const message of [...durable, ...live]) {
    const key = titleMessageMergeKey(message);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(message);
  }
  return merged;
}

/** Deterministically prepends a "(#12 · rel #10, #7)" issue annotation block, extracted from `sourceText`, to the front of `title`. */
export function prependIssueAnnotationPrefix(title: string, sourceText: string): string {
  const base = truncateTitle(title);
  if (!base) return "";
  const related = new Set<string>();
  const relatedPattern = /\b(?:rel|related)\b(?:\s+[\p{L}\p{N}_-]+){0,3}?\s*#(\d+)/giu;
  let relatedMatch: RegExpExecArray | null = relatedPattern.exec(sourceText);
  while (relatedMatch) {
    related.add(relatedMatch[1]);
    relatedMatch = relatedPattern.exec(sourceText);
  }

  const seen = new Set<string>();
  const main: string[] = [];
  const relatedOrdered: string[] = [];
  const issuePattern = /#(\d+)/g;
  let issueMatch: RegExpExecArray | null = issuePattern.exec(sourceText);
  while (issueMatch) {
    const issue = issueMatch[1];
    if (seen.has(issue)) {
      issueMatch = issuePattern.exec(sourceText);
      continue;
    }
    seen.add(issue);
    if (related.has(issue)) relatedOrdered.push(issue);
    else main.push(issue);
    issueMatch = issuePattern.exec(sourceText);
  }

  const parts: string[] = [];
  if (main.length > 0) parts.push(main.map((issue) => `#${issue}`).join(" · "));
  if (relatedOrdered.length > 0) parts.push(`rel ${relatedOrdered.map((issue) => `#${issue}`).join(", ")}`);
  return parts.length === 0 ? base : truncateTitle(`(${parts.join(" · ")}) ${base}`);
}

/** Deterministic last-resort title from the user's own words: first non-empty
 *  line of the prompt (chat-envelope scaffold lines skipped), whitespace-
 *  collapsed, capped at 60 characters, issue annotation prepended. Empty
 *  string when the source has no letters/numbers. */
export function fallbackTitle(sourceText: string): string {
  const line = sourceText.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/^\u003c\/?(chat|user|assistant)\u003e$/.test(l)) ?? "";
  const collapsed = line.replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(collapsed)) return "";
  const chars = Array.from(collapsed);
  const capped = chars.length > 60 ? chars.slice(0, 60).join("").trimEnd() + "…" : collapsed;
  return prependIssueAnnotationPrefix(capped, sourceText);
}

export function truncateTitle(value: string): string {
  const trimmed = value.replace(/\s+/g, " ").trim();
  const characters = Array.from(trimmed);
  return characters.length > MAX_TITLE_LENGTH
    ? characters.slice(0, MAX_TITLE_LENGTH).join("").trim()
    : trimmed;
}

/**
 * Name a session using omp's own title generator.
 *
 * omp titles sessions with the `tiny` → `commit` → `smol` role chain (or the
 * configured local tiny model), so a title generated from the browser costs the
 * same as one generated in the TUI and never burns the session's primary model.
 * Returns `null` when omp declines to title — greetings and other low-signal
 * first messages are deliberately left unnamed until the next real turn.
 *
 * @param overrideMessage - The exact text to title from, bypassing the
 *   session-history lookup below. The auto-title trigger (issue #20) passes
 *   the literal message that just made {@link shouldAutoGenerateTitle} pass —
 *   mirroring the SDK, which titles from the current submission, not a
 *   history-derived turn. Without it (the manual "Generate title" button's
 *   usage), the title sources from {@link buildManualTitleSource}: the last
 *   3 user prompts + last 3 assistant feedback messages.
 * @param locale - UI locale learned from the browser (#81). When given, the
 *   shared prompt for that locale is used AND installed on the session via
 *   `setTitleSystemPrompt`, so SDK-internal retitling follows it too. When
 *   omitted (old clients), the English prompt is used without touching the
 *   session's title prompt.
 */
export async function generateSessionTitle(
  session: AgentSessionLike,
  overrideMessage?: string,
  locale?: unknown,
): Promise<GeneratedSessionTitle | null> {
  const firstMessage = overrideMessage
    ?? buildManualTitleSource(session.sessionManager.buildSessionContext().messages);
  if (locale !== undefined) applyTitleLocale(session, locale);
  if (!firstMessage) {
    throw new Error("The session has no user messages to name");
  }

  // omp's generator owns model choice (tiny → commit → smol, retry fallbacks,
  // local-tiny worker), transient retries and title normalization. omp-web only
  // supplies the human-only prompt and prepends the issue annotation itself.
  const title = prependIssueAnnotationPrefix(
    await generateOmpSessionTitle(
      firstMessage,
      session.modelRegistry as never,
      session.settings,
      session.sessionId,
      session.model as never,
      undefined,
      sessionTitleSystemPrompt(locale),
    ) ?? "",
    firstMessage,
  );
  if (!title) return null;

  const cleaned = truncateTitle(title);
  if (isDeclinedTitle(cleaned)) return null;
  if (!/[\p{L}\p{N}]/u.test(cleaned)) {
    throw new Error("The model did not return a usable session title");
  }
  return { title: cleaned };
}
