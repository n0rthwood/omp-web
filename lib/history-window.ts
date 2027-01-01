// Journal-backed chat window helpers (issue #99).
//
// Pure client-side logic for the windowed history UI: the localStorage cache
// (machine/user/session scoped, anchor-versioned, byte-bounded), the
// journal/live reconciliation keyed by entry id / content (wire messageIds
// are process-scoped, never journal entry ids), and the
// reuse/delta/replace refresh decision. No React, no fs: the hook composes
// these with the bounded tail/before/after routes.

import type { AgentMessage } from "./types";
import type { HistoryPage, JournalAnchor } from "./session-history";
import { machineStorageKey } from "./api-path";

/** Initial durable window: the most recent 60 messages (owner decision; 3+ user+assistant exchanges even with tool calls interleaved). */
export const INITIAL_HISTORY_WINDOW = 60;
/** One explicit "Load earlier" click prepends 60 messages (owner decision). */
export const EARLIER_PAGE_SIZE = 60;

export const HISTORY_CACHE_VERSION = 2;
const CACHE_PREFIX = "omp-web:history-window:v2:";
/** One session's cached window may not exceed ~4MB of serialized JSON. */
const MAX_CACHE_ENTRY_CHARS = 4_000_000;
/** All cached windows together stay under ~16MB; oldest evicted first. */
const MAX_CACHE_TOTAL_CHARS = 16_000_000;
const ANONYMOUS_USER = "__anonymous";

/** The durable journal window a session renders (live tail excluded). */
export interface HistoryWindowSnapshot {
  messages: AgentMessage[];
  entryIds: string[];
  anchor: JournalAnchor;
  hasEarlier: boolean;
  headEntryId: string | null;
  leafId: string | null;
}

interface CacheRecord extends HistoryWindowSnapshot {
  v: number;
  updatedAt: number;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export function historyCacheKey(user: string | null, sessionId: string, machineId?: string): string {
  const userScope = user ? encodeURIComponent(user) : ANONYMOUS_USER;
  return machineStorageKey(`${CACHE_PREFIX}${userScope}:${encodeURIComponent(sessionId)}`, machineId);
}

function isJournalAnchor(value: unknown): value is JournalAnchor {
  if (!value || typeof value !== "object") return false;
  const anchor = value as Record<string, unknown>;
  return (anchor.lastEntryId === null || typeof anchor.lastEntryId === "string")
    && (anchor.leafId === null || typeof anchor.leafId === "string")
    && typeof anchor.entryCount === "number"
    && typeof anchor.sizeBytes === "number"
    && typeof anchor.mtimeMs === "number";
}

function parseRecord(raw: string | null): CacheRecord | null {
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as CacheRecord;
    if (!record || record.v !== HISTORY_CACHE_VERSION) return null;
    if (!Array.isArray(record.messages) || !Array.isArray(record.entryIds)) return null;
    if (record.messages.length !== record.entryIds.length) return null;
    if (!isJournalAnchor(record.anchor)) return null;
    if (typeof record.hasEarlier !== "boolean") return null;
    if (record.headEntryId !== null && typeof record.headEntryId !== "string") return null;
    if (record.leafId !== null && typeof record.leafId !== "string") return null;
    if (typeof record.updatedAt !== "number") return null;
    return record;
  } catch {
    return null;
  }
}

/** Synchronous cache bootstrap: the cached window renders before any fetch. */
export function readHistoryCache(
  storage: StorageLike | null | undefined,
  user: string | null,
  sessionId: string,
  machineId?: string,
): HistoryWindowSnapshot | null {
  if (!storage) return null;
  try {
    const record = parseRecord(storage.getItem(historyCacheKey(user, sessionId, machineId)));
    if (!record) return null;
    return {
      messages: record.messages,
      entryIds: record.entryIds,
      anchor: record.anchor,
      hasEarlier: record.hasEarlier,
      headEntryId: record.headEntryId,
      leafId: record.leafId,
    };
  } catch {
    return null;
  }
}

/**
 * Persist the durable window. Entries over the per-session cap are dropped
 * (never truncated mid-message); the total budget evicts oldest records.
 * Quota/serialization failures are silent — the cache is an optimization.
 */
export function writeHistoryCache(
  storage: StorageLike | null | undefined,
  user: string | null,
  sessionId: string,
  snapshot: HistoryWindowSnapshot,
  machineId?: string,
): void {
  if (!storage) return;
  const key = historyCacheKey(user, sessionId, machineId);
  try {
    if (snapshot.messages.length === 0) {
      storage.removeItem(key);
      return;
    }
    const record: CacheRecord = { ...snapshot, v: HISTORY_CACHE_VERSION, updatedAt: Date.now() };
    const raw = JSON.stringify(record);
    if (raw.length > MAX_CACHE_ENTRY_CHARS) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, raw);
    evictOverBudget(storage, machineId);
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      // Storage unavailable: nothing to clean up.
    }
  }
}

