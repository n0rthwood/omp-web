// Client-safe wire types for the conversation-configuration aggregate
// (issue #186 feature A). The editor in the composer fetches these from
// `GET /api/conversation-config` and persists defaults with
// `PUT /api/conversation-config`; the server implementation lives in
// lib/conversation-config.ts and must never be imported by client code.
import type { ToolPreset } from "./tool-presets";

/** Which persisted layer a defaults write targets. */
export type ConversationConfigScope = "global" | "project";

/**
 * One settings layer's raw configured values. `null` means "not configured
 * at this layer" — the next layer down (or the schema default) supplies the
 * effective value. These are omp's own settings (`modelRoles.default`,
 * `defaultThinkingLevel`, `plan.enabled`, `plan.defaultOnStartup`) plus the
 * web-owned tool-preset default store.
 */
export interface ConversationScopeValues {
  /** Raw `modelRoles.default` selector text at this layer. */
  modelSelector: string | null;
  /**
   * Raw `defaultThinkingLevel` at this layer. omp's enum admits
   * `minimal|low|medium|high|xhigh|max|auto` — deliberately NOT `off`, which
   * is a per-session level only.
   */
  thinkingLevel: string | null;
  planEnabled: boolean | null;
  planDefaultOnStartup: boolean | null;
  /** Web-owned tool-default store value at this layer. */
  toolPreset: ToolPreset | null;
}

/** What a brand-new conversation in `cwd` will actually start with. */
export interface ConversationConfigEffective {
  /** Effective `modelRoles.default` selector, or null when unconfigured. */
  modelSelector: string | null;
  /** The model startup resolves for a new conversation, if any. */
  model: { provider: string; modelId: string } | null;
  /**
   * Thinking level a new conversation starts with: an `enabledModels`
   * `:level` pin for the effective model wins, otherwise the effective
   * `defaultThinkingLevel` (`"auto"` = omp picks per model).
   */
  thinkingLevel: string;
  planEnabled: boolean;
  planDefaultOnStartup: boolean;
  /** Whether the next new conversation in `cwd` starts in plan mode. */
  startsInPlan: boolean;
  /** Effective tool preset for a new conversation. */
  toolPreset: ToolPreset;
  /** Thinking levels the effective model supports (editor affordance). */
  thinkingLevels: string[];
}

/** Live state of the conversation the editor was opened from, when known. */
export interface ConversationConfigSession {
  id: string;
  /** Whether a session host currently answers for this conversation. */
  live: boolean;
  model: { provider: string; modelId: string } | null;
  thinkingLevel: string | null;
  planMode: { enabled: boolean; planFilePath?: string; available: boolean } | null;
  toolPreset: ToolPreset | null;
}

/**
 * Authoritative snapshot returned by GET (and re-returned after a PUT).
 * `revision` is the conflict token: a PUT must present the revision it
 * read, and the server refuses (409) when any layer changed underneath.
 */
export interface ConversationConfigSnapshot {
  cwd: string;
  revision: string;
  scopes: {
    global: ConversationScopeValues;
    /** Null only when no cwd was resolved (never for editor calls). */
    project: ConversationScopeValues | null;
  };
  effective: ConversationConfigEffective;
  /** Null for a brand-new chat with no session yet. */
  session: ConversationConfigSession | null;
}

/**
 * Defaults to persist at one layer. Only keys present are written; a `null`
 * value clears that layer's configured value so the layer below (or the
 * schema default) takes over.
 */
export interface ConversationConfigDefaultsPatch {
  modelSelector?: string | null;
  thinkingLevel?: string | null;
  planEnabled?: boolean | null;
  planDefaultOnStartup?: boolean | null;
  toolPreset?: ToolPreset | null;
}

export interface ConversationConfigPutRequest {
  cwd: string;
  /** Revision from the GET the editor based its edits on. */
  baseRevision: string;
  scope: ConversationConfigScope;
  defaults: ConversationConfigDefaultsPatch;
}

/** Session thinking levels the composer/editor may apply immediately. */
export const CONVERSATION_THINKING_LEVELS = [
  "off", "minimal", "low", "medium", "high", "xhigh", "max",
] as const;
export type ConversationThinkingLevel = (typeof CONVERSATION_THINKING_LEVELS)[number];
