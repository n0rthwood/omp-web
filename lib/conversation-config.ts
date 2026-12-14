// Server-side conversation-configuration aggregate (issue #186 feature A).
//
// One snapshot answers "what will a conversation in this cwd start with, at
// which layer is each value configured, and what is the live session doing
// right now?" — read fresh from omp's own layered Settings on every call so
// the composer editor never seeds itself from browser defaults.
//
// Persistence reuses omp's own layers:
//   model    → `modelRoles.default` via Settings.setModelRole /
//              setProjectModelRole (lib/model-roles.ts writeModelRole)
//   thinking → `defaultThinkingLevel` via Setting.set/unset (global) or
//              `<project>/.omp/config.yml` (project, lib/project-config.ts —
//              the SDK only persists project model roles itself)
//   plan     → `plan.enabled` / `plan.defaultOnStartup`, same two paths
//   tools    → web-owned store (lib/conversation-tool-defaults.ts), because
//              omp has no persisted tool-preset default
//
// Writes carry the snapshot `revision` (a hash of both raw layers) as a
// conflict token: a PUT whose base revision no longer matches is refused
// with 409 instead of silently overwriting edits made elsewhere.
import { createHash } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import type { ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { invalidateModelsCache } from "./models-cache";
import { refreshModelsFreshness } from "./models-health";
import { readDefaultModelRole, writeModelRole } from "./model-roles";
import { resolveVisibleModels, selectInitialModelScope } from "./model-scope";
import { getOmpRuntime, getSettingsForCwd, invalidateOmpRuntime } from "./omp-runtime";
import { getOmpSetting, ompSetting, setOmpSetting } from "./omp-setting-access";
import { projectConfigPath, readProjectConfigValue, writeProjectConfigValue } from "./project-config";
import {
  readConversationToolPreset,
  writeConversationToolPreset,
} from "./conversation-tool-defaults";
import type {
  ConversationConfigDefaultsPatch,
  ConversationConfigEffective,
  ConversationConfigPutRequest,
  ConversationConfigScope,
  ConversationConfigSession,
  ConversationConfigSnapshot,
  ConversationScopeValues,
} from "./conversation-config-types";
import type { ToolPreset } from "./tool-presets";

export class ConversationConfigError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}

/** Everything the aggregate reads/writes through, injectable for tests. */
export interface ConversationConfigDeps {
  /** Process-wide Settings: the global layer reads/writes go here. */
  settings: Settings;
  /** Settings scoped to `cwd` (project layer loaded) for effective reads. */
  scoped: Settings;
  modelRegistry: ModelRegistry;
  agentDir: string;
  cwd: string;
  /** Re-scan models.yml/auth freshness before resolving the default role. */
  refreshModels?: () => Promise<void>;
}

const TOOL_PRESETS: readonly string[] = ["none", "default", "full"];
const MAX_SELECTOR_LENGTH = 512;

