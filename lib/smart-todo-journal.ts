// #209: read the newest Smart TODO state straight from a session journal.
//
// The plugin persists its authoritative state as `custom` journal entries
// (`smart-todo-state`, one full snapshot per revision), which the transcript
// window never carries. This reader walks the journal BACKWARD from the tail,
// parsing only `custom` lines, so the newest state costs one tail read no
// matter how long the session is. It works on the file alone: dead and live
// sessions alike, and it never attaches to (or wakes) a session host.
//
// Branch-scoped when the caller names a branch: records carrying a
// branch identity from another branch are skipped (older matching ones
// still win); records with no branch identity stay readable for legacy
// journals. The newest `smart-todo-onboarding` draft is surfaced
// separately, so a draft-only session (no committed state / t0 yet)
// still renders.

import { statSync } from "node:fs";
import { join } from "node:path";
import { open, stat } from "node:fs/promises";
import { basename } from "node:path";
import { readStoreForBranch, smartTodoDir } from "../plugins/smart-todo/src/store";

const STATE = "smart-todo-state";
const SWITCH = "smart-todo-switch";
const SPEND = "smart-todo-spend";
const DISPATCH = "smart-todo-dispatch";
const ONBOARDING = "smart-todo-onboarding";

const CHUNK_BYTES = 1 << 20;
/** Stop looking for a state this far behind the tail. */
const MAX_SCAN_BYTES = 256 << 20;
/** Older state entries visited to date verdicts and recover trimmed ones. */
const MAX_HISTORY_ENTRIES = 160;
const MAX_HISTORY_BYTES = 12 << 20;
const CACHE_ENTRIES = 32;

const CUSTOM_PREFIX = Buffer.from('{"type":"custom",');
const RESET_PREFIX = Buffer.from('{"type":"reset_boundary"');

export interface SmartTodoHistory {
  /** Every distinct verdict seen in the journal (or durable store), newest first. */
  verdicts: unknown[];
  /** Verdicts the newest state no longer holds (projection trim), newest first. */
  earlierVerdicts: unknown[];
  /** Archived (closed-leaf) node counts from the newest state. */
  archived: { completed: number; dropped: number };
  /** Totals: distinct nodes seen across scanned snapshots, distinct verdicts, decisions, requirements. */
  totals: { nodes: number; verdicts: number; decisions: number; requirements: number };
}

export interface SmartTodoJournalSnapshot {
  /** The newest state entry's data, verbatim (untrusted: parse before rendering). Null when there is none or the feature is switched off. */
  state: unknown | null;
  /** The newest onboarding draft's `data.draft`, verbatim (untrusted: parse before rendering). Present even when `state` is null — a draft-only session has no t0 yet. */
  onboarding?: unknown;
  /** Timestamp of that onboarding journal entry. */
  onboardingUpdatedAt?: string;
  /** Timestamp of that journal entry. */
  updatedAt?: string;
  /** Node ids with a dispatched subagent that has not delivered a report yet. */
  running: string[];
  /** verdict id → timestamp of the entry it first appeared in. */
  verdictTimes: Record<string, string>;
  /** Verdicts the newest state no longer holds (the plugin trims them under size pressure), newest first, verbatim. */
  earlierVerdicts: unknown[];
  /** Complete history metadata: all verdicts, archived counts, totals. */
  history: SmartTodoHistory;
}

export function emptyHistory(): SmartTodoHistory {
  return { verdicts: [], earlierVerdicts: [], archived: { completed: 0, dropped: 0 }, totals: { nodes: 0, verdicts: 0, decisions: 0, requirements: 0 } };
}

/** Durable-store history for a session (best effort, non-throwing).
 *  Delegates to the store's branch/goal-scoped reader, which replays
 *  the checkpoint tail over the event log — `snapshot.json` alone is
 *  never trusted (BLOCKER 20). With a branch named, only that
 *  branch's history is returned; unscoped history is never combined
 *  across branches. */
type StoreSnapshotValue = { verdicts?: unknown[]; totals?: { nodes: number; verdicts: number; decisions: number; requirements: number }; archived?: { completed: number; dropped: number }; state?: unknown } | undefined;

