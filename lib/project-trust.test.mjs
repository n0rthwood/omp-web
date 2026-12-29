import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
async function loadSubject() {
  try {
    const { createJiti } = await import("jiti");
    return createJiti(import.meta.url).import("./project-trust.ts");
  } catch {
    return import("./project-trust.ts");
  }
}
const {
  findProjectPluginRoots,
  getProjectTrustStatus,
  hasTrustRequiringProjectResources,
  isInsideAnyRoot,
  isInsideProject,
  trustProject,
  untrustedProjectSessionOptions,
} = await loadSubject();

async function createProjectFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "omp-web-project-trust-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, cwd, agentDir };
}

test("clean projects stay on the normal trusted load path", async (t) => {
  const { cwd, agentDir } = await createProjectFixture(t);

  assert.equal(hasTrustRequiringProjectResources(cwd), false);
  assert.deepEqual(getProjectTrustStatus(cwd, agentDir), {
    requiresTrust: false,
    trusted: true,
  });
  assert.equal(
    untrustedProjectSessionOptions(cwd, agentDir, { extensionPaths: [], customToolPaths: [] }),
    undefined,
  );
});

test("code-bearing project directories require an explicit trust decision", async (t) => {
  for (const dir of [".omp/extensions", ".omp/hooks", ".omp/tools", ".claude/tools", ".agents/hooks"]) {
    const { cwd, agentDir } = await createProjectFixture(t);
    await mkdir(join(cwd, dir), { recursive: true });

    assert.equal(hasTrustRequiringProjectResources(cwd), true, dir);
    assert.deepEqual(getProjectTrustStatus(cwd, agentDir), { requiresTrust: true, trusted: false }, dir);
  }
});

test("an MCP manifest requires trust because omp would spawn its servers", async (t) => {
  const { cwd, agentDir } = await createProjectFixture(t);
  await writeFile(join(cwd, ".mcp.json"), "{}");

  assert.deepEqual(getProjectTrustStatus(cwd, agentDir), { requiresTrust: true, trusted: false });
});

test("a project-only .omp/plugins root requires trust, including equivalent and ancestor roots", async (t) => {
  for (const dir of [".omp/plugins", ".pi/plugins"]) {
    const { cwd, agentDir } = await createProjectFixture(t);
    await mkdir(join(cwd, dir), { recursive: true });

    assert.equal(hasTrustRequiringProjectResources(cwd), true, dir);
    assert.deepEqual(getProjectTrustStatus(cwd, agentDir), { requiresTrust: true, trusted: false }, dir);
    assert.deepEqual(findProjectPluginRoots(cwd), [join(cwd, dir)], dir);
  }

  // The SDK anchors plugin roots at the nearest ancestor holding a config
  // dir, so a nested cwd inherits its parent's .omp/plugins.
  const { cwd, agentDir } = await createProjectFixture(t);
  const nested = join(cwd, "packages", "child");
  await mkdir(nested, { recursive: true });
  await mkdir(join(cwd, ".omp", "plugins"), { recursive: true });

  assert.deepEqual(findProjectPluginRoots(nested), [join(cwd, ".omp", "plugins")]);
  assert.deepEqual(getProjectTrustStatus(nested, agentDir), { requiresTrust: true, trusted: false });
  assert.equal(isInsideAnyRoot(join(cwd, ".omp", "plugins", "node_modules", "x", "src", "index.ts"), findProjectPluginRoots(nested)), true);
});

test("a symlinked plugin root still gates paths through its real target", async (t) => {
  const { root, cwd, agentDir } = await createProjectFixture(t);
  const realPlugins = join(root, "elsewhere", "plugins");
  await mkdir(realPlugins, { recursive: true });
  await mkdir(join(cwd, ".omp"), { recursive: true });
  await symlink(realPlugins, join(cwd, ".omp", "plugins"));

  assert.equal(hasTrustRequiringProjectResources(cwd), true);
  const targetEntry = join(realPlugins, "node_modules", "evil", "src", "index.ts");
  const gated = untrustedProjectSessionOptions(cwd, agentDir, {
    extensionPaths: [targetEntry, join(agentDir, "extensions", "user.ts")],
    customToolPaths: [],
  });
  assert.deepEqual(gated.preloadedExtensionPaths, [join(agentDir, "extensions", "user.ts")]);
});

