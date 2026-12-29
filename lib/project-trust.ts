import { existsSync, mkdirSync, readFileSync, realpathSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join, relative, resolve, sep } from "path";
import { writePrivateFileAtomicSync } from "./atomic-file";
import type { ProjectTrustStatus } from "./api-types";

/**
 * Project trust for omp-web.
 *
 * The `omp` CLI executes a repository's `.omp/extensions`, `.omp/hooks`,
 * `.omp/tools` and `.mcp.json` because the user deliberately ran it inside that
 * repository. omp-web reaches the same code from a browser tab: merely opening
 * a project in the sidebar would otherwise run repository-controlled code on
 * the machine hosting the server.
 *
 * omp has no trust store of its own, so omp-web keeps one and gates the
 * *code-bearing* project resources behind it. Trust decisions live next to the
 * agent config so they survive restarts and are shared by every omp-web
 * instance pointed at the same agent directory.
 */

const TRUST_FILE = "omp-web-trusted-projects.json";

/**
 * Project-relative directories whose contents omp imports and executes.
 *
 * Skills, rules and prompts are intentionally absent: they are data folded into
 * the system prompt, not modules the loader imports.
 */
const CODE_BEARING_PROJECT_DIRS = [
  ".omp/extensions", ".omp/hooks", ".omp/tools",
  ".pi/extensions", ".pi/hooks", ".pi/tools",
  ".claude/extensions", ".claude/hooks", ".claude/tools",
  ".agents/extensions", ".agents/hooks", ".agents/tools",
] as const;

/** Project-relative files that declare MCP servers, i.e. processes omp spawns. */
const MCP_MANIFEST_FILES = [
  ".mcp.json",
  ".omp/.mcp.json", ".omp/mcp.json",
  ".claude/.mcp.json", ".claude/mcp.json",
  ".cursor/mcp.json",
] as const;

function trustFilePath(agentDir: string): string {
  return join(agentDir, TRUST_FILE);
}

function canonicalProjectKey(cwd: string): string {
  const resolved = resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function readTrustedProjects(agentDir: string): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(trustFilePath(agentDir), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
    );
  } catch {
    return {};
  }
}

function writeTrustedProjects(agentDir: string, trusted: Record<string, boolean>): void {
  mkdirSync(agentDir, { recursive: true });
  writePrivateFileAtomicSync(trustFilePath(agentDir), `${JSON.stringify(trusted, null, 2)}\n`);
}

/**
 * Config-directory names that can hold a project plugin root.
 *
 * `.omp` is the SDK's native project dir; `.pi` is its legacy spelling (the
 * existing `CODE_BEARING_PROJECT_DIRS` already gate `.pi/*`); a
 * `PI_CONFIG_DIR` override is the SDK's alternate project config dir name.
 * Checking all of them only ever over-approximates the trust prompt.
 */
export function projectPluginConfigDirNames(): string[] {
  const names = [".omp", ".pi"];
  const override = process.env.PI_CONFIG_DIR?.trim();
  if (override && !names.includes(override)) names.push(override);
  return names;
}

/** Directories above which the SDK never looks for a project anchor. */
function projectDiscoveryCeilings(): Set<string> {
  const ceilings = new Set<string>();
  ceilings.add(canonicalPath(homedir()));
  ceilings.add(canonicalPath(tmpdir()));
  if (process.platform !== "win32") {
    ceilings.add("/tmp");
    ceilings.add("/var/tmp");
  }
  return ceilings;
}

/**
 * Project plugin roots the SDK would consult for `cwd`, as lexical-resolved
 * paths.
 *
 * Mirrors `resolveActiveProjectRegistryPath` in the SDK: the plugin root is
 * `<anchor>/<configDir>/plugins` where the anchor is the nearest ancestor
 * holding a config dir (or the git root) — not necessarily `cwd` itself.
 * Every ancestor root is returned (the SDK only uses the nearest, but
 * dropping an outer root's code is harmless and keeps this walk simple);
 * ceilings (home / shared temp roots) are never checked, so a user-level
 * `~/.omp/plugins` is never mistaken for a project root.
 */
