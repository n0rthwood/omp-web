"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import styles from "./SettingsConfig.module.css";

/**
 * Masked GET /api/voice/config shape (#193). Keys never leave the server —
 * only whether one is configured.
 */
interface MaskedVoiceConfig {
  studio?: { url?: string; hasKey?: boolean };
  standard?: { url?: string; model?: string; hasKey?: boolean };
}

interface VoiceSettingsForm {
  studioUrl: string;
  studioKey: string;
  studioClearKey: boolean;
  standardUrl: string;
  standardModel: string;
  standardKey: string;
  standardClearKey: boolean;
}

const EMPTY_FORM: VoiceSettingsForm = {
  studioUrl: "",
  studioKey: "",
  studioClearKey: false,
  standardUrl: "",
  standardModel: "",
  standardKey: "",
  standardClearKey: false,
};

const SAVED_INDICATOR_MS = 3000;

/** Form values from a masked config; typed keys always start empty. */
function formFromMaskedConfig(config: MaskedVoiceConfig): VoiceSettingsForm {
  return {
    ...EMPTY_FORM,
    studioUrl: config.studio?.url ?? "",
    standardUrl: config.standard?.url ?? "",
    standardModel: config.standard?.model ?? "",
  };
}

async function parseApiError(response: Response): Promise<string> {
  const data = await response.json().catch(() => ({})) as { error?: { message?: string } | string };
  const detail = typeof data?.error === "string" ? data.error : data?.error?.message;
  return detail ?? `HTTP ${response.status}`;
}

function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={styles.settingRow}>
      <div>
        <div className={styles.settingLabel}>{label}</div>
        {hint ? <div className={styles.settingDescription}>{hint}</div> : null}
      </div>
      <div className={styles.settingControl}>{children}</div>
    </div>
  );
}