// #228 R3: the durable-store replay (readStoreForBranch → a synchronous
// readFileSync of the whole events.jsonl plus a full materialize) can be tens
// of MB on long sessions and blocked the web tier's event loop on every panel
// refetch (the panel debounces ~1s and polls while the session is active).
// Memoize the replay per (session, branch, store dir) for a short window so
// refetches inside the window reuse it, bounding the synchronous replay to
// roughly one per window. The journal itself is still rescanned fresh on every
// refetch, so the panel's current STATE is unaffected; only the best-effort
// store history/totals — and the rare store-ahead state adoption, which
// self-heals on the next journal append — can age by the window.
const STORE_SNAPSHOT_MAX_AGE_MS = 3_000;
const STORE_SNAPSHOT_CACHE_ENTRIES = 64;
// #228 review P1: an entry also carries the store fingerprint it was computed
// against. The replay is reusable inside the window ONLY while the durable
// store has not changed: readNewestSmartTodo detects a store change via the
// same fingerprint and re-scans, and without this check the re-scan would get
// the OLD replay back from this cache and pin it under the NEW fingerprint —
// serving a stale snapshot indefinitely, past the window too.
const storeSnapshotCache = new Map<string, { at: number; storeKey: string; value: StoreSnapshotValue }>();

function readStoreSnapshot(sessionId: string, storeKey: string, branchId?: string): StoreSnapshotValue {
  const base = process.env.SMART_TODO_STORE_DIR?.trim() || undefined;
  const key = `${sessionId}\u0000${branchId ?? ""}\u0000${base ?? ""}`;
  const cached = storeSnapshotCache.get(key);
  if (cached && cached.storeKey === storeKey && Date.now() - cached.at < STORE_SNAPSHOT_MAX_AGE_MS) return cached.value;
  const value = computeStoreSnapshot(sessionId, branchId, base);
  storeSnapshotCache.set(key, { at: Date.now(), storeKey, value });
  while (storeSnapshotCache.size > STORE_SNAPSHOT_CACHE_ENTRIES) {
    storeSnapshotCache.delete(storeSnapshotCache.keys().next().value as string);
  }
  return value;
}