export function clearHistoryCache(
  storage: StorageLike | null | undefined,
  user: string | null,
  sessionId: string,
  machineId?: string,
): void {
  if (!storage) return;
  try {
    storage.removeItem(historyCacheKey(user, sessionId, machineId));
  } catch {
    // Ignore.
  }
}

function evictOverBudget(storage: StorageLike, machineId?: string): void {
  const prefix = machineStorageKey(CACHE_PREFIX, machineId);
  const entries: Array<{ key: string; updatedAt: number; chars: number }> = [];
  let total = 0;
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key || !key.startsWith(prefix)) continue;
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const record = parseRecord(raw);
    entries.push({ key, updatedAt: record?.updatedAt ?? 0, chars: raw.length });
    total += raw.length;
  }
  if (total <= MAX_CACHE_TOTAL_CHARS) return;
  entries.sort((left, right) => left.updatedAt - right.updatedAt);
  for (const entry of entries) {
    if (total <= MAX_CACHE_TOTAL_CHARS) break;
    try {
      storage.removeItem(entry.key);
      total -= entry.chars;
    } catch {
      // Keep trying the rest.
    }
  }
}

/** Exact anchor identity: all five version fields (mtime/size/count/leaf/id). */
export function sameAnchor(left: JournalAnchor | null | undefined, right: JournalAnchor | null | undefined): boolean {
  if (!left || !right) return false;
  return left.lastEntryId === right.lastEntryId
    && left.leafId === right.leafId
    && left.entryCount === right.entryCount
    && left.sizeBytes === right.sizeBytes
    && left.mtimeMs === right.mtimeMs;
}

/**
 * True when `fresh` could be a pure append past `cached` (#124): the journal
 * grew (entryCount and sizeBytes non-decreasing, not identical). The active
 * leafId advances on EVERY append, so it is NOT a branch-identity signal —
 * continuity is validated by the delta walk, which falls back to replace
 * when the cached cursor no longer sits on the fresh active branch.
 */
export function anchorIsAppend(cached: JournalAnchor, fresh: JournalAnchor): boolean {
  if (cached.entryCount === 0 || cached.lastEntryId === null) return false;
  return fresh.entryCount >= cached.entryCount
    && fresh.sizeBytes >= cached.sizeBytes
    && !sameAnchor(cached, fresh);
}

export type WindowRefreshDecision = "reuse" | "delta" | "replace";

/**
 * How a bounded tail response relates to the window already on screen:
 * unchanged anchor → keep every cached page; grown journal → fetch only the
 * delta after the cached last durable entry (the walk validates branch
 * continuity); anything else (cold start, rewrite, shrink) → replace with
 * the fresh tail.
 */
export function decideWindowRefresh(
  cachedAnchor: JournalAnchor | null,
  cachedEntryCount: number,
  freshPage: HistoryPage | null | undefined,
): WindowRefreshDecision {
  if (!freshPage) return "replace";
  if (!cachedAnchor || cachedEntryCount === 0) return "replace";
  if (sameAnchor(cachedAnchor, freshPage.anchor)) return "reuse";
  if (anchorIsAppend(cachedAnchor, freshPage.anchor)) return "delta";
  return "replace";
}

/**
 * Content identity for journal/live reconciliation. Wire messageIds are
 * process-scoped (never journal entry ids), and deferred reads replace
 * thinking/image bodies with placeholders — so identity uses only the
 * non-deferred substance of a message, per role.
 */
export function messageContentKey(message: Partial<AgentMessage>): string {
  const msg = message as Record<string, unknown>;
  const role = typeof msg.role === "string" ? msg.role : "";
  if (role === "toolResult") {
    return JSON.stringify(["toolResult", msg.toolCallId ?? null, msg.isError ?? false]);
  }
  if (role === "bashExecution") {
    return JSON.stringify(["bashExecution", msg.command ?? "", msg.excludeFromContext ?? false]);
  }
  if (role === "assistant") {
    const blocks = Array.isArray(msg.content)
      ? (msg.content as Array<Record<string, unknown>>)
        .filter((block) => block && (block.type === "text" || block.type === "toolCall"))
        .map((block) => block.type === "text"
          ? ["text", block.text ?? ""]
          : ["toolCall", block.id ?? null, block.name ?? "", block.arguments ?? null])
      : [];
    return JSON.stringify(["assistant", msg.timestamp ?? null, blocks]);
  }
  return JSON.stringify([role, msg.content ?? null, msg.customType ?? null]);
}

