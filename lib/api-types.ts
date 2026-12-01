/** A discovery complaint surfaced next to the resources it affected. */
export interface ResourceDiagnostic {
  type: "error" | "warning" | "info";
  message: string;
  path?: string;
}

export interface SkillSearchResult {
  package: string;
  installs: string;
  url: string;
}

export type SkillInstallScope = "global" | "project";

export interface SkillInstallInfo {
  package: string;
  scope: SkillInstallScope;
  source: string;
  sourceType?: string;
  skillsShUrl?: string;
  skillPath?: string;
  ref?: string;
  versionHash?: string;
  canCheckForUpdates: boolean;
}

export type SkillUpdateState =
  | "up-to-date"
  | "update-available"
  | "unsupported"
  | "error";

export interface SkillUpdateResult {
  package: string;
  scope: SkillInstallScope;
  state: SkillUpdateState;
  currentVersion?: string;
  latestVersion?: string;
  message?: string;
}

export interface SkillInfo {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  disableModelInvocation: boolean;
  sourceInfo: {
    source?: string;
    scope?: string;
  };
  install?: SkillInstallInfo;
}

export interface SkillsResponse {
  skills: SkillInfo[];
  diagnostics: ResourceDiagnostic[];
  projectResourcesLoaded: boolean;
}

export interface ProjectTrustStatus {
  requiresTrust: boolean;
  trusted: boolean;
}

export type PluginScope = "global" | "project";
export type PluginResourceKind = "extension" | "skill" | "prompt" | "theme";

export interface PluginResourceCounts {
  extensions: number;
  skills: number;
  prompts: number;
  themes: number;
}

export interface PluginDiagnostic {
  type: "warning" | "error";
  message: string;
  source?: string;
  path?: string;
}

export interface PluginResourceInfo {
  kind: PluginResourceKind;
  name: string;
  path: string;
  relativePath: string;
}

export interface PluginPackageInfo {
  source: string;
  scope: PluginScope;
  filtered: boolean;
  disabled: boolean;
  installedPath?: string;
  packageName?: string;
  version?: string;
  configuredVersion?: string;
  counts: PluginResourceCounts;
  resources: PluginResourceInfo[];
  status: "loaded" | "installed" | "missing" | "disabled";
}

export interface PluginsResponse {
  packages: PluginPackageInfo[];
  totals: PluginResourceCounts;
  diagnostics: PluginDiagnostic[];
  projectResourcesLoaded: boolean;
}

/** How a model role's value is scoped when written back to config. */
export type ModelRoleScope = "global" | "project";

export interface ModelRoleModelRef {
  provider: string;
  modelId: string;
  name?: string;
  /** Thinking level pinned by a `:level` suffix on the role's selector. */
  thinkingLevel?: string;
}

/**
 * One of omp's model roles as the browser sees it.
 *
 * omp assigns a model per scope of work — `default` for ordinary turns, `smol`
 * for cheap subagent work, `slow` for deep reasoning, `plan` for plan mode,
 * `commit` for changelogs, and so on — all stored in the `modelRoles` record in
 * `~/.omp/agent/config.yml`.
 */
export interface ModelRoleAssignment {
  /** Role id, e.g. `smol`. */
  role: string;
  /** Short uppercase chip omp renders next to the model name, e.g. `SMOL`. */
  tag?: string;
  /** Human label, e.g. `Fast`. */
  name: string;
  /** omp theme color name for the role chip. */
  color?: string;
  /** Built-in roles come from omp; anything else was added in config. */
  builtin: boolean;
  /** Functional but hidden from omp's own selector UI. */
  hidden: boolean;
  /** Raw configured selector, e.g. `anthropic/claude-sonnet-4-6:high`. */
  selector?: string;
  /** Which persisted layer supplies the effective value. */
  source: ModelRoleScope | "default";
  /** Full merge provenance, including runtime and config-overlay layers. */
  provenance: "runtime" | "overlay" | "project" | "global" | "default";
  /** The model the selector currently resolves to, when it resolves at all. */
  resolved?: ModelRoleModelRef;
  /** Resolver complaint, e.g. a selector that matches nothing available. */
  warning?: string;
}

/**
 * One role's backup models — omp's `retry.fallbackChains` projected per role.
 *
 * omp fails a role over to the next entry when the primary's retry budget is
 * spent or it hits a hard error, so a chain is what keeps a role working when
 * one provider rate-limits or drops. A role with no entry of its own inherits
 * the `default` chain; an explicitly empty chain means "no backups" and is a
 * different thing from "not configured".
 */
export interface RoleFallbackChain {
  /** Role id the chain belongs to, e.g. `slow`. */
  role: string;
  /** Entry written for this exact role key, absent when nothing is configured. */
  configured?: string[];
  /** What omp actually uses, after the `default` chain is expanded onto it. */
  effective: string[];
  /** True when `effective` came from the `default` chain rather than this role. */
  inherited: boolean;
}

