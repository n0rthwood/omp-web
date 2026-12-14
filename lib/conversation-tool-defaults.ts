// Web-owned global/project tool-preset defaults (issue #186 feature A).
//
// omp has no persisted "default tool preset" setting: the tool set is a
// per-session runtime choice (`set_tools`), and a new session's preset comes
// from the composer's pick. The conversation editor needs a default that
// survives reloads for FUTURE conversations, so omp-web keeps its own small
// store next to the prompt profiles it already manages:
//   global:  ~/.omp/agent/omp-web-conversation-defaults.json
//   project: <cwd>/.omp/omp-web-conversation-defaults.json
// Writes are locked + atomic (same helpers as lib/prompt-store.ts); reads are
// strict — a malformed file throws instead of silently dropping the default.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { withFileLockSync, writePrivateFileAtomicSync } from "./atomic-file";
import type { ToolPreset } from "./tool-presets";

const MAX_STORE_BYTES = 64 * 1024;
const TOOL_PRESETS: readonly string[] = ["none", "default", "full"];

export class ConversationToolDefaultsError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}

/** Store location for one layer; `cwd: null` is the global (user) layer. */
export function conversationToolDefaultsPath(agentDir: string, cwd: string | null): string {
  if (!cwd) return join(agentDir, "omp-web-conversation-defaults.json");
  const root = realpathSync(cwd);
  const directory = join(root, ".omp");
  if (existsSync(directory) && (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory())) {
    throw new ConversationToolDefaultsError("Project .omp must be a real directory", 403);
  }
  return join(directory, "omp-web-conversation-defaults.json");
}

function readStoreText(file: string): string | null {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new ConversationToolDefaultsError(`Conversation defaults must be a regular file: ${file}`, 500);
  }
  if (stat.size > MAX_STORE_BYTES) {
    throw new ConversationToolDefaultsError(`Conversation defaults file is too large: ${file}`, 500);
  }
  return readFileSync(file, "utf8");
}

/** The configured tool preset at one layer, or null when unset there. */
export function readConversationToolPreset(agentDir: string, cwd: string | null): ToolPreset | null {
  const file = conversationToolDefaultsPath(agentDir, cwd);
  const text = readStoreText(file);
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConversationToolDefaultsError(`Invalid JSON in conversation defaults: ${file}`, 500);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConversationToolDefaultsError(`Invalid conversation defaults: ${file}`, 500);
  }
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1) {
    throw new ConversationToolDefaultsError(`Unsupported conversation defaults schema: ${file}`, 500);
  }
  const preset = record.toolPreset;
  if (preset === undefined || preset === null) return null;
  if (typeof preset !== "string" || !TOOL_PRESETS.includes(preset)) {
    throw new ConversationToolDefaultsError(`Invalid tool preset in conversation defaults: ${file}`, 500);
  }
  return preset as ToolPreset;
}

/**
 * Persist (or, with `null`, clear) one layer's tool preset. Other keys in
 * the file are preserved so future web-owned defaults can share the store.
 */
export function writeConversationToolPreset(
  agentDir: string,
  cwd: string | null,
  preset: ToolPreset | null,
): void {
  if (preset !== null && !TOOL_PRESETS.includes(preset)) {
    throw new ConversationToolDefaultsError(`Invalid tool preset: ${String(preset)}`);
  }
  const file = conversationToolDefaultsPath(agentDir, cwd);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  withFileLockSync(`${file}.lock`, () => {
    const text = readStoreText(file);
    let record: Record<string, unknown> = { schemaVersion: 1 };
    if (text !== null) {
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        record = { ...(parsed as Record<string, unknown>), schemaVersion: 1 };
      }
    }
    if (preset === null) delete record.toolPreset;
    else record.toolPreset = preset;
    writePrivateFileAtomicSync(file, JSON.stringify(record, null, 2) + "\n");
  });
}
