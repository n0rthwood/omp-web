/**
 * Runtime voice backend configuration store (issue #193), server-only.
 *
 * Voice backends are configured at runtime through Settings → Voice and
 * persisted in `~/.omp/agent/omp-web-voice.json` (0600, atomic writes) —
 * never through feature env vars. `OMP_WEB_VOICE_CONFIG_FILE` exists only so
 * tests can point the store at a temp file.
 *
 * Two backends share the file:
 * - `standard`: the OpenAI-compatible transcription endpoint (LiteLLM
 *   `/v1/audio/transcriptions`) — url + model + key.
 * - `studio`: the Voice Studio service (realtime WS relay + end polish) —
 *   url + service key.
 *
 * No Next.js `@/` alias imports on purpose: the standalone Bun daemon
 * (ops/voice-proxy/main.ts) imports this module directly.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Voice Studio service (realtime WS relay + end-of-session polish). */
export interface VoiceStudioConfig {
  url: string;
  key: string;
}

/** OpenAI-compatible transcription endpoint (LiteLLM dictate route). */
export interface VoiceStandardConfig {
  url: string;
  model: string;
  key: string;
}

export interface VoiceConfig {
  studio?: VoiceStudioConfig;
  standard?: VoiceStandardConfig;
}

/**
 * Settings → Voice patch shape. An empty string clears `url`/`model`.
 * `key` is kept when omitted or empty; `clearKey: true` is the only way to
 * remove a stored key (so an accidental empty PATCH field never wipes it).
 */
export interface VoiceConfigPatch {
  studio?: { url?: string; key?: string; clearKey?: boolean };
  standard?: { url?: string; model?: string; key?: string; clearKey?: boolean };
}

/** Keyless view the Settings UI works with — raw keys never leave the host. */
export interface MaskedVoiceConfig {
  studio?: { url: string; hasKey: boolean };
  standard?: { url: string; model: string; hasKey: boolean };
}

/** Config file path; overridable so tests never touch the real store. */
export function voiceConfigFilePath(): string {
  return (
    process.env.OMP_WEB_VOICE_CONFIG_FILE ??
    join(process.env.HOME ?? "", ".omp/agent/omp-web-voice.json")
  );
}

/** Read a stored string field; junk/missing becomes "" (sections stay typed). */
function trimmedField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Read the config file leniently: a missing or corrupt file means "not
 * configured". Sections and string fields are normalized (trimmed, junk
 * dropped) so the rest of the module can rely on plain string types.
 * Sections whose fields are all empty are treated as absent.
 */
