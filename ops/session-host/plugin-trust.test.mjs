import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  getEnabledPlugins,
  resolvePluginExtensionPaths,
  resolvePluginToolPaths,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins";

async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("./plugin-trust.ts");
  } catch {
    return import("./plugin-trust.ts");
  }
}

const { resolveUntrustedPluginSessionOptions } = await loadSubject();

// Real SDK discovery fixture (#205 Phase 0): a user plugin root under a
// fixture home and a project plugin root at an ancestor of the session cwd.
// `shared-plugin` exists in both roots — the SDK's merged view shadows the
// user entry with the project one. The gate must drop every project entry
// and restore the user entry, while `global-only` stays available.
async function writePluginRoot(t, root, plugins) {
  await mkdir(join(root, "node_modules"), { recursive: true });
  const deps = {};
  const lockPlugins = {};
  for (const [name, spec] of Object.entries(plugins)) {
    const { version, extraFeature = false } = typeof spec === "string" ? { version: spec } : spec;
    deps[name] = version;
    lockPlugins[name] = { enabled: true };
    const pkgDir = join(root, "node_modules", name);
    await mkdir(join(pkgDir, "src"), { recursive: true });
    await mkdir(join(pkgDir, "tools"), { recursive: true });
    await writeFile(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name,
        version,
        omp: {
          extensions: ["./src/index.ts"],
          tools: "./tools/probe.ts",
          ...(extraFeature
            ? { features: { extra: { default: true, extensions: ["./src/extra.ts"] } } }
            : {}),
        },
      }),
    );
    await writeFile(join(pkgDir, "src", "index.ts"), `export default () => {};\n`);
    await writeFile(join(pkgDir, "tools", "probe.ts"), `export default () => {};\n`);
    if (extraFeature) await writeFile(join(pkgDir, "src", "extra.ts"), `export default () => {};\n`);
  }
  await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: deps }));
  await writeFile(join(root, "omp-plugins.lock.json"), JSON.stringify({ plugins: lockPlugins }));
}

async function createFixture(t) {
  const base = await mkdtemp(join(tmpdir(), "omp205-plugin-trust-"));
  const home = join(base, "home");
  const agentDir = join(base, "agent");
  const project = join(base, "project");
  const cwd = join(project, "packages", "child");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writePluginRoot(t, join(home, ".omp", "plugins"), {
    "shared-plugin": "1.0.0",
    "global-only": "1.0.0",
  });
  await writePluginRoot(t, join(project, ".omp", "plugins"), {
    "shared-plugin": "9.9.9",
    "project-only": "1.0.0",
  });
  t.after(() => rm(base, { recursive: true, force: true }));
  return { home, agentDir, project, cwd };
}

test("SDK merges project plugins over same-named user plugins", async (t) => {
  const { home, project, cwd } = await createFixture(t);
  const merged = await getEnabledPlugins(cwd, { home });
  const byName = new Map(merged.map((plugin) => [plugin.name, plugin]));

  assert.equal(byName.get("shared-plugin")?.scope, "project");
  assert.equal(byName.get("shared-plugin")?.version, "9.9.9");
  assert.equal(byName.get("global-only")?.scope, "user");
  assert.equal(byName.get("project-only")?.scope, "project");
  assert.ok(byName.get("shared-plugin")?.path.startsWith(join(project, ".omp", "plugins")));
});

test("untrusted gating drops project plugins and restores the shadowed user plugin", async (t) => {
  const { home, agentDir, project, cwd } = await createFixture(t);
  const merged = await getEnabledPlugins(cwd, { home });
  const userExtension = join(agentDir, "extensions", "user.ts");

  const extensionPaths = [];
  const customToolPaths = [];
  for (const plugin of merged) {
    extensionPaths.push(...resolvePluginExtensionPaths(plugin));
    for (const path of resolvePluginToolPaths(plugin)) {
      // The SDK tags every plugin tool `user`; scope comes from the root.
      customToolPaths.push({ path, source: { provider: "plugin", providerName: "Plugin", level: "user" } });
    }
  }
  extensionPaths.push(userExtension);
  customToolPaths.push({ path: join(agentDir, "tools", "user.ts"), source: { provider: "native", providerName: "Native", level: "user" } });

  const gated = await resolveUntrustedPluginSessionOptions(cwd, agentDir, { extensionPaths, customToolPaths }, { home });
  assert.ok(gated);
  assert.equal(gated.enableMCP, false);

  // No project-root entry survives, in either spelling.
  for (const path of [...gated.preloadedExtensionPaths, ...gated.preloadedCustomToolPaths.map((tool) => tool.path)]) {
    assert.ok(!path.startsWith(join(project, ".omp", "plugins")), `project entry leaked: ${path}`);
  }
  assert.ok(!gated.preloadedExtensionPaths.some((path) => path.includes("project-only")));
  assert.ok(!gated.preloadedCustomToolPaths.some((tool) => tool.path.includes("project-only")));

  // The global (user) copies are present: the shadowed shared-plugin, the
  // global-only plugin, and the unrelated user extension/tool.
  const userShared = join(home, ".omp", "plugins", "node_modules", "shared-plugin", "src", "index.ts");
  const userSharedTool = join(home, ".omp", "plugins", "node_modules", "shared-plugin", "tools", "probe.ts");
  const globalOnly = join(home, ".omp", "plugins", "node_modules", "global-only", "src", "index.ts");
  assert.ok(gated.preloadedExtensionPaths.includes(userShared), "shadowed user extension restored");
  assert.ok(gated.preloadedCustomToolPaths.some((tool) => tool.path === userSharedTool), "shadowed user tool restored");
  assert.ok(gated.preloadedExtensionPaths.includes(globalOnly));
  assert.ok(gated.preloadedExtensionPaths.includes(userExtension));
  assert.equal(gated.preloadedExtensionPaths.filter((path) => path.endsWith("shared-plugin/src/index.ts")).length, 1);
});

