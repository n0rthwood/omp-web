// #209: read the newest Smart TODO state straight from a session journal.
//
// The plugin persists its authoritative state as `custom` journal entries
// (`smart-todo-state`, one full snapshot per revision), which the transcript
// window never carries. This reader walks the journal BACKWARD from the tail,
// parsing only `custom` lines, so the newest state costs one tail read no
// matter how long the session is. It works on the file alone: dead and live
// sessions alike, and it never attaches to (or wakes) a session host.
//
// Not branch-aware: it returns the newest state in the file, which is the
// active branch's for every session that was not navigated back in-file.

import { open, stat } from "node:fs/promises";

const STATE = "smart-todo-state";
const SWITCH = "smart-todo-switch";
const SPEND = "smart-todo-spend";
const DISPATCH = "smart-todo-dispatch";

const CHUNK_BYTES = 1 << 20;
/** Stop looking for a state this far behind the tail. */
const MAX_SCAN_BYTES = 256 << 20;
/** Older state entries visited to date verdicts and recover trimmed ones. */
const MAX_HISTORY_ENTRIES = 160;
const MAX_HISTORY_BYTES = 12 << 20;
const MAX_VERDICTS = 12;
const CACHE_ENTRIES = 32;

const CUSTOM_PREFIX = Buffer.from('{"type":"custom",');
const RESET_PREFIX = Buffer.from('{"type":"reset_boundary"');

export interface SmartTodoJournalSnapshot {
  /** The newest state entry's data, verbatim (untrusted: parse before rendering). Null when there is none or the feature is switched off. */
  state: unknown | null;
  /** Timestamp of that journal entry. */
  updatedAt?: string;
  /** Node ids with a dispatched subagent that has not delivered a report yet. */
  running: string[];
  /** verdict id → timestamp of the entry it first appeared in. */
  verdictTimes: Record<string, string>;
  /** Verdicts the newest state no longer holds (the plugin trims them under size pressure), newest first, verbatim. */
  earlierVerdicts: unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

async function scan(filePath: string, size: number): Promise<SmartTodoJournalSnapshot> {
  const snapshot: SmartTodoJournalSnapshot = { state: null, running: [], verdictTimes: {}, earlierVerdicts: [] };
  let switched: boolean | undefined;
  let spend: unknown;
  let dispatchSeen = false;
  let found = false;
  let wanted = new Set<string>();
  let history = 0;
  let historyBytes = 0;
  for await (const line of linesBackward(filePath, size)) {
    if (!found && line.subarray(0, RESET_PREFIX.length).equals(RESET_PREFIX)) break;
    if (!line.subarray(0, CUSTOM_PREFIX.length).equals(CUSTOM_PREFIX)) continue;
    // `customType` is the second key the SDK writes: decide on the head alone.
    const head = line.subarray(0, 96).toString("utf8");
    const type = /^\{"type":"custom","customType":"(smart-todo-[a-z]+)"/.exec(head)?.[1];
    if (!type) continue;
    if (found && type !== STATE) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line.toString("utf8"));
    } catch {
      continue;
    }
    if (!isRecord(entry)) continue;
    const data = entry.data;
    const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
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
        // A spend entry newer than the state carries the judge usage booked since.
        snapshot.state = spend !== undefined ? { ...data, spend } : data;
        if (timestamp) snapshot.updatedAt = timestamp;
        wanted = new Set(verdictIds(data));
        if (timestamp) for (const id of wanted) snapshot.verdictTimes[id] = timestamp;
        continue;
      }
      // Older entry: a verdict present here is at least this old, and one the
      // newest state has already trimmed is still judge history worth showing.
      if (Array.isArray(data.verdicts)) {
        for (const verdict of data.verdicts) {
          if (!isRecord(verdict) || typeof verdict.id !== "string") continue;
          if (!wanted.has(verdict.id)) {
            if (wanted.size >= MAX_VERDICTS) continue;
            wanted.add(verdict.id);
            snapshot.earlierVerdicts.push(verdict);
          }
          if (timestamp) snapshot.verdictTimes[verdict.id] = timestamp;
        }
      }
      history += 1;
      historyBytes += line.length;
      if (history >= MAX_HISTORY_ENTRIES || historyBytes >= MAX_HISTORY_BYTES) break;
    }
  }
  if (switched === false) return { state: null, running: [], verdictTimes: {}, earlierVerdicts: [] };
  if (!found) snapshot.running = [];
  return snapshot;
}

const cache = new Map<string, { mtimeMs: number; size: number; snapshot: SmartTodoJournalSnapshot }>();

/**
 * The newest Smart TODO state of a session journal, memoized on the file's
 * `(mtimeMs, size)`. Stat-first: a journal that is gone returns null instead
 * of a remembered state.
 */
export async function readNewestSmartTodo(filePath: string): Promise<SmartTodoJournalSnapshot | null> {
  let info: { mtimeMs: number; size: number };
  try {
    info = await stat(filePath);
  } catch {
    cache.delete(filePath);
    return null;
  }
  const hit = cache.get(filePath);
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.snapshot;
  const snapshot = await scan(filePath, info.size);
  cache.delete(filePath);
  cache.set(filePath, { mtimeMs: info.mtimeMs, size: info.size, snapshot });
  while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
  return snapshot;
}
