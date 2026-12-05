"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { apiPath } from "@/lib/api-path";
import { useMachines } from "@/lib/machine-context";
import { projectDisplayName } from "@/lib/project-nesting";
import { sessionDisplayTitle } from "@/lib/session-display-title";
import { useSessionList } from "@/lib/session-list-context";
import type {
  StaticMapping,
  StaticMappingDeleteResponse,
  StaticMappingLifecycle,
  StaticMappingListResponse,
  StaticMappingMutationResponse,
  StaticMappingPatchInput,
} from "@/lib/static-mappings";
import { useI18n } from "@/hooks/useI18n";
import { AccessNotice, type AccessNoticeVariant } from "./AccessNotice";
import {
  accessVariant,
  aggregatePublicHref,
  formatDate,
  groupStaticMappingsByProject,
  request,
  staticMappingTitle,
  type StaticApiError,
} from "./static-content-helpers";
import styles from "./SettingsConfig.module.css";

type RevokeChoice = "delete" | "retain";

const SOURCE_LABEL_KEYS: Record<StaticMapping["sourceKind"], string> = {
  generated: "staticContent.tree.sourceGenerated",
  external: "staticContent.tree.sourceExternal",
  "temporary-source": "staticContent.tree.sourceTemporary",
};

const CHEVRON_PATH = "M3 1l4 4-4 4";
const OPEN_PATH = "M3 9l6-6M4 3h5v5";

type MappingDraft = {
  lifecycle: StaticMappingLifecycle;
  expiresAt: string;
};