function rawAt(record: unknown, segments: readonly string[]): unknown {
  let current = record;
  for (const segment of segments) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Raw configured values at both layers (the revision's hash input). */
export function readConversationScopes(deps: ConversationConfigDeps): ConversationConfigSnapshot["scopes"] {
  const globalRaw = deps.settings.getGlobalSettings();
  const global: ConversationScopeValues = {
    modelSelector: deps.settings.getGlobalModelRole("default") ?? null,
    thinkingLevel: stringOrNull(rawAt(globalRaw, ["defaultThinkingLevel"])),
    planEnabled: booleanOrNull(rawAt(globalRaw, ["plan", "enabled"])),
    planDefaultOnStartup: booleanOrNull(rawAt(globalRaw, ["plan", "defaultOnStartup"])),
    toolPreset: readConversationToolPreset(deps.agentDir, null),
  };
  const project: ConversationScopeValues = {
    modelSelector: deps.scoped.getProjectModelRole("default") ?? null,
    thinkingLevel: stringOrNull(readProjectConfigValue(deps.cwd, "defaultThinkingLevel")),
    planEnabled: booleanOrNull(readProjectConfigValue(deps.cwd, "plan.enabled")),
    planDefaultOnStartup: booleanOrNull(readProjectConfigValue(deps.cwd, "plan.defaultOnStartup")),
    toolPreset: readConversationToolPreset(deps.agentDir, deps.cwd),
  };
  return { global, project };
}

/** Conflict token over both raw layers; changes whenever any value does. */
export function conversationConfigRevision(scopes: ConversationConfigSnapshot["scopes"]): string {
  return createHash("sha256").update(JSON.stringify(scopes)).digest("hex");
}

async function readEffective(deps: ConversationConfigDeps): Promise<ConversationConfigEffective> {
  const scoped = deps.scoped;
  await deps.refreshModels?.();
  const scope = await resolveVisibleModels(
    deps.modelRegistry,
    getOmpSetting(scoped, "enabledModels"),
    scoped,
  );
  const visible = [...scope.visible];
  const defaultRole = readDefaultModelRole(scoped, visible);
  const initial = selectInitialModelScope(
    {
      visible,
      scopedModels: scope.scopedModels,
      thinkingLevelPins: scope.thinkingLevelPins,
      warnings: scope.warnings,
      hiddenByProvider: scope.hiddenByProvider,
    },
    defaultRole ? { defaultModel: defaultRole } : {},
  );
  const planEnabled = Boolean(getOmpSetting<boolean>(scoped, "plan.enabled"));
  const planDefaultOnStartup = getOmpSetting<boolean>(scoped, "plan.defaultOnStartup") === true;
  const configuredThinking = getOmpSetting<string>(scoped, "defaultThinkingLevel");
  return {
    modelSelector: scoped.getModelRole("default") ?? null,
    model: initial.model ? { provider: initial.model.provider, modelId: initial.model.id } : null,
    // Mirror host startup (ops/session-host/main.ts selectInitialModelScope):
    // an enabledModels `:level` pin for the chosen model wins, else omp's
    // configured default thinking level.
    thinkingLevel: initial.thinkingLevel ?? configuredThinking,
    planEnabled,
    planDefaultOnStartup,
    startsInPlan: planEnabled && planDefaultOnStartup,
    toolPreset:
      readConversationToolPreset(deps.agentDir, deps.cwd)
      ?? readConversationToolPreset(deps.agentDir, null)
      ?? "default",
    thinkingLevels: initial.model ? [...getSupportedEfforts(initial.model)] : [],
  };
}

/** Full snapshot from injected deps (the route wires the real runtime). */
export async function readConversationConfigFrom(
  deps: ConversationConfigDeps,
  session: ConversationConfigSession | null,
): Promise<ConversationConfigSnapshot> {
  const scopes = readConversationScopes(deps);
  return {
    cwd: deps.cwd,
    revision: conversationConfigRevision(scopes),
    scopes,
    effective: await readEffective(deps),
    session,
  };
}

async function loadDeps(cwd: string): Promise<ConversationConfigDeps> {
  const runtime = await getOmpRuntime();
  return {
    settings: runtime.settings,
    scoped: await getSettingsForCwd(cwd),
    modelRegistry: runtime.modelRegistry,
    agentDir: runtime.agentDir,
    cwd,
    refreshModels: async () => { await refreshModelsFreshness(runtime); },
  };
}

/** Authoritative snapshot for `cwd` (+ live session state when supplied). */
export async function readConversationConfig(
  cwd: string,
  session: ConversationConfigSession | null = null,
): Promise<ConversationConfigSnapshot> {
  return readConversationConfigFrom(await loadDeps(cwd), session);
}

/**
 * Validate an untrusted defaults patch. Only present keys survive; `null`
 * (clear this layer) is preserved. Thinking levels must be omp's
 * `defaultThinkingLevel` enum — note `off` is rejected here on purpose: it
 * is a per-session level, never a persisted default.
 */
export function validateConversationDefaultsPatch(value: unknown): ConversationConfigDefaultsPatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConversationConfigError("defaults must be an object");
  }
  const record = value as Record<string, unknown>;
  const patch: ConversationConfigDefaultsPatch = {};

  if (Object.hasOwn(record, "modelSelector")) {
    const selector = record.modelSelector;
    if (selector === null) patch.modelSelector = null;
    else if (typeof selector === "string") {
      const trimmed = selector.trim();
      if (!trimmed || trimmed.length > MAX_SELECTOR_LENGTH || /\s/.test(trimmed)) {
        throw new ConversationConfigError("Invalid model selector");
      }
      patch.modelSelector = trimmed;
    } else throw new ConversationConfigError("Invalid model selector");
  }

  if (Object.hasOwn(record, "thinkingLevel")) {
    const level = record.thinkingLevel;
    if (level === null) patch.thinkingLevel = null;
    else if (typeof level === "string") {
      const allowed = ompSetting("defaultThinkingLevel").enumValues ?? [];
      if (!allowed.includes(level)) {
        throw new ConversationConfigError(`Invalid default thinking level: ${level}`);
      }
      patch.thinkingLevel = level;
    } else throw new ConversationConfigError("Invalid default thinking level");
  }

  for (const key of ["planEnabled", "planDefaultOnStartup"] as const) {
    if (!Object.hasOwn(record, key)) continue;
    const flag = record[key];
    if (flag === null || typeof flag === "boolean") patch[key] = flag;
    else throw new ConversationConfigError(`Invalid ${key}`);
  }

  if (Object.hasOwn(record, "toolPreset")) {
    const preset = record.toolPreset;
    if (preset === null) patch.toolPreset = null;
    else if (typeof preset === "string" && TOOL_PRESETS.includes(preset)) {
      patch.toolPreset = preset as ToolPreset;
    } else throw new ConversationConfigError("Invalid tool preset");
  }

  return patch;
}

function writeGlobalSetting(deps: ConversationConfigDeps, path: string, value: string | boolean | null): void {
  if (value === null) deps.settings.unsetGlobalValue(ompSetting(path));
  else setOmpSetting(deps.settings, path, value);
}

