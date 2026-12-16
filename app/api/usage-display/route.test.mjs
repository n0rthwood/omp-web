// Guards /api/usage-display (#190): GET reads the per-host prefs file, PUT
// merges a patch map (junk fields ignored, null deletes) and returns the new
// full prefs; the file is written 0600 by lib/usage-display.ts.
// Individually runnable: bun test app/api/usage-display/route.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "omp190-usage-display-"));
const savedFile = process.env.OMP_WEB_USAGE_DISPLAY_FILE;
process.env.OMP_WEB_USAGE_DISPLAY_FILE = join(dir, "prefs.json");

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, PUT } = await jiti.import("./route.ts");

test.after(() => {
  if (savedFile === undefined) delete process.env.OMP_WEB_USAGE_DISPLAY_FILE;
  else process.env.OMP_WEB_USAGE_DISPLAY_FILE = savedFile;
  rmSync(dir, { recursive: true, force: true });
});

const get = () => GET(new Request("http://localhost/api/usage-display", { headers: { host: "localhost" } }));
const put = (body) =>
  PUT(
    new Request("http://localhost/api/usage-display", {
      method: "PUT",
      headers: { host: "localhost", "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

test("GET starts empty when no prefs file exists", async () => {
  const res = await get();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {});
});

test("PUT merges a patch and returns the full prefs; GET reflects it", async () => {
  const res = await put({ anthropic: { show: false, label: "" }, zai: { label: "GLM" } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    anthropic: { show: false, label: "" },
    zai: { label: "GLM" },
  });
  assert.deepEqual(await (await get()).json(), {
    anthropic: { show: false, label: "" },
    zai: { label: "GLM" },
  });
});

test("junk show/label values and non-object entries are ignored; empty ids skipped", async () => {
  const res = await put({
    anthropic: { show: "yes", label: 42 },
    zai: { show: true },
    "": { show: true },
    junk: "not-an-object",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    anthropic: { show: false, label: "" },
    zai: { label: "GLM", show: true },
  });
});

test("a null entry deletes that provider's preferences", async () => {
  const res = await put({ anthropic: null });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { zai: { label: "GLM", show: true } });
});

test("a non-object body is refused with 400", async () => {
  assert.equal((await put("[1,2]")).status, 400);
  assert.equal((await put('"hello"')).status, 400);
});

test("the prefs file is written 0600", async () => {
  await put({ zai: { show: false } });
  assert.equal(statSync(process.env.OMP_WEB_USAGE_DISPLAY_FILE).mode % 512, 384); // 0600
});