test("project overrides keep disabled globals disabled and reduce restored features", async (t) => {
  // The trust prompt comes from an unrelated .omp/plugins presence; the
  // project's plugin-overrides.json disables two globals (one also shadowed)
  // and reduces the shadowed shared-plugin to no features.
  const base = await mkdtemp(join(tmpdir(), "omp205-plugin-trust-overrides-"));
  const home = join(base, "home");
  const agentDir = join(base, "agent");
  const project = join(base, "project");
  const cwd = join(project, "packages", "child");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writePluginRoot(t, join(home, ".omp", "plugins"), {
    "shared-plugin": { version: "1.0.0", extraFeature: true },
    "global-only": "1.0.0",
    "disabled-shared": "1.0.0",
  });
  // The cwd override also makes cwd the nearest project anchor.
  await writePluginRoot(t, join(cwd, ".omp", "plugins"), {
    "shared-plugin": "9.9.9",
    "disabled-shared": "9.9.9",
  });
  // The SDK reads plugin overrides at the session cwd only, not ancestors.
  await mkdir(join(cwd, ".omp"), { recursive: true });
  await writeFile(
    join(cwd, ".omp", "plugin-overrides.json"),
    JSON.stringify({ disabled: ["global-only", "disabled-shared"], features: { "shared-plugin": [] } }),
  );
  t.after(() => rm(base, { recursive: true, force: true }));

  const merged = await getEnabledPlugins(cwd, { home });
  assert.deepEqual(merged.map((plugin) => plugin.name), ["shared-plugin"]);
  assert.equal(merged[0]?.scope, "project");

  const extensionPaths = [];
  const customToolPaths = [];
  for (const plugin of merged) {
    extensionPaths.push(...resolvePluginExtensionPaths(plugin));
    for (const path of resolvePluginToolPaths(plugin)) {
      customToolPaths.push({ path, source: { provider: "plugin", providerName: "Plugin", level: "user" } });
    }
  }

  const gated = await resolveUntrustedPluginSessionOptions(cwd, agentDir, { extensionPaths, customToolPaths }, { home });
  assert.ok(gated);
  // Shadowed user copy restored, with the project's reduced (empty) features:
  // its default-on `extra` feature must not come back.
  assert.ok(gated.preloadedExtensionPaths.includes(join(home, ".omp", "plugins", "node_modules", "shared-plugin", "src", "index.ts")));
  assert.ok(!gated.preloadedExtensionPaths.some((path) => path.endsWith("src/extra.ts")), "reduced features respected");
  assert.ok(gated.preloadedCustomToolPaths.some((tool) => tool.path.endsWith("shared-plugin/tools/probe.ts")));
  // Disabled globals stay disabled, shadowed or not.
  assert.ok(!gated.preloadedExtensionPaths.some((path) => path.includes("global-only")));
  assert.ok(!gated.preloadedExtensionPaths.some((path) => path.includes("disabled-shared")));
  assert.ok(!gated.preloadedCustomToolPaths.some((tool) => tool.path.includes("global-only") || tool.path.includes("disabled-shared")));
});

test("trusted projects and clean projects stay on the normal load path", async (t) => {
  const { home, agentDir, cwd } = await createFixture(t);
  const { trustProject } = await import("../../lib/project-trust.ts");

  assert.deepEqual(trustProject(cwd, agentDir), { requiresTrust: true, trusted: true });
  assert.equal(
    await resolveUntrustedPluginSessionOptions(cwd, agentDir, { extensionPaths: [], customToolPaths: [] }, { home }),
    undefined,
  );
});