/**
 * Append a delta page, skipping entries already present (idempotent). The
 * server guarantees entryIds parallel to messages; a malformed delta (missing
 * id or length mismatch) returns null so the caller falls back to a fresh
 * bounded tail instead of silently misaligning the window.
 */
export function mergeDurableWindow(
  prevMessages: AgentMessage[],
  prevEntryIds: string[],
  deltaMessages: AgentMessage[],
  deltaEntryIds: string[],
): { messages: AgentMessage[]; entryIds: string[] } | null {
  if (deltaMessages.length !== deltaEntryIds.length) return null;
  const known = new Set(prevEntryIds);
  const messages = [...prevMessages];
  const entryIds = [...prevEntryIds];
  for (let index = 0; index < deltaMessages.length; index += 1) {
    const id = deltaEntryIds[index];
    if (typeof id !== "string") return null;
    if (known.has(id)) continue;
    messages.push(deltaMessages[index]);
    entryIds.push(id);
    known.add(id);
  }
  return { messages, entryIds };
}

/**
 * Continuity gate for a delta walk (#124). readSessionHistory answers an
 * unknown `after` cursor — rewritten away, off the fresh active branch, or a
 * non-rendering journal record — with the TAIL window, not the strict-after
 * slice. The walk therefore starts ONE RENDERED ENTRY BEFORE the window tail
 * and requires exactly that one entry of overlap: the batch must begin with
 * the old tail id. Anything else means the walk relocated and the caller must
 * replace, never append a wrong-branch delta. The overlapping entry is
 * already durable, so mergeDurableWindow skips it (idempotent).
 */
export function deltaContinuesWindow(
  batchMessages: AgentMessage[],
  batchEntryIds: string[],
  previousTailEntryId: string | null,
): boolean {
  if (batchMessages.length !== batchEntryIds.length) return false;
  if (previousTailEntryId === null) return true;
  return batchEntryIds[0] === previousTailEntryId;
}

/**
 * Transcript model (#124): `messages` is the durable journal window followed
 * by the live not-yet-durable tail. Durable identity lives in the PARALLEL
 * entryIds state (parallel to the durable PREFIX, never to live messages),
 * so state alone distinguishes durable from live without per-message tags.
 *
 * A refresh installs the durable window wholesale. Only entries that became
 * durable in THIS refresh (window ids not already in prevEntryIds) retire
 * live copies — an identical older durable entry must never delete a fresh
 * repeated prompt. Live messages are chronological: everything up to and
 * including the LAST promoted live message is now covered by the journal
 * window (even when the bounded tail no longer shows those entries), so the
 * kept live tail is the suffix after it; local command bubbles always drop.
 */
export function applyRefreshedWindow(
  prevMessages: AgentMessage[],
  prevEntryIds: string[],
  windowMessages: AgentMessage[],
  windowEntryIds: string[],
): { messages: AgentMessage[]; entryIds: string[] } {
  const durableCount = Math.min(prevEntryIds.length, prevMessages.length);
  const live = prevMessages.slice(durableCount);
  const known = new Set(prevEntryIds);
  // A deferred durable copy can omit tool-result images even though the live
  // copy still has them. Keep those images on the one durable row while the
  // bounded window retires its live counterpart.
  const liveByKey = new Map<string, AgentMessage[]>();
  for (const message of live) {
    const key = messageContentKey(message);
    const candidates = liveByKey.get(key);
    if (candidates) candidates.push(message);
    else liveByKey.set(key, [message]);
  }
  const messages = windowMessages.map((message, index) => {
    const id = windowEntryIds[index];
    if (typeof id !== "string" || known.has(id)) return message;
    const key = messageContentKey(message);
    const liveMatch = liveByKey.get(key)?.shift();
    return mergeToolResultImages(message, liveMatch);
  });
  // Multiplicity-aware promotion by NEWLY durable entries only: one new
  // durable copy retires exactly one live copy.
  const promotedCounts = new Map<string, number>();
  for (let index = 0; index < messages.length; index += 1) {
    const id = windowEntryIds[index];
    if (typeof id !== "string" || known.has(id)) continue;
    const key = messageContentKey(messages[index]);
    promotedCounts.set(key, (promotedCounts.get(key) ?? 0) + 1);
  }
  let cut = -1;
  for (let index = 0; index < live.length; index += 1) {
    const key = messageContentKey(live[index]);
    const count = promotedCounts.get(key) ?? 0;
    if (count > 0) {
      promotedCounts.set(key, count - 1);
      cut = index;
    }
  }
  const kept = live.slice(cut + 1).filter(
    (message) => !(message.role === "custom" && message.customType === "command"),
  );
  return { messages: [...messages, ...kept], entryIds: [...windowEntryIds] };
}

