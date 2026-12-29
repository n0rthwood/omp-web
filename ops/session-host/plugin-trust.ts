/**
 * Plugin-aware project-trust gating for the session host (#205 Phase 0).
 *
 * `untrustedProjectSessionOptions` (lib/project-trust.ts) filters by path, but
 * the SDK merges plugin roots by package name BEFORE discovery returns paths:
 * a project plugin shadows a user plugin of the same name, so dropping the
 * project entry by path leaves no global fallback. This helper asks the SDK
 * for the plugin scopes itself and restores only the user plugins that were
 * actually shadowed — honouring the project's own plugin overrides
 * (`disabled` / reduced `features`) and `disabledExtensions`, so an untrusted
 * project cannot smuggle a disabled global plugin back in.
 */
import { readFileSync } from "fs";
import { homedir } from "os";
import { basename, resolve } from "path";
import { getConfigDirPaths } from "@oh-my-pi/pi-coding-agent/config";
import type { ToolPathWithSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import {
  getEnabledPlugins,
  resolvePluginExtensionPaths,
  resolvePluginToolPaths,
  type ProjectPluginOverrides,
  type ScopedInstalledPlugin,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import {
  canonicalPath,
  findProjectPluginRoots,
  isInsideAnyRoot,
  untrustedProjectSessionOptions,
  type DiscoveredProjectCode,
  type UntrustedProjectSessionOptions,
} from "../../lib/project-trust";

/** Both spellings of a path: lexical resolution and realpath (when it exists). */
function pathKeys(path: string): string[] {
  const lexical = resolve(path);
  const canonical = canonicalPath(path);
  return canonical === lexical ? [lexical] : [lexical, canonical];
}

/** Project-local plugin overrides, mirroring the SDK loader's first-readable-file rule. */
function readProjectPluginOverrides(cwd: string): ProjectPluginOverrides {
  for (const overridesPath of getConfigDirPaths("plugin-overrides.json", { user: false, cwd })) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(overridesPath, "utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as ProjectPluginOverrides;
      }
    } catch {
      // Missing or malformed: fall through, as the SDK loader does.
    }
  }
  return {};
}

/** Extension id the SDK's discovery filters on, mirroring `getExtensionNameFromPath`. */
function extensionModuleName(path: string): string {
  const base = basename(path);
  if (base === "index.ts" || base === "index.js") return basename(resolve(path, ".."));
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

/**
 * Session options that keep an untrusted project's plugins dormant while
 * keeping user plugins available — including a user plugin shadowed by a
 * same-named project plugin.
 *
 * Returns `undefined` (normal load path) when the project needs no trust or
 * is already trusted. `home` pins the SDK's user plugin root; production
 * callers omit it and the SDK resolves the real home.
 */
export async function resolveUntrustedPluginSessionOptions(
  cwd: string,
  agentDir: string,
  discovered: DiscoveredProjectCode<ToolPathWithSource>,
  options: { home?: string; disabledExtensionIds?: readonly string[] } = {},
): Promise<UntrustedProjectSessionOptions<ToolPathWithSource> | undefined> {
  const gated = untrustedProjectSessionOptions(cwd, agentDir, discovered);
  if (!gated) return undefined;

  const homeOptions = options.home ? { home: options.home } : {};
  const merged = await getEnabledPlugins(cwd, homeOptions);
  const projectPlugins = merged.filter((plugin) => plugin.scope === "project");
  if (projectPlugins.length === 0) return gated; // Nothing can be shadowed.

  // A second enumeration from the SDK's home ceiling finds no project anchor,
  // so it lists user plugins only. Restrict the fallback to names a project
  // plugin actually shadowed, and re-apply the project's own overrides: a
  // project-disabled global must stay disabled, and reduced project features
  // must not widen back to the user lockfile's defaults.
  const overrides = readProjectPluginOverrides(cwd);
  const shadowed = (await getEnabledPlugins(homedir(), homeOptions))
    .filter((plugin): plugin is ScopedInstalledPlugin & { scope: "user" } => plugin.scope === "user")
    .filter(
      (plugin) =>
        projectPlugins.some((project) => project.name === plugin.name) &&
        !overrides.disabled?.includes(plugin.name),
    )
    .map((plugin) =>
      overrides.features?.[plugin.name] === undefined
        ? plugin
        : { ...plugin, enabledFeatures: overrides.features[plugin.name] },
    );

  const projectRoots = [...findProjectPluginRoots(cwd), ...projectPlugins.map((plugin) => plugin.path)];
  const projectEntryKeys = new Set<string>();
  for (const plugin of projectPlugins) {
    for (const entry of [...resolvePluginExtensionPaths(plugin), ...resolvePluginToolPaths(plugin)]) {
      for (const key of pathKeys(entry)) projectEntryKeys.add(key);
    }
  }
  const drop = (path: string): boolean =>
    isInsideAnyRoot(path, projectRoots) || pathKeys(path).some((key) => projectEntryKeys.has(key));

  const seenExtensions = new Set<string>();
  const extensionPaths: string[] = [];
  for (const path of gated.preloadedExtensionPaths) {
    if (drop(path) || pathKeys(path).some((key) => seenExtensions.has(key))) continue;
    for (const key of pathKeys(path)) seenExtensions.add(key);
    extensionPaths.push(path);
  }
  const disabled = new Set(options.disabledExtensionIds ?? []);
  for (const plugin of shadowed) {
    for (const path of resolvePluginExtensionPaths(plugin)) {
      if (disabled.has(`extension-module:${extensionModuleName(path)}`)) continue;
      if (pathKeys(path).some((key) => seenExtensions.has(key))) continue;
      for (const key of pathKeys(path)) seenExtensions.add(key);
      extensionPaths.push(path);
    }
  }

  const seenTools = new Set<string>();
  const customToolPaths: ToolPathWithSource[] = [];
  for (const tool of gated.preloadedCustomToolPaths) {
    if (drop(tool.path) || pathKeys(tool.path).some((key) => seenTools.has(key))) continue;
    for (const key of pathKeys(tool.path)) seenTools.add(key);
    customToolPaths.push(tool);
  }
  for (const plugin of shadowed) {
    for (const path of resolvePluginToolPaths(plugin)) {
      if (pathKeys(path).some((key) => seenTools.has(key))) continue;
      for (const key of pathKeys(path)) seenTools.add(key);
      // Source shape copied from `discoverCustomToolPaths` (SDK), not invented here.
      customToolPaths.push({
        path,
        source: { provider: "plugin", providerName: "Plugin", level: "user" },
      });
    }
  }

  return { preloadedExtensionPaths: extensionPaths, preloadedCustomToolPaths: customToolPaths, enableMCP: false };
}
