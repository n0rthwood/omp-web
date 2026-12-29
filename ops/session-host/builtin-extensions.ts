/**
 * Built-in extension wiring for the session host (#209).
 *
 * Smart TODO ships with omp-web and is handed to `createAgentSession` as an
 * inline factory (`extensions`). The same package can also be installed
 * through PluginManager (`~/.omp/plugins/node_modules/omp-smart-todo`, often a
 * symlink into this repo); discovery would then import it a second time. This
 * module decides, without importing the SDK or the plugin:
 *
 *  - whether the built-in is passed at all (never for the `none` preset: the
 *    SDK ignores `extensions` under `restrictToolNames`, and nothing extra may
 *    reach a restricted session);
 *  - which discovered extension paths belong to the built-in's package and
 *    must be dropped so the built-in is the only copy that loads.
 */
import { existsSync, readFileSync, realpathSync } from "fs";
import { dirname, join, resolve, sep } from "path";
import { fileURLToPath } from "url";

/** npm name of the Smart TODO package (`plugins/smart-todo/package.json`). */
export const SMART_TODO_PACKAGE_NAME = "omp-smart-todo";
/** The in-repo package root the built-in factory is imported from. */
export const SMART_TODO_BUILTIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "smart-todo");

/** Directories walked upward from an entry file when looking for its package.json. */
const PACKAGE_WALK_LIMIT = 8;

function canonical(path: string): string {
  const lexical = resolve(path);
  try {
    return realpathSync(lexical);
  } catch {
    return lexical;
  }
}

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Name of the nearest enclosing package, or undefined when none is readable. */
function nearestPackageName(file: string): string | undefined {
  let dir = dirname(file);
  for (let i = 0; i < PACKAGE_WALK_LIMIT; i += 1) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
        const name = typeof parsed === "object" && parsed !== null ? (parsed as { name?: unknown }).name : undefined;
        return typeof name === "string" ? name : undefined;
      } catch {
        return undefined; // The nearest manifest decides; an unreadable one is not ours.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Whether a discovered extension entry is a copy of the built-in Smart TODO
 * package: its real path lies inside this repo's `plugins/smart-todo` (the
 * linked-plugin case), or its nearest package.json is named `omp-smart-todo`
 * (the copied/installed case).
 */
export function isSmartTodoExtensionPath(path: string, builtinRoot: string = SMART_TODO_BUILTIN_ROOT): boolean {
  const real = canonical(path);
  if (isInside(real, canonical(builtinRoot))) return true;
  return nearestPackageName(real) === SMART_TODO_PACKAGE_NAME;
}

export interface BuiltinExtensionInput<Factory> {
  /** `none` tool preset (`restrictToolNames`): no extension of any kind loads. */
  restricted: boolean;
  /** Built-in factories for this session, in load order. */
  factories: readonly Factory[];
  /** Result of `discoverSessionExtensionPaths({}, cwd, settings)` for this session. */
  discoveredExtensionPaths: readonly string[];
  /** `preloadedExtensionPaths` of the untrusted-project gate, when it applies. */
  untrustedExtensionPaths?: readonly string[];
  /** Test seam; production uses the in-repo package root. */
  builtinRoot?: string;
}

export interface BuiltinExtensionOptions<Factory> {
  extensions?: Factory[];
  preloadedExtensionPaths?: string[];
}

/**
 * `createAgentSession` options that load the built-ins exactly once.
 *
 * - restricted: `{}` — nothing is added.
 * - untrusted project: the gate's path list minus the built-in's package.
 * - trusted project, package not installed as a plugin: only `extensions`;
 *   the SDK keeps running its own discovery, exactly as before.
 * - trusted project, package also installed: the discovered list minus the
 *   built-in's package as `preloadedExtensionPaths`. The SDK then loads that
 *   list with the same `loadExtensions(paths, cwd, eventBus)` call it would
 *   have made on its own discovery result (sdk.ts, the two final branches of
 *   the extension load), so every other extension loads unchanged.
 */
export function resolveBuiltinExtensionOptions<Factory>(input: BuiltinExtensionInput<Factory>): BuiltinExtensionOptions<Factory> {
  if (input.restricted || input.factories.length === 0) return {};
  const keep = (path: string): boolean => !isSmartTodoExtensionPath(path, input.builtinRoot);
  const extensions = [...input.factories];
  if (input.untrustedExtensionPaths) {
    return { extensions, preloadedExtensionPaths: input.untrustedExtensionPaths.filter(keep) };
  }
  const filtered = input.discoveredExtensionPaths.filter(keep);
  if (filtered.length === input.discoveredExtensionPaths.length) return { extensions };
  return { extensions, preloadedExtensionPaths: filtered };
}

/** Concatenate inline factory lists from several option sources, dropping empties. */
export function mergeExtensionFactories<Factory>(...lists: (readonly Factory[] | undefined)[]): { extensions?: Factory[] } {
  const merged = lists.flatMap((list) => list ?? []);
  return merged.length > 0 ? { extensions: merged } : {};
}