function computeStoreSnapshot(sessionId: string, branchId?: string, base?: string): StoreSnapshotValue {
  try {
    const stored = readStoreForBranch(sessionId, branchId ? { branchId } : {}, base);
    if (!stored) return undefined;
    const archived = { completed: 0, dropped: 0 };
    for (const node of stored.snapshot.state?.nodes ?? []) {
      archived.completed += node.archived?.completed ?? 0;
      archived.dropped += node.archived?.dropped ?? 0;
    }
    // Without a real branch identity the store read is unscoped: never
    // adopt its materialized state (it may belong to another branch).
    // History aggregates are best-effort panel data; the state is not.
    const state = branchId && stored.snapshot.state ? stored.snapshot.state : undefined;
    return {
      verdicts: stored.snapshot.verdicts as unknown[],
      totals: { nodes: stored.snapshot.totals.nodes, verdicts: stored.snapshot.totals.verdicts, decisions: stored.snapshot.totals.decisions, requirements: stored.snapshot.totals.requirements },
      archived,
      ...(state ? { state } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Fingerprint of the durable store for a journal file: the cache must
 *  invalidate when the authoritative store changes even if the journal
 *  file itself is untouched. */
function storeFingerprint(filePath: string): string {
  const sessionId = /_([0-9a-f-]{36})\.jsonl$/i.exec(basename(filePath))?.[1] ?? basename(filePath).replace(/\.jsonl$/i, "");
  const dir = smartTodoDir(sessionId, process.env.SMART_TODO_STORE_DIR?.trim() || undefined);
  const parts: string[] = [];
  for (const name of ["events.jsonl", "snapshot.json", "checkpoint.json"]) {
    try {
      const info = statSync(join(dir, name));
      parts.push(`${name}:${info.mtimeMs}:${info.size}`);
    } catch { /* absent store file contributes nothing */ }
  }
  return parts.join("|");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Branch identity of a state/onboarding record, when the writer stamped
 *  one: `data.branchId`, the goal proposal's branch, or the draft's
 *  proposal branch. Undefined for legacy records (kept readable). */
export function smartTodoRecordBranchId(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  if (typeof data.branchId === "string" && data.branchId) return data.branchId;
  if (isRecord(data.proposal) && typeof data.proposal.branchId === "string" && data.proposal.branchId) return data.proposal.branchId;
  if (isRecord(data.draft) && isRecord(data.draft.proposal) && typeof data.draft.proposal.branchId === "string" && data.draft.proposal.branchId) return data.draft.proposal.branchId;
  return undefined;
}

/** Lines of a file, last line first, without loading the file whole. */
async function* linesBackward(filePath: string, size: number): AsyncGenerator<Buffer> {
  const handle = await open(filePath, "r");
  try {
    let position = size;
    let carry: Buffer = Buffer.alloc(0);
    while (position > 0) {
      const length = Math.min(CHUNK_BYTES, position);
      position -= length;
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, position);
      const data: Buffer = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      let end = data.length;
      for (let index = data.lastIndexOf(0x0a, end - 1); index >= 0; index = index > 0 ? data.lastIndexOf(0x0a, index - 1) : -1) {
        if (end - index > 1) yield data.subarray(index + 1, end);
        end = index;
      }
      carry = data.subarray(0, end);
      if (size - position > MAX_SCAN_BYTES) return;
    }
    if (carry.length > 0) yield carry;
  } finally {
    await handle.close();
  }
}

function verdictIds(state: unknown): string[] {
  if (!isRecord(state) || !Array.isArray(state.verdicts)) return [];
  return state.verdicts.flatMap((verdict) => (isRecord(verdict) && typeof verdict.id === "string" ? [verdict.id] : []));
}

async function scan(filePath: string, size: number, storeKey: string, branchId?: string): Promise<SmartTodoJournalSnapshot> {
  const snapshot: SmartTodoJournalSnapshot = { state: null, running: [], verdictTimes: {}, earlierVerdicts: [], history: emptyHistory() };
  let onboardingFound = false;
  let switched: boolean | undefined;
  let spend: unknown;
  let dispatchSeen = false;
  let found = false;
  let newestScoped = false;
  let wanted = new Set<string>();
  let history = 0;
  let historyBytes = 0;
  const seenVerdicts = new Map<string, unknown>();
  const seenNodes = new Set<string>();
  let totalDecisions = 0;
  let totalRequirements = 0;
  let hitReset = false;
  for await (const line of linesBackward(filePath, size)) {
    // A reset boundary clears the map: nothing older than it belongs
    // to the current state, whether or not a post-reset state exists.
    if (line.subarray(0, RESET_PREFIX.length).equals(RESET_PREFIX)) { hitReset = true; break; }
    if (!line.subarray(0, CUSTOM_PREFIX.length).equals(CUSTOM_PREFIX)) continue;
    // `customType` is the second key the SDK writes: decide on the head alone.
    const head = line.subarray(0, 96).toString("utf8");
    const type = /^\{"type":"custom","customType":"(smart-todo-[a-z]+)"/.exec(head)?.[1];
    if (!type) continue;
    if (found && type !== STATE && !(type === ONBOARDING && !onboardingFound)) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line.toString("utf8"));
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const data = entry.data;
    const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
    // Branch scope: skip scoped records from another branch; unscoped
    // (legacy) records stay readable.
    if ((type === STATE || type === ONBOARDING) && branchId) {
      const recordBranch = smartTodoRecordBranchId(data);
      if (recordBranch !== undefined && recordBranch !== branchId) continue;
    }
    if (type === ONBOARDING) {
      if (!onboardingFound && isRecord(data) && isRecord(data.draft) && typeof data.draft.draftId === "string") {
        onboardingFound = true;
        snapshot.onboarding = data.draft;
        if (timestamp) snapshot.onboardingUpdatedAt = timestamp;
      }
      continue;
    }
    if (type === SWITCH) {
      if (switched === undefined) switched = isRecord(data) && data.on === true;
    } else if (type === SPEND) {
      if (spend === undefined && isRecord(data)) spend = data;
    } else if (type === DISPATCH) {
      if (!dispatchSeen && isRecord(data) && isRecord(data.jobs)) {
        dispatchSeen = true;
        const done = isRecord(data.done) ? data.done : {};
        const running = new Set<string>();
        for (const [jobId, nodeId] of Object.entries(data.jobs)) {
          if (typeof nodeId === "string" && nodeId.length <= 64 && !(jobId in done)) running.add(nodeId);
        }
        snapshot.running = [...running].slice(0, 64);
      }
    } else if (type === STATE && isRecord(data) && Array.isArray(data.nodes)) {
      if (!found) {
        found = true;
        newestScoped = smartTodoRecordBranchId(data) !== undefined;
        // A spend entry newer than the state carries the judge usage booked since.
        snapshot.state = spend !== undefined ? { ...data, spend } : data;
        if (timestamp) snapshot.updatedAt = timestamp;
        wanted = new Set(verdictIds(data));
        if (timestamp) for (const id of wanted) snapshot.verdictTimes[id] = timestamp;
        for (const verdict of Array.isArray(data.verdicts) ? data.verdicts : []) {
          if (isRecord(verdict) && typeof verdict.id === "string" && !seenVerdicts.has(verdict.id)) seenVerdicts.set(verdict.id, verdict);
        }
        for (const node of Array.isArray(data.nodes) ? data.nodes : []) if (isRecord(node) && typeof node.id === "string") seenNodes.add(node.id);
        if (Array.isArray(data.decisions)) totalDecisions = Math.max(totalDecisions, data.decisions.length);
        if (Array.isArray(data.requirements)) totalRequirements = Math.max(totalRequirements, data.requirements.length);
        continue;
      }
      // Older entry: a verdict present here is at least this old, and one the
      // newest state has already trimmed is still judge history worth showing.
      // When the caller asked for one branch and the newest state is
      // scoped, unscoped older records may belong to another branch
      // reusing local ids: do not merge their verdict history in.
      const recordBranch = smartTodoRecordBranchId(data);
      if (!(branchId && newestScoped && recordBranch === undefined)) {
        if (Array.isArray(data.verdicts)) {
          for (const verdict of data.verdicts) {
            if (!isRecord(verdict) || typeof verdict.id !== "string") continue;
            if (!seenVerdicts.has(verdict.id)) seenVerdicts.set(verdict.id, verdict);
            if (!wanted.has(verdict.id)) {
              wanted.add(verdict.id);
              snapshot.earlierVerdicts.push(verdict);
            }
            if (timestamp) snapshot.verdictTimes[verdict.id] = timestamp;
          }
        }
      }
      if (Array.isArray(data.nodes)) for (const node of data.nodes) if (isRecord(node) && typeof node.id === "string") seenNodes.add(node.id);
      if (Array.isArray(data.decisions)) totalDecisions = Math.max(totalDecisions, data.decisions.length);
      if (Array.isArray(data.requirements)) totalRequirements = Math.max(totalRequirements, data.requirements.length);
      history += 1;
      historyBytes += line.length;
      if (history >= MAX_HISTORY_ENTRIES || historyBytes >= MAX_HISTORY_BYTES) break;
    }
  }
  if (switched === false) return { state: null, running: [], verdictTimes: {}, earlierVerdicts: [], history: emptyHistory() };
  if (!found) snapshot.running = [];
  // Reset-aware recovery (BLOCKER 20): the scan stops at the reset
  // boundary, so anything found above is post-reset and stays: a new
  // initial draft written after the reset is current authority, not
  // pre-reset residue. Only state/history from the store (keyed by
  // session, not epoch) is pre-reset authority and must be discarded
  // whenever a boundary was crossed.
  if (hitReset && !found) return { ...snapshot, state: null };
  // Archived counts + totals from the newest state (history verdicts come
  // from every scanned snapshot, newest first).
  const newest = snapshot.state;
  if (isRecord(newest) && Array.isArray(newest.nodes)) {
    for (const node of newest.nodes) {
      if (isRecord(node) && isRecord(node.archived)) {
        snapshot.history.archived.completed += typeof node.archived.completed === "number" ? node.archived.completed : 0;
        snapshot.history.archived.dropped += typeof node.archived.dropped === "number" ? node.archived.dropped : 0;
      }
    }
  }
  snapshot.history.verdicts = [...seenVerdicts.values()];
  snapshot.history.earlierVerdicts = snapshot.earlierVerdicts;
  snapshot.history.totals = {
    nodes: seenNodes.size || (isRecord(newest) && Array.isArray(newest.nodes) ? newest.nodes.length : 0),
    verdicts: seenVerdicts.size,
    decisions: totalDecisions || (isRecord(newest) && Array.isArray(newest.decisions) ? newest.decisions.length : 0),
    requirements: totalRequirements || (isRecord(newest) && Array.isArray(newest.requirements) ? newest.requirements.length : 0),
  };
  // The durable store (if present) holds verdicts older than the scan window.
  // Journal files are `<timestamp>_<sessionId>.jsonl`; the store is keyed by
  // the real session id (the UUID), not the timestamped filename.
  const sessionId = /_([0-9a-f-]{36})\.jsonl$/i.exec(basename(filePath))?.[1] ?? basename(filePath).replace(/\.jsonl$/i, "");
  const stored = hitReset ? undefined : readStoreSnapshot(sessionId, storeKey, branchId);
  if (stored) {
    // The branch/goal-scoped store is the authoritative recovered
    // state (BLOCKER 20): when its materialized state is at a higher
    // revision than the journal's newest entry, select it — the
    // journal only augments history, it never overrides a newer
    // durable state.
    const journalRevision = isRecord(snapshot.state) && typeof snapshot.state.revision === "number" ? snapshot.state.revision : -1;
    const storeRevision = isRecord(stored.state) && typeof stored.state.revision === "number" ? stored.state.revision : -1;
    // Adopt the store state only for the requested branch: a stored
    // state carrying a different branch identity is another branch's.
    const storedBranch = isRecord(stored.state) && typeof stored.state.branchId === "string" ? stored.state.branchId : undefined;
    if (stored.state && storeRevision > journalRevision && (!branchId || !storedBranch || storedBranch === branchId)) snapshot.state = stored.state;
    if (stored.verdicts?.length) {
      const known = new Set(snapshot.history.verdicts.map((v) => (isRecord(v) ? v.id : undefined)));
      snapshot.history.verdicts = [...stored.verdicts.filter((v) => !(isRecord(v) && known.has(v.id))), ...snapshot.history.verdicts];
    }
    if (stored.totals) snapshot.history.totals = { ...snapshot.history.totals, ...stored.totals };
    if (stored.archived) snapshot.history.archived = stored.archived;
    snapshot.history.totals.verdicts = Math.max(snapshot.history.totals.verdicts, snapshot.history.verdicts.length);
  }
  return snapshot;
}

const cache = new Map<string, { mtimeMs: number; size: number; storeKey: string; snapshot: SmartTodoJournalSnapshot }>();

/**
 * The newest Smart TODO state of a session journal, memoized on the file's
 * `(mtimeMs, size)`. Stat-first: a journal that is gone returns null instead
 * of a remembered state.
 */
export async function readNewestSmartTodo(filePath: string, options?: { branchId?: string }): Promise<SmartTodoJournalSnapshot | null> {
  let info: { mtimeMs: number; size: number };
  try {
    info = await stat(filePath);
  } catch {
    for (const key of [...cache.keys()]) if (key.startsWith(`${filePath}\0`)) cache.delete(key);
    return null;
  }
  const branchKey = options?.branchId ?? "";
  const storeKey = storeFingerprint(filePath);
  const hit = cache.get(`${filePath}\0${branchKey}`);
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size && hit.storeKey === storeKey) return hit.snapshot;
  const snapshot = await scan(filePath, info.size, storeKey, options?.branchId);
  cache.delete(`${filePath}\0${branchKey}`);
  cache.set(`${filePath}\0${branchKey}`, { mtimeMs: info.mtimeMs, size: info.size, storeKey, snapshot });
  while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
  return snapshot;
}
