"use client";

import { useCallback, useEffect, useState } from "react";
import type { AgentModelOverrideAssignment, AgentModelOverrideValue } from "@/lib/api-types";
import { apiPath } from "@/lib/api-path";
import { useI18n } from "@/hooks/useI18n";
import { HealthBadge } from "./HealthBadge";
import { ModelSearchSelect } from "./ModelSearchSelect";
import { modelHealthKey, type ModelHealthMap, type ModelOption } from "./types";

/**
 * Per-agent model overrides (`task.agentModelOverrides` in `config.yml`).
 *
 * A role assignment answers "what does this *kind of work* use"; an override
 * answers "what does this *one agent* use", and it wins over the role. That
 * precedence is why this editor is global-only and lives outside the role
 * table: the scope switch above it does not apply here, and nothing in the
 * role rows changes when an override is added.
 *
 * The configured value keeps its shape — a scalar stays a scalar, a list stays
 * a list — because omp reads both, and `[]` (an explicit empty list) is a
 * different thing from an absent key. Writes go through
 * `PUT /api/model-roles/agent-overrides` with `override: null` removing the
 * agent's key entirely.
 *
 * The agent list is whatever the backend reports: agents omp does not bundle
 * are rendered and editable exactly like the built-in ones, never filtered out.
 */

function chipButtonStyle(busy: boolean): React.CSSProperties {
  return {
    padding: "0 3px",
    border: "none",
    borderRadius: 3,
    background: "transparent",
    color: "var(--text-dim)",
    cursor: busy ? "default" : "pointer",
    fontFamily: "var(--font-mono)",
    fontSize: 10.5,
    lineHeight: 1.2,
    opacity: busy ? 0.35 : 1,
  };
}

const linkButtonStyle: React.CSSProperties = {
  padding: "2px 6px",
  border: "1px dashed var(--border)",
  borderRadius: 3,
  background: "transparent",
  color: "var(--text-dim)",
  cursor: "pointer",
  fontSize: 10,
  fontFamily: "var(--font-mono)",
};