function TextInput({
  value,
  onChange,
  disabled,
  type = "text",
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  type?: "text" | "password";
  placeholder?: string;
}) {
  return (
    <input
      className={styles.textInput}
      style={{ width: "100%" }}
      type={type}
      value={value}
      placeholder={placeholder}
      spellCheck={false}
      autoComplete="off"
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/** Configured/missing key badge; renders nothing before the config has loaded. */
function KeyStatus({ configured }: { configured: boolean | undefined }) {
  const { t } = useI18n();
  if (configured === undefined) return null;
  return (
    <span
      className={styles.sourceBadge}
      data-status={configured ? "active" : "revoked"}
      title={configured ? t("settings.voiceKeyConfigured") : t("settings.voiceKeyMissing")}
    >
      {configured ? t("settings.voiceKeyConfigured") : t("settings.voiceKeyMissing")}
    </span>
  );
}

/**
 * Admin-only Voice settings section (#193): edits the runtime voice config
 * through local-only GET/PUT /api/voice/config (plain same-origin fetch —
 * never proxied to a fleet machine). The backend stores keys at 0600 and
 * never returns them, so password fields only ever hold new key material;
 * an explicit switch clears a stored key. Changes apply immediately — the
 * voice proxy and transcription route re-read the config per request.
 */
export function VoiceSettingsSection() {
  const { t } = useI18n();
  const [config, setConfig] = useState<MaskedVoiceConfig | null>(null);
  const [form, setForm] = useState<VoiceSettingsForm>(EMPTY_FORM);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const savedTimerRef = useRef<NodeJS.Timeout | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/voice/config", { cache: "no-store" });
      if (!response.ok) throw new Error(await parseApiError(response));
      const data = await response.json() as MaskedVoiceConfig;
      setConfig(data);
      setForm(formFromMaskedConfig(data));
      setLoadError(null);
    } catch (caught) {
      setLoadError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => {
    clearTimeout(savedTimerRef.current);
  }, []);

  const update = <Key extends keyof VoiceSettingsForm>(key: Key, value: VoiceSettingsForm[Key]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setSavedAt(null);
  };

  const save = useCallback(async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const response = await fetch("/api/voice/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          studio: {
            url: form.studioUrl.trim(),
            ...(form.studioKey.trim() ? { key: form.studioKey.trim() } : {}),
            ...(form.studioClearKey ? { clearKey: true } : {}),
          },
          standard: {
            url: form.standardUrl.trim(),
            model: form.standardModel.trim(),
            ...(form.standardKey.trim() ? { key: form.standardKey.trim() } : {}),
            ...(form.standardClearKey ? { clearKey: true } : {}),
          },
        }),
      });
      if (!response.ok) throw new Error(await parseApiError(response));
      const data = await response.json() as MaskedVoiceConfig;
      setConfig(data);
      setForm(formFromMaskedConfig(data));
      setSavedAt(Date.now());
      clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => setSavedAt(null), SAVED_INDICATOR_MS);
    } catch (caught) {
      setSaveError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }, [form]);

  if (loadError) {
    return (
      <div className={styles.scrollContent}>
        <header className={styles.contentHeader}>
          <h2 className={styles.contentTitle}>{t("settings.sectionVoice")}</h2>
        </header>
        <div className={styles.empty}>{t("settings.voiceLoadFailed")}: {loadError}</div>
      </div>
    );
  }

  const savingState = saving ? t("settings.voiceSaving") : savedAt ? t("settings.voiceSaved") : null;

  return (
    <div className={styles.scrollContent}>
      <header className={styles.contentHeader}>
        <h2 className={styles.contentTitle}>{t("settings.sectionVoice")}</h2>
        <p className={styles.contentDescription}>
          {t("settings.voiceSectionDescription")} {t("settings.voiceApplyNote")}
        </p>
      </header>
      <div className={styles.settingsBody}>
        <section className={styles.group}>
          <h3 className={styles.groupTitle}>{t("settings.voiceStudioGroup")}</h3>
          <SettingRow label={t("settings.voiceStudioUrlLabel")} hint={t("settings.voiceStudioUrlHint")}>
            <TextInput value={form.studioUrl} onChange={(value) => update("studioUrl", value)} disabled={saving} />
          </SettingRow>
          <SettingRow
            label={t("settings.voiceStudioKeyLabel")}
            hint={t("settings.voiceKeyHint")}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, width: "100%" }}>
              <TextInput
                type="password"
                value={form.studioKey}
                onChange={(value) => update("studioKey", value)}
                disabled={saving || form.studioClearKey}
                placeholder={t("settings.voiceKeyPlaceholder")}
              />
              <KeyStatus configured={config?.studio?.hasKey} />
            </div>
          </SettingRow>
          <SettingRow label={t("settings.voiceClearKeyLabel")} hint={t("settings.voiceClearKeyHint")}>
            <button
              type="button"
              className={styles.switch}
              data-on={form.studioClearKey}
              aria-pressed={form.studioClearKey}
              disabled={saving}
              aria-label={t("settings.voiceClearKeyLabel")}
              onClick={() => update("studioClearKey", !form.studioClearKey)}
            />
          </SettingRow>
        </section>
        <section className={styles.group}>
          <h3 className={styles.groupTitle}>{t("settings.voiceStandardGroup")}</h3>
          <SettingRow label={t("settings.voiceStandardUrlLabel")} hint={t("settings.voiceStandardUrlHint")}>
            <TextInput value={form.standardUrl} onChange={(value) => update("standardUrl", value)} disabled={saving} />
          </SettingRow>
          <SettingRow label={t("settings.voiceStandardModelLabel")} hint={t("settings.voiceStandardModelHint")}>
            <TextInput value={form.standardModel} onChange={(value) => update("standardModel", value)} disabled={saving} />
          </SettingRow>
          <SettingRow
            label={t("settings.voiceStandardKeyLabel")}
            hint={t("settings.voiceKeyHint")}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, width: "100%" }}>
              <TextInput
                type="password"
                value={form.standardKey}
                onChange={(value) => update("standardKey", value)}
                disabled={saving || form.standardClearKey}
                placeholder={t("settings.voiceKeyPlaceholder")}
              />
              <KeyStatus configured={config?.standard?.hasKey} />
            </div>
          </SettingRow>
          <SettingRow label={t("settings.voiceClearKeyLabel")} hint={t("settings.voiceClearKeyHint")}>
            <button
              type="button"
              className={styles.switch}
              data-on={form.standardClearKey}
              aria-pressed={form.standardClearKey}
              disabled={saving}
              aria-label={t("settings.voiceClearKeyLabel")}
              onClick={() => update("standardClearKey", !form.standardClearKey)}
            />
          </SettingRow>
        </section>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <button type="button" className={styles.primaryButton} disabled={saving} onClick={() => void save()}>
            {saving ? t("settings.voiceSaving") : t("settings.voiceSave")}
          </button>
          {savingState && <span className={styles.saveState}>{savingState}</span>}
          {saveError && <span className={styles.error}>{t("settings.voiceSaveFailed")}: {saveError}</span>}
        </div>
      </div>
    </div>
  );
}
