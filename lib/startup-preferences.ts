import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Settings } from "@oh-my-pi/pi-coding-agent";
import { setOmpSetting } from "@/lib/omp-setting-access";

export interface ExplicitStartupPreferences {
  model?: { provider: string; modelId: string };
  thinkingLevel?: ThinkingLevel;
}

export interface EffectiveStartupPreferences {
  model?: { provider: string; modelId: string };
  thinkingLevel: ThinkingLevel;
  supportsThinking: boolean;
}

/**
 * Persist explicit browser selections without re-running AgentSession setters.
 *
 * The session constructor already records the effective model and thinking
 * level. Calling setModel()/setThinkingLevel() again would append duplicate
 * session entries and emit duplicate extension events.
 *
 * The browser NEVER rewrites omp's configuration: a model picked in the
 * browser is a per-session choice only, and a new session's model comes from
 * the composer pick or — with no pick — from the configured `modelRoles.default`
 * resolved at startup. The TUI's `/model` may still write that role, which is
 * why the browser and the TUI are now asymmetric: the TUI mutates the default,
 * the browser does not.
 *
 * Thinking level is still persisted as omp's `defaultThinkingLevel` setting,
 * matching the effective level the session actually applied.
 */
export async function persistExplicitStartupPreferences(
  settings: Settings,
  explicit: ExplicitStartupPreferences,
  effective: EffectiveStartupPreferences,
): Promise<{ modelDefaultChanged: boolean }> {
  if (!explicit.model && !explicit.thinkingLevel) {
    return { modelDefaultChanged: false };
  }

  // A browser model pick is a per-session choice; it must not touch
  // modelRoles.default (see module doc). modelDefaultChanged therefore stays
  // false, but the flag still rides session_info so the web-side cache
  // invalidation plumbing stays exercised.

  if (
    explicit.thinkingLevel
    && (effective.supportsThinking || effective.thinkingLevel !== "off")
  ) {
    setOmpSetting(settings, "defaultThinkingLevel", effective.thinkingLevel);
  }

  await settings.flush();
  return { modelDefaultChanged: false };
}