/**
 * A subagent model override as stored in omp's `task.agentModelOverrides`
 * record: one agent name mapped to a single selector or an ordered list of
 * fallback selectors. Aliases (`@task`, `@slow`, …) and thinking suffixes are
 * kept verbatim; only the effective projection expands them.
 */
export type AgentModelOverrideValue = string | string[];

/**
 * One configured `task.agentModelOverrides` entry, projected for the browser.
 *
 * `configured` is exactly what is persisted (scalar or ordered array, aliases
 * intact). `effectivePatterns` is that value with role aliases expanded and
 * unknown entries preserved, and `effective` is the first pattern that resolves
 * to an available model. `shadows` names the lower-precedence configuration
 * (the agent's own model definition, else the `default` role) that the
 * override takes precedence over.
 */
export interface AgentModelOverrideAssignment {
  /** Agent name the override applies to, e.g. `reviewer`. */
  agent: string;
  /** Raw persisted value: a single selector or an ordered array of selectors. */
  configured: AgentModelOverrideValue;
  /** Configured value with role aliases expanded; unknown entries kept as-is. */
  effectivePatterns: string[];
  /** First effective pattern that resolves to an available model. */
  effective?: ModelRoleModelRef;
  /** Resolver complaint for an unresolved value. */
  warning?: string;
  /** Human description of the lower-precedence config this override shadows. */
  shadows: string;
}

export interface OmpWebReleaseInfo {
  version: string;
  tagName: string;
  name: string;
  body: string;
  htmlUrl: string;
  publishedAt: string | null;
}

export interface OmpWebPackageInfo {
  version: string;
}

export type OmpWebInstallPlanReason =
  | "disabled"
  | "latest-package-unavailable"
  | "current-version-unknown";

export interface OmpWebInstallPlan {
  canInstall: boolean;
  manager: "bun" | "npm";
  command: string;
  alternateCommand: string;
  packageVersion?: string;
  reason?: OmpWebInstallPlanReason;
  restartRequired: boolean;
}

export type OmpWebUpdateAvailability =
  | "up-to-date"
  | "installable"
  | "manual";

export interface OmpWebUpdateResponse {
  currentAppVersion: string;
  latestRelease: OmpWebReleaseInfo;
  latestPackage: OmpWebPackageInfo | null;
  updateAvailable: boolean;
  availability: OmpWebUpdateAvailability;
  install: OmpWebInstallPlan;
  checkedAt: string;
}

/** A live (or recently exited, not yet pruned) terminal tab shell. */
export interface TerminalInfo {
  id: string;
  cwd: string;
  name: string;
  createdAt: string; // ISO
  exited: boolean;
  exitCode?: number;
}

/** How the gateway authenticates to a remote omp-web machine. */
export type MachineAuthMode = "bearer" | "basic" | "none";

/**
 * A fleet machine as the browser may see it — the API-safe projection of the
 * stored machine record. Never carries the credential or static header values.
 */
export interface SafeMachine {
  id: string;
  name: string;
  baseUrl: string;
  /** Additional endpoints tried, in order, when `baseUrl` is unreachable. */
  fallbackUrls: string[];
  /** The endpoint currently believed reachable — `baseUrl` unless serving over a fallback. */
  activeUrl: string;
  /** `baseUrl` followed by `fallbackUrls`, each with its last-known reachability. */
  endpoints: MachineEndpointHealth[];
  authMode: MachineAuthMode;
  hasCredential: boolean;
  headerNames: string[];
  createdAt: string;
  updatedAt: string;
  isLocal: boolean;
}

/** Last-known reachability of one of a machine's endpoints. `null` = never attempted. */
export interface MachineEndpointHealth {
  url: string;
  healthy: boolean | null;
}

/**
 * The user-role projection of `SafeMachine` — slimmed for `GET /api/machines`
 * when the caller is not an admin. Never carries the remote origin(s) or the
 * static header names an admin can see.
 */
export type UserVisibleMachine = Omit<SafeMachine, "baseUrl" | "headerNames" | "fallbackUrls" | "activeUrl" | "endpoints">;

/** Health probe response (also served by every machine's `/api/health`). */
export interface MachineHealth {
  ok: boolean;
  ompWebVersion: string | null;
  ompVersion: string | null;
  hostname: string | null;
  terminalsEnabled: boolean;
  user: { username: string; role: "admin" | "user" } | null;
}

/** Outcome code for a failed machine probe (POST /api/machines/test). */
export type MachineTestCode = "machine_unauthorized" | "machine_unreachable" | "machine_error";

/**
 * Response of POST /api/machines/test. A failed probe is still HTTP 200 with
 * `ok: false` and a `code`. Never carries a credential in either direction.
 */
export interface MachineTestResult {
  ok: boolean;
  code?: MachineTestCode;
  status?: number;
  error?: string;
  health?: MachineHealth;
}

/** State returned by the loopback restart-service daemon. */
export interface DaemonStatus {
  run_id: string | null;
  pid: number | null;
  running: boolean;
  exit_code: number | null;
  started_at: string | null;
  ended_at: string | null;
  log_path: string | null;
  log_tail: string[];
  mode: string | null;
}