export function AgentOverrideEditor({ cwd, models, health, onModelsChanged }: {
  cwd: string | null;
  models: ModelOption[];
  health?: ModelHealthMap;
  onModelsChanged?: () => void;
}) {
  const { t } = useI18n();
  const [assignments, setAssignments] = useState<AgentModelOverrideAssignment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingAgent, setPendingAgent] = useState<string | null>(null);
  const [newAgent, setNewAgent] = useState("");
  const [newModel, setNewModel] = useState("");

  useEffect(() => {
    if (!cwd) {
      setAssignments([]);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const res = await fetch(apiPath(`/api/model-roles/agent-overrides?cwd=${encodeURIComponent(cwd)}`), controller.signal ? { signal: controller.signal } : undefined);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { overrides?: AgentModelOverrideAssignment[]; error?: string };
        if (data.error) throw new Error(data.error);
        setAssignments(data.overrides ?? []);
      } catch (e) {
        if ((e as Error).name === "AbortError") return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [cwd]);

  const write = useCallback(async (agent: string, override: AgentModelOverrideValue | null) => {
    if (!cwd) return;
    setPendingAgent(agent);
    setError(null);
    try {
      const res = await fetch(apiPath("/api/model-roles/agent-overrides"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, agent, override }),
      });
      const data = await res.json() as { overrides?: AgentModelOverrideAssignment[]; error?: string };
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setAssignments(data.overrides ?? []);
      onModelsChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPendingAgent(null);
    }
  }, [cwd, onModelsChanged]);

  if (!cwd) {
    return <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("roles.needsProject")}</div>;
  }

  const add = () => {
    const agent = newAgent.trim();
    if (!agent) { setError(t("agentOverrides.needsAgent")); return; }
    if (!newModel) { setError(t("agentOverrides.needsModel")); return; }
    if (assignments.some((entry) => entry.agent === agent)) { setError(t("agentOverrides.duplicate")); return; }
    setNewAgent("");
    setNewModel("");
    void write(agent, newModel);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text)" }}>{t("agentOverrides.title")}</span>
        <span style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}>{t("agentOverrides.description")}</span>
      </div>

      {error && <div style={{ fontSize: 12, color: "var(--danger, #ff4757)" }}>{error}</div>}

      {loading ? (
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("i18n.loading")}</div>
      ) : assignments.length === 0 ? (
        <div style={{ fontSize: 11.5, color: "var(--text-dim)", fontStyle: "italic" }}>{t("agentOverrides.empty")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {assignments.map((entry) => {
            const configured = entry.configured;
            const scalar = typeof configured === "string";
            const list: string[] = scalar ? [configured] : configured;
            const busy = pendingAgent === entry.agent;
            const effectiveKey = entry.effective ? modelHealthKey(entry.effective.provider, entry.effective.modelId) : "";
            const effectiveSelector = entry.effective
              ? `${entry.effective.provider}/${entry.effective.modelId}${entry.effective.thinkingLevel ? `:${entry.effective.thinkingLevel}` : ""}`
              : "";
            const move = (from: number, to: number) => {
              if (to < 0 || to >= list.length) return;
              const next = [...list];
              const [item] = next.splice(from, 1);
              next.splice(to, 0, item);
              void write(entry.agent, next);
            };
            return (
              <div key={entry.agent} style={{
                display: "flex",
                flexDirection: "column",
                gap: 4,
                padding: "6px 8px",
                border: "1px solid var(--border)",
                borderRadius: 6,
                background: "var(--bg-subtle, var(--bg-panel))",
                opacity: busy ? 0.6 : 1,
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontFamily: "var(--font-mono)", fontSize: 12.5, color: "var(--text)" }}>{entry.agent}</span>
                  <span style={{ fontSize: 10, color: "var(--text-dim)", border: "1px solid var(--border)", borderRadius: 4, padding: "0 4px", whiteSpace: "nowrap" }}>
                    {scalar ? t("agentOverrides.scalar") : t("agentOverrides.list")}
                  </span>
                  <span style={{ flex: 1 }} />
                  <button type="button" disabled={busy} title={t("agentOverrides.removeAgent")} aria-label={`${t("agentOverrides.removeAgent")}: ${entry.agent}`}
                    onClick={() => void write(entry.agent, null)}
                    style={{ ...chipButtonStyle(busy), color: "var(--text-dim)" }}>×</button>
                </div>

                <div style={{ display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
                  {scalar ? (
                    <ModelSearchSelect
                      value={list[0]}
                      models={models}
                      health={health}
                      disabled={busy}
                      ariaLabel={`${entry.agent} — ${t("agentOverrides.model")}`}
                      onChange={(value) => void write(entry.agent, value)}
                    />
                  ) : (
                    <>
                      {list.length === 0 && (
                        <span style={{ fontSize: 11, color: "var(--text-dim)", fontStyle: "italic" }}>{t("agentOverrides.emptyList")}</span>
                      )}
                      {list.map((item, index) => {
                        const bad = health?.[item]?.state === "disabled";
                        return (
                          <span key={`${item}-${index}`} style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 2,
                            padding: "1px 3px 1px 6px",
                            border: `1px solid ${bad ? "rgba(248,81,73,0.3)" : "var(--border)"}`,
                            borderRadius: 4,
                            background: "transparent",
                            color: bad ? "var(--danger, #f85149)" : "var(--text-muted)",
                            fontFamily: "var(--font-mono)",
                            fontSize: 11,
                          }}>
                            <span style={{ color: "var(--text-dim)", fontSize: 10 }}>{index + 1}.</span>
                            {item}
                            <button type="button" disabled={busy || index === 0} title={t("agentOverrides.moveUp")} aria-label={`${t("agentOverrides.moveUp")}: ${item}`}
                              onClick={() => move(index, index - 1)} style={chipButtonStyle(busy || index === 0)}>↑</button>
                            <button type="button" disabled={busy || index === list.length - 1} title={t("agentOverrides.moveDown")} aria-label={`${t("agentOverrides.moveDown")}: ${item}`}
                              onClick={() => move(index, index + 1)} style={chipButtonStyle(busy || index === list.length - 1)}>↓</button>
                            <button type="button" disabled={busy} title={t("agentOverrides.removeEntry")} aria-label={`${t("agentOverrides.removeEntry")}: ${item}`}
                              onClick={() => void write(entry.agent, list.filter((_, i) => i !== index))}
                              style={chipButtonStyle(busy)}>×</button>
                          </span>
                        );
                      })}
                      <ModelSearchSelect
                        value=""
                        models={models}
                        health={health}
                        exclude={list}
                        disabled={busy}
                        ariaLabel={`${entry.agent} — ${t("agentOverrides.addEntry")}`}
                        placeholder={`+ ${t("agentOverrides.addEntry")}`}
                        onChange={(value) => { if (value) void write(entry.agent, [...list, value]); }}
                      />
                    </>
                  )}
                  {scalar
                    ? <button type="button" disabled={busy} title={t("agentOverrides.asListHint")} onClick={() => void write(entry.agent, list)} style={linkButtonStyle}>{t("agentOverrides.asList")}</button>
                    : <button type="button" disabled={busy || list.length !== 1} title={list.length === 1 ? t("agentOverrides.asScalarHint") : t("agentOverrides.asScalarNeedsOne")}
                        onClick={() => void write(entry.agent, list[0])} style={{ ...linkButtonStyle, opacity: busy || list.length !== 1 ? 0.4 : 1, cursor: busy || list.length !== 1 ? "default" : "pointer" }}>{t("agentOverrides.asScalar")}</button>}
                </div>

                <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", fontSize: 11, color: "var(--text-dim)" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    {t("agentOverrides.effective")}:
                    {entry.effective ? (
                      <>
                        <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>{effectiveSelector}</span>
                        <HealthBadge health={effectiveKey ? health?.[effectiveKey] : undefined} />
                      </>
                    ) : <span style={{ fontFamily: "var(--font-mono)" }}>—</span>}
                  </span>
                  {entry.effectivePatterns.length > 0 && (
                    <span title={entry.effectivePatterns.join(", ")} style={{ fontFamily: "var(--font-mono)", fontSize: 10.5 }}>
                      {t("agentOverrides.patterns")}: {entry.effectivePatterns[0]}
                      {entry.effectivePatterns.length > 1 ? ` +${entry.effectivePatterns.length - 1}` : ""}
                    </span>
                  )}
                  {entry.shadows && (
                    <span title={t("agentOverrides.shadowsHint")}>{t("agentOverrides.shadows")}: {entry.shadows}</span>
                  )}
                </div>

                {entry.warning && (
                  <div title={entry.warning} style={{ fontSize: 11, color: "var(--warning, #ffb347)" }}>{entry.warning}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginTop: 2 }}>
        <input
          type="text"
          value={newAgent}
          list="agent-override-agents"
          placeholder={t("agentOverrides.agentPlaceholder")}
          aria-label={t("agentOverrides.agent")}
          onChange={(event) => setNewAgent(event.target.value)}
          style={{ width: 170, padding: "3px 7px", fontSize: 11.5, fontFamily: "var(--font-mono)", background: "var(--bg-panel)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: 5 }}
        />
        <datalist id="agent-override-agents">
          {assignments.map((entry) => <option key={entry.agent} value={entry.agent} />)}
        </datalist>
        <ModelSearchSelect
          value={newModel}
          models={models}
          health={health}
          ariaLabel={t("agentOverrides.model")}
          placeholder={t("agentOverrides.modelPlaceholder")}
          onChange={(value) => setNewModel(value ?? "")}
        />
        <button type="button" onClick={add} style={{
          padding: "3px 10px",
          border: "1px solid var(--accent)",
          borderRadius: 5,
          background: "var(--bg-selected)",
          color: "var(--accent)",
          cursor: "pointer",
          fontSize: 11.5,
          fontWeight: 600,
        }}>{t("agentOverrides.add")}</button>
      </div>
    </div>
  );
}

export default AgentOverrideEditor;