"use client";

// Conversation-level aggregate editor (issue #186 feature A), opened from
// the composer's mode row. On every open it fetches the authoritative
// snapshot from GET /api/conversation-config — nothing is seeded from
// browser state — and lets the owner adjust:
//   * this conversation now (model / plan mode / thinking / tools, applied
//     through the composer's existing handlers), and
//   * defaults for future conversations at global or project scope
//     (persisted via PUT with the snapshot revision as conflict token).
// Only defaults fields the owner actually touched are sent, so raw values
// this UI cannot represent (e.g. glob model selectors) are never clobbered.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { apiPath } from "@/lib/api-path";
import type {
  ConversationConfigDefaultsPatch,
  ConversationConfigScope,
  ConversationConfigSnapshot,
  ConversationScopeValues,
} from "@/lib/conversation-config-types";
import type { ToolPreset } from "@/lib/tool-presets";

export interface ConversationConfigEditorModelOption {
  id: string;
  name: string;
  provider: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** Working directory the snapshot/defaults scope to; null hides the editor entry. */
  cwd: string | null;
  /** Live session id, or null for a brand-new chat. */
  sessionId: string | null;
  modelList?: ConversationConfigEditorModelOption[];
  onModelChange?: (provider: string, modelId: string) => void;
  onThinkingLevelChange?: (level: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") => void;
  onToolPresetChange?: (preset: ToolPreset) => void;
  onSetPlanMode?: (enabled: boolean) => void | Promise<unknown>;
}

const CONVERSATION_THINKING_LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const DEFAULT_THINKING_LEVELS = ["auto", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const TOOL_PRESET_VALUES: ToolPreset[] = ["none", "default", "full"];

type ThinkingOption = (typeof CONVERSATION_THINKING_LEVELS)[number];

interface DefaultsDraft {
  modelSelector: string;
  thinkingLevel: string;
  planEnabled: string;
  planDefaultOnStartup: string;
  toolPreset: string;
}

type DefaultsDirty = Record<keyof DefaultsDraft, boolean>;

const NO_DIRTY: DefaultsDirty = {
  modelSelector: false, thinkingLevel: false, planEnabled: false, planDefaultOnStartup: false, toolPreset: false,
};

function draftFromScope(scope: ConversationScopeValues): DefaultsDraft {
  return {
    modelSelector: scope.modelSelector ?? "",
    thinkingLevel: scope.thinkingLevel ?? "",
    planEnabled: scope.planEnabled === null ? "" : String(scope.planEnabled),
    planDefaultOnStartup: scope.planDefaultOnStartup === null ? "" : String(scope.planDefaultOnStartup),
    toolPreset: scope.toolPreset ?? "",
  };
}

function modelKey(model: { provider: string; modelId: string } | null | undefined): string {
  return model ? `${model.provider}/${model.modelId}` : "";
}

function splitModelKey(key: string): { provider: string; modelId: string } | null {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return null;
  return { provider: key.slice(0, slash), modelId: key.slice(slash + 1) };
}

const rowStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: 8, marginTop: 8 };
const labelStyle: React.CSSProperties = { width: 150, flexShrink: 0, fontSize: 12, color: "var(--text-muted)" };
const selectStyle: React.CSSProperties = {
  flex: 1, minWidth: 0, background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border)",
  borderRadius: 6, padding: "5px 8px", fontSize: 12,
};
const hintStyle: React.CSSProperties = { fontSize: 10.5, color: "var(--text-dim)", marginTop: 3, marginLeft: 158 };
const sectionTitleStyle: React.CSSProperties = { fontSize: 12, fontWeight: 700, color: "var(--text)", marginTop: 18 };

