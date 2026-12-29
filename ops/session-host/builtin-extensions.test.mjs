import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("./builtin-extensions.ts");
  } catch {
    return import("./builtin-extensions.ts");
  }
}

const {
  SMART_TODO_BUILTIN_ROOT,
  isSmartTodoExtensionPath,
  mergeExtensionFactories,
  resolveBuiltinExtensionOptions,
} = await loadSubject();

const here = dirname(fileURLToPath(import.meta.url));
const factory = () => {};

// #209 fixture: a PluginManager root holding (a) a symlink to the built-in's
// package, as `omp plugin link` creates, (b) a copied install of the same
// package, and (c) an unrelated plugin that must keep loading.
async function createFixture(t) {
  const base = await mkdtemp(join(tmpdir(), "omp209-builtin-ext-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const builtinRoot = join(base, "repo", "plugins", "smart-todo");
  await mkdir(join(builtinRoot, "src"), { recursive: true });
  await writeFile(join(builtinRoot, "package.json"), JSON.stringify({ name: "omp-smart-todo" }));
  await writeFile(join(builtinRoot, "src", "index.ts"), "export default () => {};\n");

  const modules = join(base, "home", ".omp", "plugins", "node_modules");
  await mkdir(modules, { recursive: true });
  await symlink(builtinRoot, join(modules, "omp-smart-todo"));

  const copied = join(base, "other-home", ".omp", "plugins", "node_modules", "omp-smart-todo");
  await mkdir(join(copied, "src"), { recursive: true });
  await writeFile(join(copied, "package.json"), JSON.stringify({ name: "omp-smart-todo", version: "1.0.0" }));
  await writeFile(join(copied, "src", "index.ts"), "export default () => {};\n");

  const other = join(modules, "llada-imagegen");
  await mkdir(join(other, "src"), { recursive: true });
  await writeFile(join(other, "package.json"), JSON.stringify({ name: "llada-imagegen" }));
  await writeFile(join(other, "src", "index.ts"), "export default () => {};\n");

  return {
    builtinRoot,
    linked: join(modules, "omp-smart-todo", "src", "index.ts"),
    copied: join(copied, "src", "index.ts"),
    other: join(other, "src", "index.ts"),
    loose: join(base, "agent", "extensions", "user.ts"), // does not exist: lexical fallback
  };
}

test("recognises a linked and a copied install of the built-in package only", async (t) => {
  const f = await createFixture(t);
  assert.equal(isSmartTodoExtensionPath(f.linked, f.builtinRoot), true);
  assert.equal(isSmartTodoExtensionPath(f.copied, f.builtinRoot), true);
  assert.equal(isSmartTodoExtensionPath(f.other, f.builtinRoot), false);
  assert.equal(isSmartTodoExtensionPath(f.loose, f.builtinRoot), false);
  // The real in-repo entry is recognised with the production root.
  assert.equal(isSmartTodoExtensionPath(join(SMART_TODO_BUILTIN_ROOT, "src", "index.ts")), true);
  assert.equal(isSmartTodoExtensionPath(join(here, "main.ts")), false);
});

test("trusted session without a plugin install only adds the factory (SDK discovery untouched)", async (t) => {
  const f = await createFixture(t);
  const options = resolveBuiltinExtensionOptions({
    restricted: false,
    factories: [factory],
    discoveredExtensionPaths: [f.other, f.loose],
    builtinRoot: f.builtinRoot,
  });
  assert.deepEqual(options, { extensions: [factory] });
  assert.equal("preloadedExtensionPaths" in options, false);
});

test("trusted session with the package also installed preloads every other path, in order", async (t) => {
  const f = await createFixture(t);
  const options = resolveBuiltinExtensionOptions({
    restricted: false,
    factories: [factory],
    discoveredExtensionPaths: [f.loose, f.linked, f.other, f.copied],
    builtinRoot: f.builtinRoot,
  });
  assert.deepEqual(options.extensions, [factory]);
  assert.deepEqual(options.preloadedExtensionPaths, [f.loose, f.other]);
});

test("untrusted session keeps the gate's list minus the built-in package", async (t) => {
  const f = await createFixture(t);
  const options = resolveBuiltinExtensionOptions({
    restricted: false,
    factories: [factory],
    // Discovery saw a project entry the gate already removed; it must not come back.
    discoveredExtensionPaths: [f.loose, f.linked, f.other, "/project/.omp/extensions/evil.ts"],
    untrustedExtensionPaths: [f.loose, f.linked, f.other],
    builtinRoot: f.builtinRoot,
  });
  assert.deepEqual(options.extensions, [factory]);
  assert.deepEqual(options.preloadedExtensionPaths, [f.loose, f.other]);

  // The gate's list is always passed through, even when nothing is filtered.
  const clean = resolveBuiltinExtensionOptions({
    restricted: false,
    factories: [factory],
    discoveredExtensionPaths: [f.other, "/project/.omp/extensions/evil.ts"],
    untrustedExtensionPaths: [f.other],
    builtinRoot: f.builtinRoot,
  });
  assert.deepEqual(clean, { extensions: [factory], preloadedExtensionPaths: [f.other] });
});

test("restricted (`none` preset) sessions get nothing", async (t) => {
  const f = await createFixture(t);
  for (const untrustedExtensionPaths of [undefined, [f.linked, f.other]]) {
    assert.deepEqual(resolveBuiltinExtensionOptions({
      restricted: true,
      factories: [factory],
      discoveredExtensionPaths: [f.linked, f.other],
      untrustedExtensionPaths,
      builtinRoot: f.builtinRoot,
    }), {});
  }
});

test("merges the managed-prompt factory with the built-ins without dropping either", () => {
  const prompt = () => {};
  assert.deepEqual(mergeExtensionFactories([prompt], [factory]), { extensions: [prompt, factory] });
  assert.deepEqual(mergeExtensionFactories(undefined, [factory]), { extensions: [factory] });
  assert.deepEqual(mergeExtensionFactories(undefined, undefined), {});
});

// main.ts runs the host on import, so its wiring is pinned at source level.
test("the host passes the built-in through the resolver and merges it with prompt extensions", async () => {
  const source = await readFile(join(here, "main.ts"), "utf8");
  assert.match(source, /import \{ createSmartTodo \} from "\.\.\/\.\.\/plugins\/smart-todo\/src\/index"/);
  assert.match(source, /factories: \[createSmartTodo\(\{ builtin: true \}\)\]/);
  assert.match(source, /restricted: toolsOption !== undefined/);
  assert.match(source, /untrustedExtensionPaths: untrusted\?\.preloadedExtensionPaths/);
  assert.match(source, /mergeExtensionFactories\(promptOptions\.extensions, builtin\.extensions\)/);
  // The filtered list must be spread AFTER the untrusted gate's own list.
  assert.ok(source.indexOf("...(untrusted ?? {})") < source.indexOf("preloadedExtensionPaths: builtin.preloadedExtensionPaths"));
  // A second, unmerged `extensions` spread after ours would silently drop the built-in.
  assert.equal(source.includes("...promptSessionOptions("), false);
});
