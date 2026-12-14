/**
 * Persisted rendered-system-prompt sidecar (#185).
 *
 * The session host captures `session.systemPrompt` after the first turn's
 * before_agent_start hooks have run (and refreshes it on every live
 * inspection) into `<sessionFile>.prompt-blocks.json`, next to the journal.
 * The prompts inspector serves it for dead sessions so "当前对话" still shows
 * the rendered blocks after the host exits, instead of degrading to journal
 * instruction fragments. Server/host only (node:fs) — browser code uses the
 * `PromptBlocksSource` type from lib/prompt-types.ts.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { PromptBlocksSource } from "./prompt-types";
import type { TranscriptSystemPrompt } from "./system-prompt-transcript";

export const PROMPT_BLOCKS_SIDECAR_SUFFIX = ".prompt-blocks.json";
/** Total retained block bytes; larger renders are truncated to fit. */
export const MAX_PROMPT_BLOCKS_BYTES = 256 * 1024;

export interface PromptBlocksSidecar {
  schemaVersion: 1;
  capturedAt: string;
  sdkVersion: string;
  blocks: string[];
  truncated?: true;
}

export function promptBlocksSidecarPath(sessionFile: string): string {
  return `${sessionFile}${PROMPT_BLOCKS_SIDECAR_SUFFIX}`;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Trim blocks (in order) so their total UTF-8 size fits `maxBytes`. */
export function capPromptBlocks(blocks: readonly string[], maxBytes = MAX_PROMPT_BLOCKS_BYTES): { blocks: string[]; truncated: boolean } {
  const kept: string[] = [];
  let used = 0;
  let truncated = false;
  for (const block of blocks) {
    if (typeof block !== "string") { truncated = true; continue; }
    const size = byteLength(block);
    if (used + size <= maxBytes) {
      kept.push(block);
      used += size;
      continue;
    }
    truncated = true;
    const remaining = maxBytes - used;
    if (remaining > 0) {
      // Buffer slicing can split a multi-byte char at the boundary; the
      // replacement char there is cosmetic in a truncated inspector view.
      kept.push(Buffer.from(block, "utf8").subarray(0, remaining).toString("utf8"));
    }
    break;
  }
  return { blocks: kept, truncated };
}

let cachedSdkVersion: string | undefined;
/** Best-effort SDK package version for the sidecar header; never throws. */
export function resolveSdkVersion(): string {
  if (cachedSdkVersion !== undefined) return cachedSdkVersion;
  cachedSdkVersion = "unknown";
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve("@oh-my-pi/pi-coding-agent/package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version) cachedSdkVersion = parsed.version;
  } catch { /* keep "unknown" */ }
  return cachedSdkVersion;
}

/**
 * Atomically write the sidecar (tmp file + rename in the same directory).
 * Throws on I/O failure; callers on hot paths catch and continue.
 */
export function writePromptBlocksSidecar(
  sessionFile: string,
  blocks: readonly string[],
  options: { sdkVersion?: string; capturedAt?: string; maxBytes?: number } = {},
): PromptBlocksSidecar {
  const { blocks: kept, truncated } = capPromptBlocks(blocks, options.maxBytes);
  const sidecar: PromptBlocksSidecar = {
    schemaVersion: 1,
    capturedAt: options.capturedAt ?? new Date().toISOString(),
    sdkVersion: options.sdkVersion ?? resolveSdkVersion(),
    blocks: kept,
    ...(truncated ? { truncated: true as const } : {}),
  };
  const path = promptBlocksSidecarPath(sessionFile);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, JSON.stringify(sidecar), "utf8");
  renameSync(tmp, path);
  return sidecar;
}

export function validatePromptBlocksSidecar(value: unknown): PromptBlocksSidecar | null {
  if (!value || typeof value !== "object") return null;
  const parsed = value as Record<string, unknown>;
  if (parsed.schemaVersion !== 1) return null;
  if (typeof parsed.capturedAt !== "string" || !parsed.capturedAt) return null;
  if (typeof parsed.sdkVersion !== "string") return null;
  if (!Array.isArray(parsed.blocks) || parsed.blocks.some((block) => typeof block !== "string")) return null;
  if (parsed.truncated !== undefined && parsed.truncated !== true) return null;
  return {
    schemaVersion: 1,
    capturedAt: parsed.capturedAt,
    sdkVersion: parsed.sdkVersion,
    blocks: parsed.blocks as string[],
    ...(parsed.truncated === true ? { truncated: true as const } : {}),
  };
}

/** Read + validate the sidecar for a session file; null when absent/invalid. */
export function readPromptBlocksSidecar(sessionFile: string): PromptBlocksSidecar | null {
  try {
    return validatePromptBlocksSidecar(JSON.parse(readFileSync(promptBlocksSidecarPath(sessionFile), "utf8")));
  } catch {
    return null;
  }
}

export interface PickedPromptBlocks {
  blocks: string[] | null;
  source: PromptBlocksSource;
  sidecar: PromptBlocksSidecar | null;
}

/**
 * Inspector fallback order (#185): live host blocks first, then the persisted
 * sidecar capture, then journal instructions (blocks null). Empty arrays
 * count as absent so a forced-empty live prompt still falls through.
 */
export function pickPromptBlocks(live: readonly string[] | null | undefined, persisted: PromptBlocksSidecar | null): PickedPromptBlocks {
  if (live && live.length > 0) return { blocks: [...live], source: "live", sidecar: null };
  if (persisted && persisted.blocks.length > 0) return { blocks: [...persisted.blocks], source: "persisted", sidecar: persisted };
  return { blocks: null, source: "journal", sidecar: persisted };
}

/**
 * Transcript-top system prompt (#185 follow-up): live host blocks win, then
 * the sidecar capture, else the honest journal fallback (empty blocks — the
 * UI renders a "not captured" hint instead of mistaking the eager-task
 * fragment for the whole prompt). `fetchLiveBlocks` is the route's
 * `get_prompt_inspection` call; failures fall through to the sidecar.
 */
export async function resolveTranscriptSystemPrompt(
  sessionFile: string | null | undefined,
  fetchLiveBlocks?: () => Promise<readonly string[] | null | undefined>,
): Promise<TranscriptSystemPrompt> {
  let live: readonly string[] | null | undefined;
  if (fetchLiveBlocks) {
    try { live = await fetchLiveBlocks(); } catch { live = undefined; }
  }
  const persisted = sessionFile ? readPromptBlocksSidecar(sessionFile) : null;
  const picked = pickPromptBlocks(live, persisted);
  if (!picked.blocks) return { blocks: [], source: "journal" };
  return {
    blocks: picked.blocks,
    source: picked.source,
    ...(picked.sidecar?.capturedAt ? { capturedAt: picked.sidecar.capturedAt } : {}),
    ...(picked.sidecar?.truncated ? { truncated: true as const } : {}),
  };
}
