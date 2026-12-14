"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { apiPath } from "@/lib/api-path";
import {
  buildPromptBlockSaveRequest,
  derivePromptBlockEditTarget,
  missingTemplatePlaceholders,
  savedAppendText,
  seedPromptBlockEditorText,
  type PromptBlockEditMode,
} from "@/lib/prompt-block-editor";
import type { PromptCatalog, PromptScope } from "@/lib/prompt-types";

interface Props {
  blockIndex: number;
  cwd?: string | null;
  onClose: () => void;
}

async function responseJson<T>(response: Response): Promise<T> {
  const value = (await response.json()) as T & { error?: string };
  if (!response.ok) throw Object.assign(new Error(value.error ?? `HTTP ${response.status}`), { status: response.status });
  return value;
}

const backdropStyle: React.CSSProperties = {
  position: "fixed", inset: 0, zIndex: 90, display: "flex", alignItems: "center", justifyContent: "center",
  background: "rgba(0,0,0,0.45)", padding: 16,
};
const dialogStyle: React.CSSProperties = {
  width: "min(760px, 100%)", maxHeight: "calc(100vh - 32px)", display: "flex", flexDirection: "column",
  border: "1px solid var(--border)", borderRadius: 10, overflow: "hidden", background: "var(--bg)", color: "var(--text)",
  boxShadow: "0 18px 50px rgba(0,0,0,0.35)",
};
const noteStyle: React.CSSProperties = { padding: "8px 10px", borderRadius: 6, background: "var(--bg-subtle)", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 };
const warnStyle: React.CSSProperties = { ...noteStyle, background: "color-mix(in srgb, #d97706 14%, var(--bg-subtle))", color: "var(--text)" };
const buttonStyle: React.CSSProperties = { padding: "5px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontSize: 12 };
const primaryButtonStyle: React.CSSProperties = { ...buttonStyle, background: "var(--accent)", borderColor: "var(--accent)", color: "#fff", fontWeight: 650 };

/**
 * #185 follow-up: edit one rendered system-prompt block through the only
 * SDK-allowed, patch-free seams — replace the whole base template (block 0)
 * or append at the very end of the prompt (any block). Saves ride the existing
 * managed-profile API (`/api/prompts` → `savePromptDefaults`) under the
 * `baseTemplate` / `append` keys, so they apply to NEW conversations only.
 */
export function PromptBlockEditor({ blockIndex, cwd = null, onClose }: Props) {
  const { t } = useI18n();
  const target = useMemo(() => derivePromptBlockEditTarget(blockIndex), [blockIndex]);
  const [catalog, setCatalog] = useState<PromptCatalog | null>(null);
  const [scope, setScope] = useState<PromptScope>("global");
  const [mode, setMode] = useState<PromptBlockEditMode>(target.defaultMode);
  const [text, setText] = useState("");
  const [seedText, setSeedText] = useState("");
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const seededForRef = useRef("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
      const next = await responseJson<PromptCatalog>(await fetch(apiPath(`/api/prompts${query}`), { cache: "no-store" }));
      setCatalog(next);
      setError("");
      return next;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      setLoading(false);
    }
  }, [cwd]);

  useEffect(() => { void load(); }, [load]);

  // Seed from the catalog's template/saved source (never from the rendered
  // block text). Reseeds when scope/mode changes: this dialog edits exactly
  // one managed key, so the previous key's draft is not carried across.
  useEffect(() => {
    if (!catalog) return;
    const seedKey = `${scope}:${mode}`;
    if (seededForRef.current === seedKey) return;
    seededForRef.current = seedKey;
    const seed = seedPromptBlockEditorText(catalog, scope, mode);
    setSeedText(seed);
    setText(seed);
    setSaved(false);
  }, [catalog, scope, mode]);

  useEffect(() => {
    if (scope === "project" && catalog && !catalog.scopes.project) setScope("global");
  }, [catalog, scope]);

  const close = useCallback(() => { if (!saving) onClose(); }, [onClose, saving]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [close]);

  const projectDisabled = !cwd || (catalog !== null && !catalog.scopes.project);
  const missingPlaceholders = mode === "replace-base" ? missingTemplatePlaceholders(seedText, text) : [];
  const baseEmpty = mode === "replace-base" && text.trim().length === 0;
  const existingAppend = catalog !== null && mode === "append" ? savedAppendText(catalog, scope) : "";
  const hasExistingAppend = existingAppend.trim().length > 0;
  const canSave = catalog !== null && !saving && !saved && !baseEmpty && !loading;

  const save = async () => {
    const scoped = catalog?.scopes[scope];
    if (!scoped || !canSave) return;
    setSaving(true);
    setError("");
    try {
      const request = buildPromptBlockSaveRequest({ cwd, scope, etag: scoped.etag, mode, text });
      const next = await responseJson<PromptCatalog>(await fetch(apiPath("/api/prompts"), {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request),
      }));
      setCatalog(next);
      // Keep the seed key pinned so the seed effect no-ops on this catalog
      // change; the saved text becomes the new seed and the success notice shows.
      seededForRef.current = `${scope}:${mode}`;
      setSeedText(text);
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const refreshStored = async () => {
    seededForRef.current = "";
    setSaved(false);
    await load();
  };

  const switchScope = (next: PromptScope) => {
    if (saving || next === scope) return;
    setScope(next);
    setError("");
  };

  const switchMode = (next: PromptBlockEditMode) => {
    if (saving || next === mode) return;
    setMode(next);
    setError("");
  };

  return (
    <div style={backdropStyle} onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("systemPrompt.editBlockTitle", { index: blockIndex + 1 })}
        data-testid="prompt-block-editor"
        style={dialogStyle}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)" }}>
          <strong style={{ fontSize: 13 }}>{t("systemPrompt.editBlockTitle", { index: blockIndex + 1 })}</strong>
          <span style={{ color: "var(--text-dim)", fontSize: 11 }}>
            {t(target.originKind === "base-template" ? "systemPrompt.originBase" : "systemPrompt.originSdk")}
          </span>
          <button type="button" style={{ ...buttonStyle, marginLeft: "auto" }} onClick={close} disabled={saving}>
            {t("i18n.cancel")}
          </button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: 12, overflowY: "auto" }}>
          {saved ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <p style={noteStyle} role="status">{t("prompts.saved")}</p>
              <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 12 }}>{t("systemPrompt.openPromptsHint")}</p>
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="button" style={primaryButtonStyle} onClick={onClose}>{t("i18n.saved")}</button>
              </div>
            </div>
          ) : (
            <>
              {target.originKind === "sdk-source" && <p style={warnStyle} role="note">{t("systemPrompt.sdkSourceNote")}</p>}

              <fieldset style={{ border: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
                <legend style={{ color: "var(--text-muted)", fontSize: 12, fontWeight: 650, marginBottom: 4 }}>{t("systemPrompt.editMode")}</legend>
                {target.modes.map((candidate) => (
                  <label key={candidate} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12, cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="prompt-block-edit-mode"
                      checked={mode === candidate}
                      disabled={saving}
                      onChange={() => switchMode(candidate)}
                      style={{ marginTop: 2 }}
                    />
                    <span>
                      <strong>{t(candidate === "replace-base" ? "systemPrompt.modeReplaceBase" : "systemPrompt.modeAppend")}</strong>
                      <span style={{ display: "block", color: "var(--text-muted)", lineHeight: 1.5 }}>
                        {t(candidate === "replace-base" ? "systemPrompt.modeReplaceBaseHint" : "systemPrompt.modeAppendHint")}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>

              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }} role="group" aria-label={t("prompts.source")}>
                <span style={{ color: "var(--text-muted)", fontSize: 12 }}>{t("prompts.source")}:</span>
                {(["global", "project"] as const).map((candidate) => (
                  <button
                    key={candidate}
                    type="button"
                    aria-pressed={scope === candidate}
                    disabled={saving || (candidate === "project" && projectDisabled)}
                    title={candidate === "project" && projectDisabled ? t("prompts.selectProject") : undefined}
                    onClick={() => switchScope(candidate)}
                    style={{ ...buttonStyle, ...(scope === candidate ? { borderColor: "var(--accent)", color: "var(--accent)", fontWeight: 650 } : {}) }}
                  >
                    {t(candidate === "global" ? "prompts.global" : "prompts.project")}
                  </button>
                ))}
                {catalog && (
                  <span style={{ color: "var(--text-dim)", fontSize: 11 }}>
                    SDK {catalog.sdkVersion}
                  </span>
                )}
              </div>

              {mode === "replace-base" && <p style={noteStyle}>{t("systemPrompt.baseReplaceNote")}</p>}
              {hasExistingAppend && <p style={noteStyle}>{t("systemPrompt.appendExistingNote")}</p>}
              {missingPlaceholders.length > 0 && (
                <p style={warnStyle} role="alert">
                  {t("systemPrompt.placeholdersMissing", { count: missingPlaceholders.length, list: missingPlaceholders.slice(0, 8).join(", ") })}
                  {missingPlaceholders.length > 8 ? ` … (+${missingPlaceholders.length - 8})` : ""}
                </p>
              )}
              {baseEmpty && catalog && <p style={warnStyle} role="alert">{t("systemPrompt.emptyBaseHint")}</p>}
              {error && (
                <div style={warnStyle} role="alert">
                  <span>{error}</span>{" "}
                  <button type="button" style={buttonStyle} onClick={() => void refreshStored()} disabled={saving}>
                    {t("prompts.refreshStored")}
                  </button>
                </div>
              )}

              {loading && !catalog ? (
                <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 12 }}>{t("prompts.loading")}</p>
              ) : (
                <textarea
                  aria-label={t("systemPrompt.editBlockTitle", { index: blockIndex + 1 })}
                  spellCheck={false}
                  value={text}
                  disabled={!catalog || saving}
                  onChange={(event) => setText(event.target.value)}
                  style={{
                    width: "100%", minHeight: 260, resize: "vertical", padding: "9px 10px", boxSizing: "border-box",
                    border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)", color: "var(--text)",
                    fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.55,
                  }}
                />
              )}
              <p style={{ margin: 0, color: "var(--text-dim)", fontSize: 11 }}>{t("prompts.existingUnchanged")}</p>
            </>
          )}
        </div>

        {!saved && (
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "10px 12px", borderTop: "1px solid var(--border)", background: "var(--bg-panel)" }}>
            <button type="button" style={buttonStyle} onClick={close} disabled={saving}>{t("i18n.cancel")}</button>
            <button type="button" style={primaryButtonStyle} onClick={() => void save()} disabled={!canSave}>
              {t(saving ? "prompts.saving" : "prompts.save")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