function toDateTimeLocal(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function fromDateTimeLocal(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function defaultExpiry(): string {
  return toDateTimeLocal(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString());
}

function initialDraft(mapping: StaticMapping): MappingDraft {
  return {
    lifecycle: mapping.lifecycle,
    expiresAt: toDateTimeLocal(mapping.expiresAt),
  };
}

export function StaticContentConfig() {
  const { t } = useI18n();
  const { machineId, machines } = useMachines();
  const [mappings, setMappings] = useState<StaticMapping[] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, MappingDraft>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accessError, setAccessError] = useState<AccessNoticeVariant | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<{ id: string; choice: RevokeChoice } | null>(null);
  const [openGroups, setOpenGroups] = useState<Set<string> | null>(null);
  const [openMappings, setOpenMappings] = useState<Set<string>>(() => new Set());

  const machineName = useMemo(
    () => machines.find((machine) => machine.id === machineId)?.name ?? machineId,
    [machineId, machines],
  );

  const { sessions } = useSessionList();
  const sessionTitles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const session of sessions) titles.set(session.id, sessionDisplayTitle(session));
    return titles;
  }, [sessions]);

  const groups = useMemo(() => groupStaticMappingsByProject(mappings ?? []), [mappings]);
  // Groups start collapsed, except a lone group which starts expanded. The
  // resolved set is kept in state so expansion survives reloads and saves.
  const openGroupSet = useMemo(
    () => openGroups ?? new Set<string>(groups.length === 1 ? [groups[0].key] : []),
    [groups, openGroups],
  );
  const allGroupsOpen = groups.length > 0 && groups.every((group) => openGroupSet.has(group.key));

  const toggleGroup = (key: string) => {
    setOpenGroups((current) => {
      const next = new Set(current ?? openGroupSet);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllGroups = () => {
    setOpenGroups(new Set<string>(allGroupsOpen ? [] : groups.map((group) => group.key)));
  };

  const toggleMapping = (id: string) => {
    setOpenMappings((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    setAccessError(null);
    setConfirmRevoke(null);
    try {
      const result = await request<StaticMappingListResponse>(apiPath("/api/static-mappings"), { cache: "no-store", signal });
      setMappings(result.mappings);
      setDrafts(Object.fromEntries(result.mappings.map((mapping) => [mapping.id, initialDraft(mapping)])));
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") return;
      const status = (caught as StaticApiError).status;
      setAccessError(accessVariant(status));
      setError(caught instanceof Error ? caught.message : String(caught));
      setMappings(null);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, machineId]);

  const updateDraft = (mapping: StaticMapping, update: Partial<MappingDraft>) => {
    setDrafts((current) => ({
      ...current,
      [mapping.id]: { ...(current[mapping.id] ?? initialDraft(mapping)), ...update },
    }));
  };

  const saveMapping = async (mapping: StaticMapping) => {
    const draft = drafts[mapping.id] ?? initialDraft(mapping);
    const persistent = draft.lifecycle === "persistent";
    const expiresAt = persistent ? null : fromDateTimeLocal(draft.expiresAt);
    const expiryMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
    if (!persistent && !expiresAt) {
      setError(t("staticContent.expiryRequired"));
      return;
    }
    if (!persistent && (!Number.isFinite(expiryMs) || expiryMs <= Date.now())) {
      setError(t("staticContent.expiryPast"));
      return;
    }
    setSavingId(mapping.id);
    setError(null);
    try {
      const payload: StaticMappingPatchInput = {
        lifecycle: draft.lifecycle,
        persistent,
        expiresAt,
      };
      const result = await request<StaticMappingMutationResponse>(apiPath(`/api/static-mappings/${encodeURIComponent(mapping.id)}`), {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      if (!result.mapping) throw new Error(t("staticContent.invalidResponse"));
      setMappings((current) => current?.map((item) => item.id === mapping.id ? result.mapping! : item) ?? current);
      setDrafts((current) => ({ ...current, [mapping.id]: initialDraft(result.mapping!) }));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSavingId(null);
    }
  };

  const revokeMapping = async (mapping: StaticMapping, choice: RevokeChoice) => {
    if (!confirmRevoke || confirmRevoke.id !== mapping.id || confirmRevoke.choice !== choice) {
      setConfirmRevoke({ id: mapping.id, choice });
      return;
    }
    setRevokingId(mapping.id);
    setError(null);
    try {
      const result = await request<StaticMappingDeleteResponse>(
        `${apiPath(`/api/static-mappings/${encodeURIComponent(mapping.id)}`)}?content=${choice}`,
        { method: "DELETE" },
      );
      if (!result.mapping) throw new Error(t("staticContent.invalidResponse"));
      setMappings((current) => current?.filter((item) => item.id !== mapping.id) ?? current);
      setDrafts((current) => {
        const next = { ...current };
        delete next[mapping.id];
        return next;
      });
      setConfirmRevoke(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRevokingId(null);
    }
  };

  if (accessError) {
    const copy = accessError === "no-permission"
      ? { title: t("accessNotice.machine.no-permission.title"), body: t("accessNotice.machine.no-permission.body") }
      : accessError === "not-found"
        ? { title: t("accessNotice.machine.not-found.title"), body: t("accessNotice.machine.not-found.body") }
        : { title: t("accessNotice.machine.offline.title"), body: t("accessNotice.machine.offline.body") };
    return <AccessNotice variant={accessError} title={copy.title} body={copy.body} fullScreen={false} />;
  }

  const renderMapping = (mapping: StaticMapping) => {
    const draft = drafts[mapping.id] ?? initialDraft(mapping);
    const persistent = draft.lifecycle === "persistent";
    const confirmingDelete = confirmRevoke?.id === mapping.id && confirmRevoke.choice === "delete";
    const confirmingRetain = confirmRevoke?.id === mapping.id && confirmRevoke.choice === "retain";
    const busy = savingId === mapping.id || revokingId === mapping.id;
    const conversationTitle = mapping.sessionId ? sessionTitles.get(mapping.sessionId) : undefined;
    const title = staticMappingTitle(mapping, conversationTitle);
    const expanded = openMappings.has(mapping.id);
    const href = aggregatePublicHref({ machineId, mapping });
    const detailsId = `static-mapping-${mapping.id}`;
    return (
      <div className={styles.staticTreeMapping} key={mapping.id}>
        <div className={styles.staticTreeMappingRow}>
          <button
            type="button"
            className={styles.staticTreeMappingToggle}
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => toggleMapping(mapping.id)}
          >
            <span className={styles.staticTreeChevron} data-open={expanded} aria-hidden="true">
              <svg viewBox="0 0 10 10" width="10" height="10"><path d={CHEVRON_PATH} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </span>
            <span className={styles.staticTreeMappingTitle} title={title}>{title}</span>
            {conversationTitle && conversationTitle !== title && (
              <span className={styles.staticTreeConvHint} title={conversationTitle}>{t("staticContent.tree.conversation")}: {conversationTitle}</span>
            )}
          </button>
          <div className={styles.staticTreeMeta}>
            {mapping.state !== "active" && <span className={styles.sourceBadge} data-status={mapping.state}>{t(`staticContent.state.${mapping.state}`)}</span>}
            <span className={styles.staticTreeLifecycle} data-persistent={mapping.lifecycle === "persistent"}>
              {mapping.lifecycle === "persistent" ? t("staticContent.tree.persistent") : formatDate(mapping.expiresAt)}
            </span>
            <span className={styles.staticTreeCreated}>{formatDate(mapping.createdAt)}</span>
            <a className={styles.staticTreeOpen} href={href} target="_blank" rel="noreferrer" aria-label={t("staticContent.tree.open")} title={t("staticContent.tree.open")}>
              <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d={OPEN_PATH} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </a>
          </div>
        </div>
        {expanded && (
          <div className={styles.staticTreeDetails} id={detailsId}>
            <div className={styles.staticTreePath}>
              <span className={styles.settingLabel}>{t("staticContent.publicPath")}</span>
              <a href={href} target="_blank" rel="noreferrer">{href}</a>
            </div>
            <dl className={styles.staticTreeMetaGrid}>
              <div><dt>{t("staticContent.tree.id")}</dt><dd><code title={mapping.id}>{mapping.id}</code></dd></div>
              <div>
                <dt>{t("staticContent.tree.source")}</dt>
                <dd>{t(SOURCE_LABEL_KEYS[mapping.sourceKind])}{mapping.sourceRoot && <code title={mapping.sourceRoot}>{mapping.sourceRoot}</code>}</dd>
              </div>
              {mapping.projectRoot && <div><dt>{t("staticContent.project")}</dt><dd title={mapping.projectRoot}>{mapping.projectRoot}</dd></div>}
              {conversationTitle && <div><dt>{t("staticContent.tree.conversation")}</dt><dd title={conversationTitle}>{conversationTitle}</dd></div>}
              <div><dt>{t("staticContent.created")}</dt><dd>{formatDate(mapping.createdAt)}</dd></div>
              <div><dt>{t("staticContent.updated")}</dt><dd>{formatDate(mapping.updatedAt)}</dd></div>
              <div><dt>{t("staticContent.expiry")}</dt><dd>{mapping.lifecycle === "persistent" ? t("staticContent.noExpiry") : formatDate(mapping.expiresAt)}</dd></div>
              {mapping.revokedAt && <div><dt>{t("staticContent.revoked")}</dt><dd>{formatDate(mapping.revokedAt)}</dd></div>}
              <div>
                <dt>{t("staticContent.tree.content")}</dt>
                <dd><span className={styles.sourceBadge} data-status={mapping.contentRetained ? "retained" : "deleted"}>{mapping.contentRetained ? t("staticContent.contentRetained") : t("staticContent.contentDeleted")}</span></dd>
              </div>
            </dl>
            <div className={styles.staticTreeControls}>
              <div className={styles.staticTreeControlGroup}>
                <div>
                  <div className={styles.settingLabel}>{t("staticContent.lifecycle")}</div>
                  <div className={styles.settingDescription}>{persistent ? t("staticContent.persistent") : t("staticContent.temporary")}</div>
                </div>
                <button
                  type="button"
                  className={styles.switch}
                  data-on={persistent}
                  aria-pressed={persistent}
                  aria-label={persistent ? t("staticContent.makeTemporary") : t("staticContent.makePersistent")}
                  disabled={busy || mapping.state === "revoked"}
                  onClick={() => updateDraft(mapping, { lifecycle: persistent ? "temporary" : "persistent", expiresAt: persistent && !draft.expiresAt ? defaultExpiry() : draft.expiresAt })}
                />
              </div>
              <label className={styles.staticTreeExpiry}>
                <span className={styles.settingLabel}>{t("staticContent.expiry")}</span>
                <input
                  className={styles.dateInput}
                  type="datetime-local"
                  min={toDateTimeLocal(new Date().toISOString())}
                  value={draft.expiresAt}
                  disabled={busy || persistent || mapping.state === "revoked"}
                  onChange={(event) => updateDraft(mapping, { expiresAt: event.target.value, lifecycle: "temporary" })}
                />
              </label>
              <button type="button" className={styles.primaryButton} disabled={busy || mapping.state === "revoked"} onClick={() => void saveMapping(mapping)}>
                {savingId === mapping.id ? t("staticContent.saving") : t("staticContent.save")}
              </button>
            </div>
            <div className={styles.staticTreeRevoke}>
              <div>
                <div className={styles.settingLabel}>{t("staticContent.revoke")}</div>
                <div className={styles.settingDescription}>{t("staticContent.revokeDescription")}</div>
              </div>
              <div className={styles.staticTreeActions}>
                <button type="button" className={styles.dangerButton} disabled={busy || mapping.state === "revoked"} onClick={() => void revokeMapping(mapping, "retain")}>
                  {revokingId === mapping.id && confirmingRetain ? t("staticContent.revoking") : confirmingRetain ? t("staticContent.confirmRetain") : t("staticContent.revokeRetain")}
                </button>
                <button type="button" className={styles.dangerButton} disabled={busy || mapping.state === "revoked"} onClick={() => void revokeMapping(mapping, "delete")}>
                  {revokingId === mapping.id && confirmingDelete ? t("staticContent.revoking") : confirmingDelete ? t("staticContent.confirmDelete") : t("staticContent.revokeDelete")}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={styles.scrollContent}>
      <header className={styles.contentHeader}>
        <h2 className={styles.contentTitle}>{t("staticContent.title")}</h2>
        <p className={styles.contentDescription}>{t("staticContent.description", { machine: machineName })}</p>
      </header>
      <div className={styles.settingsBody}>
        {error && <div role="alert" className={styles.error} style={{ marginBottom: 14 }}>{error}</div>}
        {mappings && mappings.length > 0 && (
          <div className={styles.staticTreeToolbar}>
            <span className={styles.staticTreeSummary}>{t("staticContent.tree.summary", { count: mappings.length, groups: groups.length })}</span>
            <button type="button" className={styles.staticRefreshButton} disabled={!groups.length} onClick={toggleAllGroups}>
              {allGroupsOpen ? t("staticContent.tree.collapseAll") : t("staticContent.tree.expandAll")}
            </button>
          </div>
        )}
        {loading && !mappings ? <div className={styles.empty}>{t("staticContent.loading")}</div> : mappings === null ? <div className={styles.empty}>{error ?? t("staticContent.empty")}</div> : mappings.length ? (
          <div className={styles.staticTree}>
            {groups.map((group, index) => {
              const open = openGroupSet.has(group.key);
              const groupId = `static-group-${index}`;
              const name = group.kind === "project" && group.root
                ? projectDisplayName(group.root)
                : group.kind === "external"
                  ? t("staticContent.tree.external")
                  : t("staticContent.noProject");
              return (
                <section className={styles.staticTreeGroup} key={group.key}>
                  <button
                    type="button"
                    className={styles.staticTreeGroupRow}
                    aria-expanded={open}
                    aria-controls={groupId}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <span className={styles.staticTreeChevron} data-open={open} aria-hidden="true">
                      <svg viewBox="0 0 10 10" width="10" height="10"><path d={CHEVRON_PATH} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    </span>
                    <span className={styles.staticTreeGroupName}>{name}</span>
                    {group.kind === "project" && group.root && <code className={styles.staticTreeGroupRoot} title={group.root}>{group.root}</code>}
                    <span className={styles.staticTreeCount}>{group.mappings.length}</span>
                  </button>
                  {open && (
                    <div className={styles.staticTreeMappings} id={groupId}>
                      {group.mappings.map((mapping) => renderMapping(mapping))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        ) : <div className={styles.empty}>{t("staticContent.empty")}</div>}
      </div>
    </div>
  );
}