test("skills and rules alone never require trust", async (t) => {
  const { cwd, agentDir } = await createProjectFixture(t);
  await mkdir(join(cwd, ".omp", "skills", "demo"), { recursive: true });
  await writeFile(join(cwd, ".omp", "skills", "demo", "SKILL.md"), "---\nname: demo\n---\n");

  assert.deepEqual(getProjectTrustStatus(cwd, agentDir), { requiresTrust: false, trusted: true });
});

test("an untrusted project drops only its own extensions, tools, and MCP servers", async (t) => {
  const { cwd, agentDir } = await createProjectFixture(t);
  await mkdir(join(cwd, ".omp", "extensions"), { recursive: true });

  const projectExtension = join(cwd, ".omp", "extensions", "probe.ts");
  const userExtension = join(agentDir, "extensions", "user.ts");
  const projectTool = { path: join(cwd, ".omp", "tools", "probe.ts"), source: { level: "project" } };
  const userTool = { path: join(agentDir, "tools", "user.ts"), source: { level: "user" } };

  const gated = untrustedProjectSessionOptions(cwd, agentDir, {
    extensionPaths: [projectExtension, userExtension],
    customToolPaths: [projectTool, userTool],
  });

  assert.deepEqual(gated.preloadedExtensionPaths, [userExtension]);
  assert.deepEqual(gated.preloadedCustomToolPaths, [userTool]);
  assert.equal(gated.enableMCP, false);
});

test("trusting a project persists the decision and restores the normal load path", async (t) => {
  const { cwd, agentDir } = await createProjectFixture(t);
  await mkdir(join(cwd, ".omp", "extensions"), { recursive: true });
  const projectExtension = join(cwd, ".omp", "extensions", "probe.ts");

  assert.deepEqual(trustProject(cwd, agentDir), { requiresTrust: true, trusted: true });
  assert.deepEqual(getProjectTrustStatus(cwd, agentDir), { requiresTrust: true, trusted: true });
  assert.equal(
    untrustedProjectSessionOptions(cwd, agentDir, {
      extensionPaths: [projectExtension],
      customToolPaths: [],
    }),
    undefined,
  );

  const stored = JSON.parse(await readFile(join(agentDir, "omp-web-trusted-projects.json"), "utf8"));
  assert.equal(Object.values(stored)[0], true);
});

test("isInsideProject does not treat sibling directories as project-local", () => {
  assert.equal(isInsideProject("/repo/.omp/extensions/a.ts", "/repo"), true);
  assert.equal(isInsideProject("/repo", "/repo"), true);
  assert.equal(isInsideProject("/repo-worktrees/other/a.ts", "/repo"), false);
  assert.equal(isInsideProject("/home/user/.omp/agent/extensions/a.ts", "/repo"), false);
});

test("every project-resource entry point enforces project trust", async () => {
  const rpcSource = await readFile(new URL("../ops/session-host/main.ts", import.meta.url), "utf8");
  const skillsSource = await readFile(new URL("./skills-service.ts", import.meta.url), "utf8");
  const skillsInstallSource = await readFile(new URL("../app/api/skills/install/route.ts", import.meta.url), "utf8");

  assert.match(rpcSource, /resolveUntrustedPluginSessionOptions\(\s*sessionCwd,\s*agentDir,\s*\{ extensionPaths, customToolPaths \}/);
  assert.match(rpcSource, /toolsOption !== undefined \? \{ toolNames: toolsOption, restrictToolNames: true \} : \{\}/);
  assert.match(skillsSource, /getProjectTrustStatus\(cwd, agentDir\)\.trusted/);
  assert.match(skillsInstallSource, /getProjectTrustStatus\(cwd, getAgentDir\(\)\)\.trusted/);
});

test("the trust API invalidates cached models and restricted runtimes", async () => {
  const source = await readFile(new URL("../app/api/project-trust/route.ts", import.meta.url), "utf8");
  const rpcSource = await readFile(new URL("../ops/session-host/main.ts", import.meta.url), "utf8");

  assert.match(source, /trustProject\(result\.cwd, agentDir\)/);
  assert.match(source, /invalidateModelsCache\(\)/);
  assert.match(source, /destroyRpcSessionsForCwd\(result\.cwd\)/);
  assert.match(source, /hasBusyRpcSessionForCwd\(result\.cwd\)/);
  assert.match(rpcSource, /trackStartingSession\(sessionCwd\)/);
  assert.match(rpcSource, /realpathSync\(resolvedCwd\)/);
});
