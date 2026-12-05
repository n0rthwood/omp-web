// #169: the Settings static-content tree groups rows by project and falls
// back to a conversation title for the row label. These are the pure helpers
// behind that presentation; markup and wording are out of scope here.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { groupStaticMappingsByProject, staticMappingTitle } = await jiti.import("./static-content-helpers.ts");

function mapping(id, createdAt, overrides = {}) {
  return {
    id,
    label: `Label ${id}`,
    lifecycle: "persistent",
    persistent: true,
    state: "active",
    sourceKind: "generated",
    entryFile: "index.html",
    createdAt,
    updatedAt: createdAt,
    contentRetained: true,
    writeDir: `/tmp/${id}`,
    publicPath: `static/m1/${id}/index.html`,
    ...overrides,
  };
}

const groupKeys = (groups) => groups.map((group) => group.key);
const idsIn = (group) => group.mappings.map((row) => row.id);

test("a projectRoot groups rows under that exact root across source kinds", () => {
  const groups = groupStaticMappingsByProject([
    mapping("generated-rooted", "2026-11-01T00:00:00.000Z", { projectRoot: "/srv/joysort.com" }),
    mapping("external-rooted", "2026-11-02T00:00:00.000Z", { projectRoot: "/srv/joysort.com", sourceKind: "external", sourceRoot: "/opt/report/a" }),
    mapping("temporary-rooted", "2026-11-03T00:00:00.000Z", { projectRoot: "/srv/other", sourceKind: "temporary-source" }),
  ]);

  assert.deepEqual(groupKeys(groups), ["project:/srv/other", "project:/srv/joysort.com"]);
  const rooted = groups.find((group) => group.key === "project:/srv/joysort.com");
  assert.equal(rooted.kind, "project");
  assert.equal(rooted.root, "/srv/joysort.com");
  // The external row with a projectRoot joins the project group, not "external".
  assert.deepEqual(idsIn(rooted), ["external-rooted", "generated-rooted"]);
  assert.equal(groups.some((group) => group.kind === "external"), false);
});

test("rows without a projectRoot fall back to external, then legacy", () => {
  const groups = groupStaticMappingsByProject([
    mapping("external-row", "2026-11-01T00:00:00.000Z", { sourceKind: "external", sourceRoot: "/opt/report/a" }),
    mapping("temporary-row", "2026-11-02T00:00:00.000Z", { sourceKind: "temporary-source", sourceRoot: "/opt/report/b" }),
    mapping("generated-row", "2026-11-03T00:00:00.000Z"),
    mapping("blank-root", "2026-11-04T00:00:00.000Z", { projectRoot: "   ", sourceKind: "generated" }),
  ]);

  assert.deepEqual(groupKeys(groups), ["legacy", "external"]);
  const external = groups.find((group) => group.key === "external");
  assert.equal(external.kind, "external");
  assert.equal(external.root, undefined);
  assert.deepEqual(idsIn(external), ["temporary-row", "external-row"]);
  const legacy = groups.find((group) => group.key === "legacy");
  assert.equal(legacy.kind, "legacy");
  assert.deepEqual(idsIn(legacy), ["blank-root", "generated-row"]);
});

test("groups order by their newest createdAt, undated groups last, ties by key", () => {
  const groups = groupStaticMappingsByProject([
    mapping("old-project", "2026-10-01T00:00:00.000Z", { projectRoot: "/srv/old" }),
    mapping("new-external", "2026-12-01T00:00:00.000Z", { sourceKind: "external", sourceRoot: "/opt/report/a" }),
    mapping("undated-legacy", "not-a-date"),
    mapping("tie-b", "2026-11-10T00:00:00.000Z", { projectRoot: "/srv/b" }),
    mapping("tie-a", "2026-11-10T00:00:00.000Z", { projectRoot: "/srv/a" }),
    mapping("mid-project", "2026-11-20T00:00:00.000Z", { projectRoot: "/srv/mid" }),
  ]);

  assert.deepEqual(groupKeys(groups), [
    "external",
    "project:/srv/mid",
    "project:/srv/a",
    "project:/srv/b",
    "project:/srv/old",
    "legacy",
  ]);
});

test("mappings inside a group are newest first, undated last, ties by id", () => {
  const groups = groupStaticMappingsByProject([
    mapping("b-tie", "2026-11-10T00:00:00.000Z", { projectRoot: "/srv/p" }),
    mapping("undated", "nope", { projectRoot: "/srv/p" }),
    mapping("newest", "2026-12-02T00:00:00.000Z", { projectRoot: "/srv/p" }),
    mapping("a-tie", "2026-11-10T00:00:00.000Z", { projectRoot: "/srv/p" }),
    mapping("middle", "2026-11-20T00:00:00.000Z", { projectRoot: "/srv/p" }),
  ]);

  assert.equal(groups.length, 1);
  assert.deepEqual(idsIn(groups[0]), ["newest", "middle", "a-tie", "b-tie", "undated"]);
});

test("staticMappingTitle falls back label, then conversation title, then id", () => {
  assert.equal(staticMappingTitle(mapping("m1", "2026-11-01T00:00:00.000Z", { label: "Launch page" }), "Ship it"), "Launch page");
  assert.equal(staticMappingTitle(mapping("m2", "2026-11-01T00:00:00.000Z", { label: "   " }), "Ship it"), "Ship it");
  assert.equal(staticMappingTitle(mapping("m3", "2026-11-01T00:00:00.000Z", { label: "" }), "  "), "m3");
  assert.equal(staticMappingTitle(mapping("m4", "2026-11-01T00:00:00.000Z", { label: "\t\n" })), "m4");
  assert.equal(staticMappingTitle(mapping("m5", "2026-11-01T00:00:00.000Z", { label: "  Padded  " })), "Padded");
});