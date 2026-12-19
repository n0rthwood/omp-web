/**
 * #193 realtime voice input — live-text anchor for the composer textarea.
 *
 * While realtime transcription streams, the partial transcript is written into
 * a dedicated region ("anchor") at the caret. Every delta replaces that
 * region's content in place, so the live text behaves like a typing assistant
 * instead of appending line after line.
 *
 * Safety rules (owner contract):
 * - The anchor is only rewritten while the composer value still matches what
 *   this module last wrote around it: text before the anchor unchanged AND
 *   the region still containing the exact live text. Any user edit inside (or
 *   before) the anchor detaches it — user keystrokes are never overwritten.
 * - Typing after the anchor stays allowed: the tail is re-read from the
 *   current value on every update and preserved verbatim.
 * - The final polished text replaces the anchor region only while the anchor
 *   is still attached. A detached anchor leaves the user's text untouched.
 * - Nothing here ever sends; the text stays in the composer for review.
 *
 * Pure module: no React, no DOM. The caller reads the composer value and the
 * textarea selection, then commits the returned value and caret itself.
 */

/** A live-transcript region inside the composer value. */
export interface VoiceAnchor {
  /** Index where the live-text region starts in the composer value. */
  start: number;
  /** Index where the live-text region ends (exclusive). */
  end: number;
  /** The composer text immediately before the region, verified on each update. */
  before: string;
  /** The live text this module last wrote into the region. */
  text: string;
}

export interface VoiceAnchorUpdate {
  value: string;
  anchor: VoiceAnchor;
  /** Caret position to restore: the end of the (new) live-text region. */
  caret: number;
}

/**
 * Creates an anchor by inserting the first live text at the caret/selection,
 * mirroring the composer's plain-insert separator rule (a single space before
 * the text unless the preceding text is empty or already ends in whitespace).
 * Returns null when `initialText` is empty (nothing to anchor).
 */
export function createVoiceAnchor(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  initialText: string,
): VoiceAnchorUpdate | null {
  if (!initialText) return null;
  const start = Math.max(0, Math.min(selectionStart, value.length));
  const end = Math.max(start, Math.min(selectionEnd, value.length));
  const before = value.slice(0, start);
  const after = value.slice(end);
  const separator = before.length > 0 && !before.endsWith(" ") ? " " : "";
  const text = separator + initialText;
  const anchor: VoiceAnchor = { start, end: start + text.length, before, text };
  return { value: before + text + after, anchor, caret: anchor.end };
}

/**
 * Whether the anchor can still be trusted inside `value`: the text before the
 * region is unchanged and the region still holds exactly the text we wrote.
 * (The tail after the region is intentionally not compared — typing there is
 * a legitimate user edit that must survive anchor updates.)
 */
export function isVoiceAnchorIntact(anchor: VoiceAnchor, value: string): boolean {
  return (
    value.slice(0, anchor.start) === anchor.before
    && value.slice(anchor.start, anchor.start + anchor.text.length) === anchor.text
  );
}

/**
 * Replaces the anchor region with the next live text, preserving everything
 * before and after it. Returns null (detach) when the anchor is no longer
 * intact — the caller must then leave the user's text alone.
 */
export function applyVoiceAnchorUpdate(
  anchor: VoiceAnchor,
  value: string,
  nextText: string,
): VoiceAnchorUpdate | null {
  if (!nextText) return null;
  if (!isVoiceAnchorIntact(anchor, value)) return null;
  const after = value.slice(anchor.start + anchor.text.length);
  const next: VoiceAnchor = {
    start: anchor.start,
    end: anchor.start + nextText.length,
    before: anchor.before,
    text: nextText,
  };
  return { value: anchor.before + nextText + after, anchor: next, caret: next.end };
}

/**
 * Final step: replaces the anchor region with the finished transcript and
 * dissolves the anchor. Returns null when the anchor was detached (the user
 * edited the region) — the caller keeps the user's text as-is.
 */
export function applyVoiceAnchorFinal(
  anchor: VoiceAnchor,
  value: string,
  finalText: string,
): { value: string; caret: number } | null {
  if (!isVoiceAnchorIntact(anchor, value)) return null;
  const after = value.slice(anchor.start + anchor.text.length);
  return { value: anchor.before + finalText + after, caret: anchor.start + finalText.length };
}