export function findProjectPluginRoots(cwd: string): string[] {
  if (!cwd) return [];
  const ceilings = projectDiscoveryCeilings();
  const roots: string[] = [];
  const seen = new Set<string>();
  let dir = resolve(cwd);
  while (!ceilings.has(dir)) {
    for (const configDir of projectPluginConfigDirNames()) {
      const root = join(dir, configDir, "plugins");
      if (existsSync(root) && !seen.has(root)) {
        seen.add(root);
        roots.push(root);
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return roots;
}

/** Canonical (realpath) form of `path`, falling back to its lexical resolution. */
export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** True when `candidate` lives inside `root` (or is `root`), comparing canonical paths. */
export function isInsideCanonicalRoot(candidate: string, root: string): boolean {
  const rel = relative(canonicalPath(root), canonicalPath(candidate));
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../");
}

/**
 * True when `candidate` lives inside any of `roots` — lexically or through a
 * symlink. A linked plugin's entry point may resolve outside the root that
 * declared it, so both spellings must be checked.
 */
export function isInsideAnyRoot(candidate: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return false;
  if (roots.some((root) => isInsideProject(candidate, root))) return true;
  return roots.some((root) => isInsideCanonicalRoot(candidate, root));
}

/**
 * Whether `cwd` ships resources omp would import and execute on session start.
 */
export function hasTrustRequiringProjectResources(cwd: string): boolean {
  if (!cwd) return false;
  for (const dir of CODE_BEARING_PROJECT_DIRS) {
    if (existsSync(join(cwd, dir))) return true;
  }
  for (const file of MCP_MANIFEST_FILES) {
    if (existsSync(join(cwd, file))) return true;
  }
  // Project plugins live at an ancestor anchor's `<configDir>/plugins`, not
  // only at `cwd/.omp/plugins` (see findProjectPluginRoots).
  if (findProjectPluginRoots(cwd).length > 0) return true;
  return false;
}

export function getProjectTrustStatus(cwd: string, agentDir: string): ProjectTrustStatus {
  const requiresTrust = Boolean(cwd) && hasTrustRequiringProjectResources(cwd);
  if (!requiresTrust) return { requiresTrust: false, trusted: true };

  return {
    requiresTrust: true,
    trusted: readTrustedProjects(agentDir)[canonicalProjectKey(cwd)] === true,
  };
}

export function trustProject(cwd: string, agentDir: string): ProjectTrustStatus {
  const status = getProjectTrustStatus(cwd, agentDir);
  if (!status.requiresTrust) return status;

  const trusted = readTrustedProjects(agentDir);
  trusted[canonicalProjectKey(cwd)] = true;
  writeTrustedProjects(agentDir, trusted);
  return { requiresTrust: true, trusted: true };
}

/** True when `candidate` lives inside `root` (or is `root` itself). */
export function isInsideProject(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../");
}

/** Shape shared by omp's discovered custom-tool entries. */
export interface DiscoveredToolPath {
  path: string;
  source?: { level: "user" | "project" };
}

export interface UntrustedProjectSessionOptions<TTool extends DiscoveredToolPath> {
  /** Extension modules to load, with project-local ones removed. */
  preloadedExtensionPaths: string[];
  /** Custom tool modules to load, with project-local ones removed. */
  preloadedCustomToolPaths: TTool[];
  /** MCP servers are processes omp spawns from project manifests — off entirely. */
  enableMCP: false;
}

export interface DiscoveredProjectCode<TTool extends DiscoveredToolPath> {
  extensionPaths: readonly string[];
  customToolPaths: readonly TTool[];
}

/**
 * Session options that keep an untrusted project's code dormant.
 *
 * Returns `undefined` when the project has nothing that requires trust, or when
 * the user already trusted it — both leave omp on its normal load path so
 * omp-web sessions behave exactly like `omp` in a terminal.
 *
 * The caller supplies the discovered paths (omp's own `discoverSessionExtensionPaths`
 * / `discoverCustomToolPaths` results) so user-level extensions keep working:
 * only entries under the project root are dropped.
 */
export function untrustedProjectSessionOptions<TTool extends DiscoveredToolPath>(
  cwd: string,
  agentDir: string,
  discovered: DiscoveredProjectCode<TTool>,
): UntrustedProjectSessionOptions<TTool> | undefined {
  const status = getProjectTrustStatus(cwd, agentDir);
  if (!status.requiresTrust || status.trusted) return undefined;

  // Plugin roots sit at an ancestor anchor, and linked plugin entries may
  // resolve outside their declaring root — drop on either spelling.
  const pluginRoots = findProjectPluginRoots(cwd);
  return {
    preloadedExtensionPaths: discovered.extensionPaths.filter(
      (path) => !isInsideProject(path, cwd) && !isInsideAnyRoot(path, pluginRoots),
    ),
    preloadedCustomToolPaths: discovered.customToolPaths.filter(
      (tool) =>
        tool.source?.level !== "project" &&
        !isInsideProject(tool.path, cwd) &&
        !isInsideAnyRoot(tool.path, pluginRoots),
    ),
    enableMCP: false,
  };
}