function mergeToolResultImages(durable: AgentMessage, live: AgentMessage | undefined): AgentMessage {
  if (durable.role !== "toolResult" || live?.role !== "toolResult") return durable;
  const liveImages = live.content.filter((block) => block.type === "image");
  if (liveImages.length === 0) return durable;
  const existing = new Set(
    durable.content
      .filter((block) => block.type === "image")
      .map((block) => JSON.stringify(block)),
  );
  const additions = liveImages.filter((block) => {
    const key = JSON.stringify(block);
    if (existing.has(key)) return false;
    existing.add(key);
    return true;
  });
  return additions.length === 0 ? durable : { ...durable, content: [...durable.content, ...additions] };
}

/**
 * Latest-wins guard (#124, revised #176): true when a refresh response may
 * install. Staleness is decided SOLELY by the request/install sequence —
 * never by journal size. A response whose request sequence is strictly below
 * the request that produced the installed window is superseded and rejected.
 * entryCount is NOT a freshness signal: a legitimate compaction/discard/
 * rewrite shrinks the journal while still answering the newest request
 * (#176), and decideWindowRefresh routes such shrink/rewrite responses to
 * "replace". The installed-anchor argument is intentionally unused (kept so
 * existing call sites keep their signature); do not reintroduce anchor-size
 * heuristics here.
 */
export function refreshMayInstall(
  _installedAnchor: JournalAnchor | null | undefined,
  responseAnchor: JournalAnchor | null | undefined,
  responseRequestSeq: number,
  installedRequestSeq: number,
): boolean {
  if (!responseAnchor) return false;
  // Superseded: a strictly older request's response arrives after a newer
  // request already installed (concurrent unordered responses).
  if (responseRequestSeq < installedRequestSeq) return false;
  return true;
}

/**
 * One logical prompt can emit multiple agent_end events mid-turn (retry,
 * recovery, compaction continuation). SDK 19.8.6 encodes every stopped loop
 * as an `agent_end` flagged isTerminal (session/loop-end-wire.ts): a pause of
 * the open run carries isTerminal:false; only the run's end carries
 * isTerminal:true. Older hosts only carried willContinue:true (#124). Only a
 * terminal agent_end settles the streaming stage and triggers the coalesced
 * completion refresh. Exported decision seam for tests.
 */
export function agentEndContinues(event: { willContinue?: unknown; isTerminal?: unknown }): boolean {
  if (event.isTerminal === false) return true;
  return event.willContinue === true;
}

/**
 * True when an agent_end is a pause whose only possible resume is outside
 * work (a background job, child agent or peer message) — the SDK's live
 * signal that the run is held in the background (#229 E3).
 */
export function agentEndAwaitsAsyncWork(event: { awaitingAsyncWork?: unknown }): boolean {
  return event.awaitingAsyncWork === true;
}

/**
 * Idempotent live upsert (#99 splice race, #124): a message_end whose entry
 * is already durable ANYWHERE in the window replaces the newest durable copy
 * in place instead of appending a duplicate. Live (not-yet-durable) messages
 * are never replaced — an identical older live copy is a distinct message.
 */
export function upsertCompletedMessage(
  messages: AgentMessage[],
  durableCount: number,
  completed: AgentMessage,
): AgentMessage[] {
  const key = messageContentKey(completed);
  const searchTo = Math.min(durableCount, messages.length);
  for (let index = searchTo - 1; index >= 0; index -= 1) {
    if (messageContentKey(messages[index]) === key) {
      if (messages[index] === completed) return messages;
      const next = [...messages];
      next[index] = completed;
      return next;
    }
  }
  return [...messages, completed];
}

/** Per-session single-flight refresh controller contract (#124). */
export interface RefreshCoalescer {
  /** Trigger a refresh; coalesces into one trailing run while in flight. */
  request: (sid: string) => Promise<void>;
}

/**
 * Single-flight, latest-wins refresh coalescer (#124), keyed PER SESSION:
 * at most one run per session id in flight; triggers arriving meanwhile
 * coalesce into exactly ONE trailing run, started after the in-flight run
 * settles (success or failure). Sessions are independent — a trigger for B
 * while A is in flight runs for B, never lost behind A's loop.
 */
export function createRefreshCoalescer(run: (sid: string) => Promise<unknown>): RefreshCoalescer {
  const inFlight = new Set<string>();
  const pending = new Set<string>();
  const request = async (sid: string): Promise<void> => {
    if (inFlight.has(sid)) {
      pending.add(sid);
      return;
    }
    inFlight.add(sid);
    try {
      do {
        pending.delete(sid);
        try {
          await run(sid);
        } catch {
          // The runner owns failure routing (#100); a failed run still
          // releases the flight and honors a coalesced trailing trigger.
        }
      } while (pending.has(sid));
    } finally {
      inFlight.delete(sid);
      pending.delete(sid);
    }
  };
  return { request };
}