export function readVoiceConfig(): VoiceConfig {
  try {
    const raw: unknown = JSON.parse(readFileSync(voiceConfigFilePath(), "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const source = raw as Record<string, unknown>;
    const config: VoiceConfig = {};

    const studio = source.studio;
    if (studio && typeof studio === "object" && !Array.isArray(studio)) {
      const section = studio as Record<string, unknown>;
      const url = trimmedField(section.url);
      const key = trimmedField(section.key);
      if (url || key) config.studio = { url, key };
    }

    const standard = source.standard;
    if (standard && typeof standard === "object" && !Array.isArray(standard)) {
      const section = standard as Record<string, unknown>;
      const url = trimmedField(section.url);
      const model = trimmedField(section.model);
      const key = trimmedField(section.key);
      if (url || model || key) config.standard = { url, model, key };
    }

    return config;
  } catch {
    return {};
  }
}

/** Atomically replace the config file: temp file at 0600, rename, chmod. */
export function writeVoiceConfig(config: VoiceConfig): void {
  const path = voiceConfigFilePath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

/** Studio is usable only when both url and key are configured. Hot read. */
export function getVoiceStudioConfig(): VoiceStudioConfig | null {
  const studio = readVoiceConfig().studio;
  if (!studio || !studio.url || !studio.key) return null;
  return studio;
}

/** Transcription is usable only when url, model and key are configured. Hot read. */
export function getVoiceStandardConfig(): VoiceStandardConfig | null {
  const standard = readVoiceConfig().standard;
  if (!standard || !standard.url || !standard.model || !standard.key) return null;
  return standard;
}

/** Settings-facing view: same shape, keys replaced by `hasKey` booleans. */
export function maskVoiceConfig(config: VoiceConfig): MaskedVoiceConfig {
  const masked: MaskedVoiceConfig = {};
  if (config.studio) {
    masked.studio = { url: config.studio.url, hasKey: config.studio.key !== "" };
  }
  if (config.standard) {
    masked.standard = {
      url: config.standard.url,
      model: config.standard.model,
      hasKey: config.standard.key !== "",
    };
  }
  return masked;
}

function patchSectionObject(patchValue: unknown, label: string): Record<string, unknown> {
  if (!patchValue || typeof patchValue !== "object" || Array.isArray(patchValue)) {
    throw new Error(`The \`${label}\` section must be an object.`);
  }
  return patchValue as Record<string, unknown>;
}

/** Patched string field: undefined = not patched; non-string = error. */
function patchString(section: Record<string, unknown>, field: string, label: string): string | undefined {
  if (!(field in section)) return undefined;
  const value = section[field];
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string.`);
  }
  return value;
}

/** Patched boolean field: undefined = not patched; non-boolean = error. */
function patchBoolean(section: Record<string, unknown>, field: string, label: string): boolean {
  const value = section[field];
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new Error(`${label} must be a boolean.`);
  }
  return value;
}

/** Patched url: empty string clears the field, a non-empty value must be http(s). */
function patchUrl(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must be a valid http:// or https:// URL.`);
  }
  return trimmed;
}

/**
 * Merge a Settings → Voice patch into the current config (#193 rules):
 * - `url`/`model`: omitted keeps the current value; an empty string clears
 *   it; a non-empty url must be an http(s) URL.
 * - `key`: omitted or empty keeps the current key; `clearKey: true` clears it.
 * - A section whose fields all end up empty is dropped.
 *
 * Throws an `Error` with a user-facing message on an invalid patch; the
 * config route maps that to a 400.
 */
export function applyVoiceConfigPatch(current: VoiceConfig, patch: unknown): VoiceConfig {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Voice config patch must be an object.");
  }
  const source = patch as Record<string, unknown>;
  const base = current ?? {};
  const next: VoiceConfig = {};

  if ("studio" in source) {
    const section = patchSectionObject(source.studio, "studio");
    let url = base.studio?.url ?? "";
    let key = base.studio?.key ?? "";
    const patchUrlValue = patchString(section, "url", "Voice Studio URL");
    if (patchUrlValue !== undefined) url = patchUrl(patchUrlValue, "Voice Studio URL");
    const patchKeyValue = patchString(section, "key", "Voice Studio service key");
    if (patchKeyValue !== undefined && patchKeyValue.trim() !== "") key = patchKeyValue.trim();
    if (patchBoolean(section, "clearKey", "`studio.clearKey`")) key = "";
    if (url || key) next.studio = { url, key };
  } else if (base.studio) {
    next.studio = { ...base.studio };
  }

  if ("standard" in source) {
    const section = patchSectionObject(source.standard, "standard");
    let url = base.standard?.url ?? "";
    let model = base.standard?.model ?? "";
    let key = base.standard?.key ?? "";
    const patchUrlValue = patchString(section, "url", "Transcription URL");
    if (patchUrlValue !== undefined) url = patchUrl(patchUrlValue, "Transcription URL");
    const patchModelValue = patchString(section, "model", "Transcription model");
    if (patchModelValue !== undefined) model = patchModelValue.trim();
    const patchKeyValue = patchString(section, "key", "Transcription key");
    if (patchKeyValue !== undefined && patchKeyValue.trim() !== "") key = patchKeyValue.trim();
    if (patchBoolean(section, "clearKey", "`standard.clearKey`")) key = "";
    if (url || model || key) next.standard = { url, model, key };
  } else if (base.standard) {
    next.standard = { ...base.standard };
  }

  return next;
}
