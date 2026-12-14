/**
 * Complete rendered system prompt at the top of the chat transcript (#185
 * follow-up). Browser-safe: pure types + synthesis helpers, no node:fs.
 *
 * The rendered blocks come from the session host capture — live via
 * `get_prompt_inspection`, or the persisted `<sessionFile>.prompt-blocks.json`
 * sidecar written by that capture (lib/prompt-blocks.ts, server-only). They
 * ride on `SessionContext.systemPrompt`, NOT in `messages`: `entryIds` must
 * stay parallel to the journal-backed `messages` (fork, branch navigation and
 * history paging all key off that invariant), so the transcript renders this
 * as its own first block above the journal messages. The journal's
 * eager-task-prelude fragment stays where it is — it is a genuine instruction
 * message, just no longer mistaken for the whole system prompt.
 */
import type { PromptBlocksSource } from "./prompt-types";
import type { CustomMessage } from "./types";

/** Synthetic customType for the synthesized full-system-prompt message. */
export const SYSTEM_PROMPT_MESSAGE_TYPE = "omp-web-system-prompt";
/** DOM/outline anchor id for the synthesized block (never a journal id). */
export const SYSTEM_PROMPT_ENTRY_ID = "__omp_system_prompt__";

export interface TranscriptSystemPrompt {
  /** Rendered system prompt blocks, in order. Empty = not captured. */
  blocks: string[];
  source: PromptBlocksSource;
  /** ISO capture time (sidecar) when known. */
  capturedAt?: string;
  /** True when the retained capture was byte-capped (#185 sidecar cap). */
  truncated?: boolean;
}

/** Bounded outline/preview marker for the synthetic entry. */
export function systemPromptPreviewText(prompt: TranscriptSystemPrompt): string {
  for (const block of prompt.blocks) {
    const line = block.split("\n").map((l) => l.trim()).find(Boolean);
    if (line) return line.length > 120 ? `${line.slice(0, 120)}...` : line;
  }
  return "";
}

/**
 * Synthesize the full-system-prompt message rendered at the conversation top.
 * Blocks ride in `details` (structured, ordered); `content` carries a plain
 * preview line so generic copy/search paths still see something sensible.
 * Empty blocks synthesize the honest "not captured" variant (source journal).
 */
export function buildSystemPromptMessage(prompt: TranscriptSystemPrompt): CustomMessage {
  const blocks = prompt.blocks.filter((b) => typeof b === "string");
  return {
    role: "custom",
    customType: SYSTEM_PROMPT_MESSAGE_TYPE,
    content: systemPromptPreviewText({ ...prompt, blocks }),
    display: true,
    details: {
      blocks,
      source: prompt.source,
      ...(prompt.capturedAt ? { capturedAt: prompt.capturedAt } : {}),
      ...(prompt.truncated ? { truncated: true } : {}),
    },
  };
}

/** Validate a CustomMessage's details back into a TranscriptSystemPrompt. */
export function parseSystemPromptDetails(details: unknown): TranscriptSystemPrompt | null {
  if (!details || typeof details !== "object") return null;
  const parsed = details as Record<string, unknown>;
  if (!Array.isArray(parsed.blocks) || parsed.blocks.some((b) => typeof b !== "string")) return null;
  const source = parsed.source === "live" || parsed.source === "persisted" ? parsed.source : "journal";
  return {
    blocks: parsed.blocks as string[],
    source,
    ...(typeof parsed.capturedAt === "string" && parsed.capturedAt ? { capturedAt: parsed.capturedAt } : {}),
    ...(parsed.truncated === true ? { truncated: true as const } : {}),
  };
}