export function ConversationConfigEditor(props: Props) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<ConversationConfigSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [scope, setScope] = useState<ConversationConfigScope>("project");
  const [convModel, setConvModel] = useState("");
  const [convThinking, setConvThinking] = useState<ThinkingOption>("auto");
  const [convPlan, setConvPlan] = useState(false);
  const [convTools, setConvTools] = useState<ToolPreset>("default");
  const [draft, setDraft] = useState<DefaultsDraft>({
    modelSelector: "", thinkingLevel: "", planEnabled: "", planDefaultOnStartup: "", toolPreset: "",
  });
  const [dirty, setDirty] = useState<DefaultsDirty>(NO_DIRTY);
  // Values the conversation controls were seeded with, for diff-on-apply.
  const convSeedRef = useRef({ model: "", thinking: "auto" as ThinkingOption, plan: false, tools: "default" as ToolPreset });

  const seedFromSnapshot = useCallback((snap: ConversationConfigSnapshot, activeScope: ConversationConfigScope) => {
    const session = snap.session;
    const model = session?.live && session.model ? session.model : snap.effective.model;
    const thinking = (session?.live && session.thinkingLevel ? session.thinkingLevel : snap.effective.thinkingLevel) as ThinkingOption;
    const plan = session?.live && session.planMode ? session.planMode.enabled : snap.effective.startsInPlan;
    const tools = (session?.live && session.toolPreset ? session.toolPreset : snap.effective.toolPreset) as ToolPreset;
    convSeedRef.current = { model: modelKey(model), thinking, plan, tools };
    setConvModel(modelKey(model));
    setConvThinking(thinking);
    setConvPlan(plan);
    setConvTools(tools);
    const layer = activeScope === "project" ? snap.scopes.project : snap.scopes.global;
    setDraft(layer ? draftFromScope(layer) : draftFromScope(snap.scopes.global));
    setDirty(NO_DIRTY);
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!props.cwd) return;
    setLoadError(null);
    setSnapshot(null);
    try {
      const params = new URLSearchParams({ cwd: props.cwd });
      if (props.sessionId) params.set("sessionId", props.sessionId);
      const res = await fetch(apiPath(`/api/conversation-config?${params.toString()}`), {
        cache: "no-store",
        signal,
      });
      if (!res.ok) {
        // Surface the server's own reason (e.g. "cwd does not exist: …"
        // for a deleted session directory) instead of a bare HTTP code.
        const body = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      const snap = await res.json() as ConversationConfigSnapshot;
      if (signal?.aborted) return;
      setSnapshot(snap);
      seedFromSnapshot(snap, props.cwd ? "project" : "global");
      setScope(props.cwd ? "project" : "global");
    } catch (error) {
      if (signal?.aborted) return;
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [props.cwd, props.sessionId, seedFromSnapshot]);

  // Authoritative fetch on every open — never browser-seeded state.
  useEffect(() => {
    if (!props.open) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [props.open, load]);

  const switchScope = (next: ConversationConfigScope) => {
    setScope(next);
    if (!snapshot) return;
    const layer = next === "project" ? snapshot.scopes.project : snapshot.scopes.global;
    setDraft(layer ? draftFromScope(layer) : draftFromScope(snapshot.scopes.global));
    setDirty(NO_DIRTY);
  };

  if (!props.open) return null;

  const session = snapshot?.session ?? null;
  const sessionLive = session?.live === true;
  const conversationEditable = !session || sessionLive;
  const planAvailable = session?.planMode?.available ?? snapshot?.effective.planEnabled ?? false;

  const buildDefaultsPatch = (): ConversationConfigDefaultsPatch => {
    const patch: ConversationConfigDefaultsPatch = {};
    if (dirty.modelSelector) patch.modelSelector = draft.modelSelector.trim() || null;
    if (dirty.thinkingLevel) patch.thinkingLevel = draft.thinkingLevel || null;
    if (dirty.planEnabled) patch.planEnabled = draft.planEnabled === "" ? null : draft.planEnabled === "true";
    if (dirty.planDefaultOnStartup) patch.planDefaultOnStartup = draft.planDefaultOnStartup === "" ? null : draft.planDefaultOnStartup === "true";
    if (dirty.toolPreset) patch.toolPreset = (draft.toolPreset || null) as ToolPreset | null;
    return patch;
  };

  const apply = async () => {
    if (!snapshot || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const patch = buildDefaultsPatch();
      if (props.cwd && Object.keys(patch).length > 0) {
        const res = await fetch(apiPath("/api/conversation-config"), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            cwd: props.cwd,
            baseRevision: snapshot.revision,
            scope,
            defaults: patch,
            ...(props.sessionId ? { sessionId: props.sessionId } : {}),
          }),
        });
        if (res.status === 409) {
          setSaveError(t("convConfig.conflict"));
          return;
        }
        if (!res.ok) {
          const body = await res.json().catch(() => null) as { error?: string } | null;
          throw new Error(body?.error ?? `HTTP ${res.status}`);
        }
      }
      // Conversation applies ride the composer's existing handlers (the
      // same commands the inline pickers use), diffed against the seed.
      if (conversationEditable) {
        const seed = convSeedRef.current;
        const nextModel = splitModelKey(convModel);
        if (nextModel && convModel !== seed.model) props.onModelChange?.(nextModel.provider, nextModel.modelId);
        if (convThinking !== seed.thinking) props.onThinkingLevelChange?.(convThinking);
        if (convTools !== seed.tools) props.onToolPresetChange?.(convTools);
        if (convPlan !== seed.plan && (!convPlan || planAvailable)) await props.onSetPlanMode?.(convPlan);
      }
      props.onClose();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const modelOptions = props.modelList ?? [];
  const convModelKnown = modelOptions.some((option) => modelKey({ provider: option.provider, modelId: option.id }) === convModel);
  const thinkingOptions = CONVERSATION_THINKING_LEVELS.filter((level) => {
    if (!snapshot || convModel !== modelKey(snapshot.effective.model)) return true;
    if (level === "auto") return true;
    return snapshot.effective.thinkingLevels.length === 0 || snapshot.effective.thinkingLevels.includes(level);
  });
  if (!thinkingOptions.includes(convThinking)) thinkingOptions.push(convThinking);


  const fmtValue = (value: string | boolean | null): string => (value === null ? t("convConfig.unset") : String(value));
  const layerHint = (field: keyof ConversationScopeValues): string => {
    if (!snapshot) return "";
    return `${t("convConfig.globalValue")}: ${fmtValue(snapshot.scopes.global[field] as string | boolean | null)}`
      + ` · ${t("convConfig.projectValue")}: ${fmtValue((snapshot.scopes.project?.[field] ?? null) as string | boolean | null)}`
      + ` · ${t("convConfig.effective")}: ${fmtValue(effectiveField(snapshot, field))}`;
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("convConfig.title")}
      style={{
        position: "fixed", inset: 0, zIndex: 200, background: "rgba(0,0,0,0.45)",
        display: "flex", alignItems: "center", justifyContent: "center", padding: 16,
      }}
      onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}
    >
      <div style={{
        background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 10,
        boxShadow: "0 12px 40px rgba(0,0,0,0.35)", width: "min(620px, 100%)",
        maxHeight: "88vh", overflowY: "auto", padding: "18px 20px",
      }}>
        <div style={{ fontSize: 15, fontWeight: 700 }}>{t("convConfig.title")}</div>
        <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 4 }}>{t("convConfig.subtitle")}</div>

        {!snapshot && !loadError && (
          <div style={{ marginTop: 20, fontSize: 12, color: "var(--text-muted)" }}>{t("convConfig.loading")}</div>
        )}
        {loadError && (
          <div style={{ marginTop: 20 }}>
            <div role="alert" style={{ fontSize: 12, color: "#e5484d" }}>
              {t("convConfig.loadError")}: {loadError}
            </div>
            <button type="button" onClick={() => void load()} style={actionButtonStyle}>
              {t("convConfig.reload")}
            </button>
          </div>
        )}

        {snapshot && (
          <>
            <div style={sectionTitleStyle}>{t("convConfig.thisConversation")}</div>
            {session && !sessionLive && (
              <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 4 }}>{t("convConfig.sessionNotLive")}</div>
            )}
            <fieldset disabled={!conversationEditable} style={{ border: "none", padding: 0, margin: 0 }}>
              <div style={rowStyle}>
                <label style={labelStyle} htmlFor="conv-config-model">{t("convConfig.model")}</label>
                <select id="conv-config-model" style={selectStyle} value={convModel} onChange={(e) => setConvModel(e.target.value)}>
                  {!convModelKnown && convModel && <option value={convModel}>{convModel}</option>}
                  {modelOptions.map((option) => (
                    <option key={`${option.provider}/${option.id}`} value={`${option.provider}/${option.id}`}>
                      {option.name || option.id} ({option.provider}/{option.id})
                    </option>
                  ))}
                </select>
              </div>
              <div style={rowStyle}>
                <span style={labelStyle}>{t("convConfig.mode")}</span>
                <label style={{ fontSize: 12, display: "flex", gap: 5, alignItems: "center" }}>
                  <input type="radio" name="conv-config-mode" checked={!convPlan} onChange={() => setConvPlan(false)} />
                  {t("chat.modeExecute")}
                </label>
                <label style={{ fontSize: 12, display: "flex", gap: 5, alignItems: "center" }}>
                  <input
                    type="radio" name="conv-config-mode" checked={convPlan} disabled={!planAvailable}
                    onChange={() => setConvPlan(true)}
                  />
                  {t("chat.planModeOn")}
                </label>
                {!planAvailable && <span style={{ fontSize: 10.5, color: "var(--text-dim)" }}>{t("convConfig.planUnavailable")}</span>}
              </div>
              <div style={rowStyle}>
                <label style={labelStyle} htmlFor="conv-config-thinking">{t("convConfig.thinking")}</label>
                <select id="conv-config-thinking" style={selectStyle} value={convThinking} onChange={(e) => setConvThinking(e.target.value as ThinkingOption)}>
                  {thinkingOptions.map((level) => (
                    <option key={level} value={level}>{level}</option>
                  ))}
                </select>
              </div>
              <div style={rowStyle}>
                <label style={labelStyle} htmlFor="conv-config-tools">{t("convConfig.tools")}</label>
                <select id="conv-config-tools" style={selectStyle} value={convTools} onChange={(e) => setConvTools(e.target.value as ToolPreset)}>
                  {TOOL_PRESET_VALUES.map((preset) => (
                    <option key={preset} value={preset}>
                      {preset === "none" ? t("convConfig.toolsOff") : preset === "default" ? t("convConfig.toolsDefault") : t("convConfig.toolsFull")}
                    </option>
                  ))}
                </select>
              </div>
            </fieldset>

            <div style={sectionTitleStyle}>{t("convConfig.defaults")}</div>
            <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
              {(["global", "project"] as ConversationConfigScope[]).map((candidate) => (
                <button
                  key={candidate}
                  type="button"
                  disabled={candidate === "project" && !props.cwd}
                  aria-pressed={scope === candidate}
                  onClick={() => switchScope(candidate)}
                  style={{
                    padding: "4px 12px", fontSize: 12, borderRadius: 999, cursor: "pointer",
                    border: `1px solid ${scope === candidate ? "var(--accent)" : "var(--border)"}`,
                    background: scope === candidate ? "color-mix(in srgb, var(--accent) 12%, transparent)" : "none",
                    color: scope === candidate ? "var(--accent)" : "var(--text-muted)",
                    opacity: candidate === "project" && !props.cwd ? 0.5 : 1,
                  }}
                >
                  {candidate === "global" ? t("convConfig.scopeGlobal") : t("convConfig.scopeProject")}
                </button>
              ))}
            </div>

            <div style={rowStyle}>
              <label style={labelStyle} htmlFor="conv-config-def-model">{t("convConfig.model")}</label>
              <input
                id="conv-config-def-model" style={selectStyle} value={draft.modelSelector}
                placeholder={t("convConfig.modelSelectorHint")}
                onChange={(e) => { setDraft((d) => ({ ...d, modelSelector: e.target.value })); setDirty((d) => ({ ...d, modelSelector: true })); }}
              />
            </div>
            <div style={hintStyle}>{layerHint("modelSelector")}</div>

            <div style={rowStyle}>
              <label style={labelStyle} htmlFor="conv-config-def-thinking">{t("convConfig.thinking")}</label>
              <select
                id="conv-config-def-thinking" style={selectStyle} value={draft.thinkingLevel}
                onChange={(e) => { setDraft((d) => ({ ...d, thinkingLevel: e.target.value })); setDirty((d) => ({ ...d, thinkingLevel: true })); }}
              >
                <option value="">{t("convConfig.unset")}</option>
                {DEFAULT_THINKING_LEVELS.map((level) => (
                  <option key={level} value={level}>{level}</option>
                ))}
              </select>
            </div>
            <div style={hintStyle}>{t("convConfig.thinkingDefaultHint")} · {layerHint("thinkingLevel")}</div>

            <div style={rowStyle}>
              <label style={labelStyle} htmlFor="conv-config-def-plan-enabled">{t("convConfig.planEnabled")}</label>
              <select
                id="conv-config-def-plan-enabled" style={selectStyle} value={draft.planEnabled}
                onChange={(e) => { setDraft((d) => ({ ...d, planEnabled: e.target.value })); setDirty((d) => ({ ...d, planEnabled: true })); }}
              >
                <option value="">{t("convConfig.unset")}</option>
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            </div>
            <div style={hintStyle}>{layerHint("planEnabled")}</div>

            <div style={rowStyle}>
              <label style={labelStyle} htmlFor="conv-config-def-plan-startup">{t("convConfig.planDefaultOnStartup")}</label>
              <select
                id="conv-config-def-plan-startup" style={selectStyle} value={draft.planDefaultOnStartup}
                onChange={(e) => { setDraft((d) => ({ ...d, planDefaultOnStartup: e.target.value })); setDirty((d) => ({ ...d, planDefaultOnStartup: true })); }}
              >
                <option value="">{t("convConfig.unset")}</option>
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            </div>
            <div style={hintStyle}>{layerHint("planDefaultOnStartup")}</div>

            <div style={rowStyle}>
              <label style={labelStyle} htmlFor="conv-config-def-tools">{t("convConfig.tools")}</label>
              <select
                id="conv-config-def-tools" style={selectStyle} value={draft.toolPreset}
                onChange={(e) => { setDraft((d) => ({ ...d, toolPreset: e.target.value })); setDirty((d) => ({ ...d, toolPreset: true })); }}
              >
                <option value="">{t("convConfig.unset")}</option>
                {TOOL_PRESET_VALUES.map((preset) => (
                  <option key={preset} value={preset}>{preset}</option>
                ))}
              </select>
            </div>
            <div style={hintStyle}>{layerHint("toolPreset")}</div>
          </>
        )}

        {saveError && (
          <div role="alert" style={{ marginTop: 14, fontSize: 12, color: "#e5484d" }}>{saveError}</div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
          <button type="button" onClick={() => void load()} disabled={!props.cwd || !snapshot} style={actionButtonStyle}>
            {t("convConfig.reload")}
          </button>
          <button type="button" onClick={props.onClose} style={actionButtonStyle}>
            {t("convConfig.close")}
          </button>
          <button
            type="button" onClick={() => void apply()} disabled={!snapshot || saving}
            style={{ ...actionButtonStyle, background: "var(--accent)", color: "#fff", border: "1px solid var(--accent)" }}
          >
            {t("convConfig.apply")}
          </button>
        </div>
      </div>
    </div>
  );
}

const actionButtonStyle: React.CSSProperties = {
  padding: "5px 14px", fontSize: 12, borderRadius: 6, cursor: "pointer",
  background: "none", color: "var(--text)", border: "1px solid var(--border)",
};

/** Effective value of one field for the layer-hint line. */
function effectiveField(snapshot: ConversationConfigSnapshot, field: keyof ConversationScopeValues): string | boolean | null {
  switch (field) {
    case "modelSelector": return snapshot.effective.modelSelector;
    case "thinkingLevel": return snapshot.effective.thinkingLevel;
    case "planEnabled": return snapshot.effective.planEnabled;
    case "planDefaultOnStartup": return snapshot.effective.planDefaultOnStartup;
    case "toolPreset": return snapshot.effective.toolPreset;
  }
}


