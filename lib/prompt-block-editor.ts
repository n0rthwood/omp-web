/**
 * Per-block system-prompt editing (#185 follow-up), browser-safe pure helpers.
 *
 * The SDK (19.4.11) only exposes two patch-free override seams that reach the
 * main conversation prompt:
 *  - replace the whole base template (managed `baseTemplate`, rendered via the
 *    SDK-native `systemPromptTemplate` option), and
 *  - append extra instructions at the very end of the prompt (managed
 *    `append`, added via `before_agent_start` as the final block).
 * Blocks 1..n originate from SDK-internal templates / capability files, so
 * per-block replacement is NOT supported without patching the SDK. This module
 * encodes that matrix so the editor UI can only ever offer honest modes.
 */
import type { PromptCatalog, PromptKey, PromptSaveRequest, PromptScope } from "./prompt-types";

export type PromptBlockEditMode = "replace-base" | "append";
export type PromptBlockOriginKind = "base-template" | "sdk-source";

export interface PromptBlockEditTarget {
  /** Zero-based index into the rendered system prompt blocks. */
  blockIndex: number;
  originKind: PromptBlockOriginKind;
  /** Every SDK-allowed edit mode for this block, in display order. */
  modes: readonly PromptBlockEditMode[];
  /** Mode selected by default when the editor opens. */
  defaultMode: PromptBlockEditMode;
}

/**
 * Block→mode matrix (verified against SDK 19.4.11):
 *  - block 0 (base template render): replace-base OR append;
 *  - blocks 1..n (SDK-internal sources): append only, forced to the end.
 */
export function derivePromptBlockEditTarget(blockIndex: number): PromptBlockEditTarget {
  if (!Number.isInteger(blockIndex) || blockIndex < 0) {
    throw new RangeError(`Invalid system prompt block index: ${blockIndex}`);
  }
  if (blockIndex === 0) {
    return { blockIndex, originKind: "base-template", modes: ["replace-base", "append"], defaultMode: "replace-base" };
  }
  return { blockIndex, originKind: "sdk-source", modes: ["append"], defaultMode: "append" };
}

/** Managed profile key backing each edit mode (existing profile save API). */
export function promptKeyForBlockEditMode(mode: PromptBlockEditMode): Extract<PromptKey, "baseTemplate" | "append"> {
  return mode === "replace-base" ? "baseTemplate" : "append";
}

const PLACEHOLDER_PATTERN = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g;

function normalizePlaceholder(raw: string): string {
  const inner = raw.slice(2, -2).replace(/\s+/g, " ").trim();
  return raw.startsWith("{{") ? "{{ " + inner + " }}" : "{% " + inner + " %}";
}

/**
 * Unique template placeholders (`{{ ... }}` / `{% ... %}`) in first-seen order,
 * whitespace-normalized so reformatting an expression does not read as removed.
 */
export function extractTemplatePlaceholders(text: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const match of text.matchAll(PLACEHOLDER_PATTERN)) {
    const normalized = normalizePlaceholder(match[0]);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

/** Placeholders present in `original` but missing from `edited` (order preserved). */
export function missingTemplatePlaceholders(original: string, edited: string): string[] {
  const editedSet = new Set(extractTemplatePlaceholders(edited));
  return extractTemplatePlaceholders(original).filter((placeholder) => !editedSet.has(placeholder));
}

/** Installed SDK base template source (`sdk:base`) from a prompt catalog, if present. */
export function sdkBaseTemplateText(catalog: PromptCatalog): string {
  return catalog.sources.find((source) => source.id === "sdk:base")?.content ?? "";
}

/**
 * Initial editor text for a mode/scope.
 * replace-base mirrors PromptsConfig inheritance: the scope's own saved value
 * wins, then (for project scope) the global value, then the SDK default —
 * replacing must start from template source so placeholders survive.
 * append ALWAYS starts empty: it writes NEW text that is force-appended to
 * the very end of the prompt. Seeding it from the saved managed append made
 * the box look like it contained the block's original text and made saving
 * silently REPLACE the saved append (owner-reported confusion, 2026-12-14).
 * The rendered block shown in the transcript is never used as a seed.
 */
export function seedPromptBlockEditorText(catalog: PromptCatalog, scope: PromptScope, mode: PromptBlockEditMode): string {
  if (mode === "append") return "";
  const own = catalog.scopes[scope]?.values.baseTemplate;
  if (own !== undefined) return own;
  if (scope === "project") {
    const inherited = catalog.scopes.global.values.baseTemplate;
    if (inherited !== undefined) return inherited;
  }
  return sdkBaseTemplateText(catalog);
}

/** Saved managed append for a scope (own value, or global inherited), for hints only. */
export function savedAppendText(catalog: PromptCatalog, scope: PromptScope): string {
  const own = catalog.scopes[scope]?.values.append;
  if (own !== undefined) return own;
  if (scope === "project") return catalog.scopes.global.values.append ?? "";
  return "";
}

/** Build the existing profile save request for one block edit. */
export function buildPromptBlockSaveRequest(input: {
  cwd?: string | null;
  scope: PromptScope;
  etag: string;
  mode: PromptBlockEditMode;
  text: string;
}): PromptSaveRequest {
  return {
    cwd: input.cwd ?? null,
    scope: input.scope,
    etag: input.etag,
    values: { [promptKeyForBlockEditMode(input.mode)]: input.text },
  };
}