/**
 * Write one project config key, tolerating the SDK's leftover lock file.
 * A persisted Settings flush leaves an EMPTY `.omp/config.yml.lock` file
 * behind (verified against SDK 19.4.11), and lib/project-config's atomic
 * lock treats any fresh lock file as held for 10s — so a second project
 * write inside that window times out. Our own lockers always write a
 * non-empty token, so an empty leftover is safe to clear and retry once;
 * a token-bearing lock (a live writer) is never stolen here.
 */
function writeProjectConfigKey(cwd: string, path: string, value: unknown): void {
  const lockPath = `${projectConfigPath(cwd)}.lock`;
  // Fast path: an empty lock file untouched for 100ms is the SDK's
  // leftover, not a live save (saves complete in milliseconds and our
  // own lockers write a token immediately after creating the file).
  const stat = lstatSync(lockPath, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.size === 0 && Date.now() - stat.mtimeMs > 100) {
    unlinkSync(lockPath);
  }
  try {
    writeProjectConfigValue(cwd, path, value);
  } catch (error) {
    if (!(error instanceof Error) || !/waiting for lock/.test(error.message)) throw error;
    const retryStat = lstatSync(lockPath, { throwIfNoEntry: false });
    if (!retryStat?.isFile() || retryStat.size !== 0) throw error;
    unlinkSync(lockPath);
    writeProjectConfigValue(cwd, path, value);
  }
}

/**
 * Apply a validated patch through injected deps. Returns whether project
 * config-file writes happened (the production wrapper invalidates the
 * cached runtime afterwards so scoped readers re-read the project layer).
 */
export async function applyConversationDefaultsTo(
  deps: ConversationConfigDeps,
  scope: ConversationConfigScope,
  patch: ConversationConfigDefaultsPatch,
): Promise<{ projectFileWritten: boolean }> {
  if (scope === "global") {
    if (Object.hasOwn(patch, "modelSelector")) {
      writeModelRole(deps.settings, "default", patch.modelSelector || undefined, "global");
    }
    if (Object.hasOwn(patch, "thinkingLevel")) {
      writeGlobalSetting(deps, "defaultThinkingLevel", patch.thinkingLevel ?? null);
    }
    if (Object.hasOwn(patch, "planEnabled")) {
      writeGlobalSetting(deps, "plan.enabled", patch.planEnabled ?? null);
    }
    if (Object.hasOwn(patch, "planDefaultOnStartup")) {
      writeGlobalSetting(deps, "plan.defaultOnStartup", patch.planDefaultOnStartup ?? null);
    }
    if (Object.hasOwn(patch, "toolPreset")) {
      writeConversationToolPreset(deps.agentDir, null, patch.toolPreset ?? null);
    }
    await deps.settings.flush();
    return { projectFileWritten: false };
  }

  if (Object.hasOwn(patch, "modelSelector")) {
    writeModelRole(deps.scoped, "default", patch.modelSelector || undefined, "project");
  }
  let projectFileWritten = false;
  if (Object.hasOwn(patch, "thinkingLevel")) {
    writeProjectConfigKey(deps.cwd, "defaultThinkingLevel", patch.thinkingLevel ?? undefined);
    projectFileWritten = true;
  }
  if (Object.hasOwn(patch, "planEnabled")) {
    writeProjectConfigKey(deps.cwd, "plan.enabled", patch.planEnabled ?? undefined);
    projectFileWritten = true;
  }
  if (Object.hasOwn(patch, "planDefaultOnStartup")) {
    writeProjectConfigKey(deps.cwd, "plan.defaultOnStartup", patch.planDefaultOnStartup ?? undefined);
    projectFileWritten = true;
  }
  if (Object.hasOwn(patch, "toolPreset")) {
    writeConversationToolPreset(deps.agentDir, deps.cwd, patch.toolPreset ?? null);
  }
  await deps.scoped.flush();
  return { projectFileWritten };
}

/**
 * Production write path: conflict-check against the current layers, write
 * through omp's own persistence, invalidate derived caches, and answer
 * with a fresh snapshot (new revision) so the editor can keep editing.
 */
export async function applyConversationConfig(
  input: ConversationConfigPutRequest,
  session: ConversationConfigSession | null = null,
): Promise<ConversationConfigSnapshot> {
  const patch = validateConversationDefaultsPatch(input.defaults);
  if (input.scope !== "global" && input.scope !== "project") {
    throw new ConversationConfigError("Invalid scope");
  }
  const deps = await loadDeps(input.cwd);
  const currentRevision = conversationConfigRevision(readConversationScopes(deps));
  if (currentRevision !== input.baseRevision) {
    throw new ConversationConfigError(
      "Conversation configuration changed elsewhere. Reload before saving.",
      409,
    );
  }
  const { projectFileWritten } = await applyConversationDefaultsTo(deps, input.scope, patch);
  if (Object.hasOwn(patch, "modelSelector")) invalidateModelsCache();
  // Project thinking/plan writes bypass every live Settings instance's
  // project layer; drop the cached runtime so the next read rebuilds it
  // from disk (same precedent as lib/injection-settings.ts).
  if (projectFileWritten) invalidateOmpRuntime();
  return readConversationConfig(input.cwd, session);
}
