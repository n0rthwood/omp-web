import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});

const store = await jiti.import("./voice-config-store.ts");

const SAVED_ENV = {
  OMP_WEB_VOICE_CONFIG_FILE: process.env.OMP_WEB_VOICE_CONFIG_FILE,
  HOME: process.env.HOME,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Point the store at a fresh temp file; returns the file path. */
function freshConfigFile() {
  const dir = mkdtempSync(join(tmpdir(), "omp-web-voice-config-"));
  const path = join(dir, "omp-web-voice.json");
  process.env.OMP_WEB_VOICE_CONFIG_FILE = path;
  return path;
}

test("voiceConfigFilePath prefers the test override, else HOME/.omp/agent", (t) => {
  t.after(restoreEnv);
  const override = freshConfigFile(t);
  assert.equal(store.voiceConfigFilePath(), override);

  delete process.env.OMP_WEB_VOICE_CONFIG_FILE;
  process.env.HOME = "/home/test-user";
  assert.equal(store.voiceConfigFilePath(), join("/home/test-user", ".omp/agent/omp-web-voice.json"));
});

test("readVoiceConfig: missing or corrupt file means no configuration", (t) => {
  t.after(restoreEnv);
  const path = freshConfigFile();

  assert.deepEqual(store.readVoiceConfig(), {});

  writeFileSync(path, "{not json", { mode: 0o600 });
  assert.deepEqual(store.readVoiceConfig(), {});

  writeFileSync(path, '[{"junk":true}]', { mode: 0o600 });
  assert.deepEqual(store.readVoiceConfig(), {});
});

test("readVoiceConfig: values are trimmed, junk fields and sections dropped", (t) => {
  t.after(restoreEnv);
  const path = freshConfigFile();

  writeFileSync(path, JSON.stringify({
    studio: { url: "  http://studio.local:8320  ", key: "  svc-key  ", junk: 1 },
    standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", key: "virt-key" },
    unknownSection: { url: "http://ignored" },
  }), { mode: 0o600 });

  assert.deepEqual(store.readVoiceConfig(), {
    studio: { url: "http://studio.local:8320", key: "svc-key" },
    standard: {
      url: "http://litellm.local/v1/audio/transcriptions",
      model: "dictate-polish",
      key: "virt-key",
    },
  });

  // Sections that are not plain objects are ignored entirely.
  writeFileSync(path, JSON.stringify({ studio: "junk", standard: 42 }), { mode: 0o600 });
  assert.deepEqual(store.readVoiceConfig(), {});
});

test("writeVoiceConfig writes atomically at 0600 and creates the parent directory", (t) => {
  t.after(restoreEnv);
  const dir = mkdtempSync(join(tmpdir(), "omp-web-voice-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.OMP_WEB_VOICE_CONFIG_FILE = join(dir, "nested", "deeper", "omp-web-voice.json");

  store.writeVoiceConfig({ studio: { url: "http://studio.local:8320", key: "svc-key" } });

  const path = store.voiceConfigFilePath();
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf-8")), {
    studio: { url: "http://studio.local:8320", key: "svc-key" },
  });
  assert.deepEqual(store.readVoiceConfig(), { studio: { url: "http://studio.local:8320", key: "svc-key" } });
});

test("getVoiceStudioConfig requires both url and key; hot read per call", (t) => {
  t.after(restoreEnv);
  const path = freshConfigFile();

  assert.equal(store.getVoiceStudioConfig(), null);
  assert.equal(store.getVoiceStudioConfig(), null); // missing file, twice: no caching surprises

  store.writeVoiceConfig({ studio: { url: "http://studio.local:8320", key: "" } });
  assert.equal(store.getVoiceStudioConfig(), null);

  store.writeVoiceConfig({ studio: { url: "http://studio.local:8320", key: "svc-key" } });
  assert.deepEqual(store.getVoiceStudioConfig(), { url: "http://studio.local:8320", key: "svc-key" });

  // Hot read: an external write is visible without any restart.
  writeFileSync(path, JSON.stringify({ studio: { url: "http://other:8320", key: "svc-key-2" } }), { mode: 0o600 });
  assert.deepEqual(store.getVoiceStudioConfig(), { url: "http://other:8320", key: "svc-key-2" });
});

test("getVoiceStandardConfig requires url, model and key", (t) => {
  t.after(restoreEnv);
  freshConfigFile();

  store.writeVoiceConfig({ standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", key: "" } });
  assert.equal(store.getVoiceStandardConfig(), null);

  store.writeVoiceConfig({ standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "", key: "virt-key" } });
  assert.equal(store.getVoiceStandardConfig(), null);

  store.writeVoiceConfig({
    standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", key: "virt-key" },
  });
  assert.deepEqual(store.getVoiceStandardConfig(), {
    url: "http://litellm.local/v1/audio/transcriptions",
    model: "dictate-polish",
    key: "virt-key",
  });
});

test("maskVoiceConfig never exposes raw keys", (t) => {
  t.after(restoreEnv);
  freshConfigFile();

  assert.deepEqual(store.maskVoiceConfig({}), {});

  assert.deepEqual(
    store.maskVoiceConfig({
      studio: { url: "http://studio.local:8320", key: "svc-key" },
      standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", key: "virt-key" },
    }),
    {
      studio: { url: "http://studio.local:8320", hasKey: true },
      standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", hasKey: true },
    },
  );

  // Partially configured sections still surface (url without key, and vice versa).
  assert.deepEqual(
    store.maskVoiceConfig({ studio: { url: "http://studio.local:8320", key: "" } }),
    { studio: { url: "http://studio.local:8320", hasKey: false } },
  );
  assert.deepEqual(
    store.maskVoiceConfig({ standard: { url: "", model: "dictate-polish", key: "" } }),
    { standard: { url: "", model: "dictate-polish", hasKey: false } },
  );
});

test("applyVoiceConfigPatch seeds and updates each backend", (t) => {
  t.after(restoreEnv);
  freshConfigFile();

  // Seed both backends from empty.
  const seeded = store.applyVoiceConfigPatch({}, {
    studio: { url: "http://studio.local:8320", key: "svc-key" },
    standard: { url: "http://litellm.local/v1/audio/transcriptions", model: "dictate-polish", key: "virt-key" },
  });
  assert.deepEqual(seeded, {
    studio: { url: "http://studio.local:8320", key: "svc-key" },
    standard: {
      url: "http://litellm.local/v1/audio/transcriptions",
      model: "dictate-polish",
      key: "virt-key",
    },
  });

  // Changing url keeps the stored key; model updates independently.
  const reUrl = store.applyVoiceConfigPatch(seeded, {
    studio: { url: "http://studio2.local:8320/" },
    standard: { model: "dictate-v2" },
  });
  assert.deepEqual(reUrl, {
    studio: { url: "http://studio2.local:8320/", key: "svc-key" },
    standard: {
      url: "http://litellm.local/v1/audio/transcriptions",
      model: "dictate-v2",
      key: "virt-key",
    },
  });

  // An empty patch is a no-op round-trip of the current config.
  assert.deepEqual(store.applyVoiceConfigPatch(reUrl, {}), reUrl);

  // Unknown top-level fields are ignored, not stored.
  assert.deepEqual(store.applyVoiceConfigPatch(reUrl, { junk: { url: "http://x" } }), reUrl);
});

test("applyVoiceConfigPatch key semantics: omitted/empty keeps, clearKey clears", (t) => {
  t.after(restoreEnv);
  freshConfigFile();

  const base = { studio: { url: "http://studio.local:8320", key: "svc-key" } };

  // Omitted key keeps the stored key.
  assert.deepEqual(
    store.applyVoiceConfigPatch(base, { studio: { url: "http://studio2.local:8320" } }),
    { studio: { url: "http://studio2.local:8320", key: "svc-key" } },
  );

  // Empty key keeps the stored key.
  assert.deepEqual(store.applyVoiceConfigPatch(base, { studio: { key: "" } }), base);

  // clearKey removes the key but keeps the url.
  assert.deepEqual(
    store.applyVoiceConfigPatch(base, { studio: { clearKey: true } }),
    { studio: { url: "http://studio.local:8320", key: "" } },
  );

  // clearKey is the final word: clearKey + a fresh key clears (the UI never
  // sends the two together; the store evaluates clearKey after the key).
  assert.deepEqual(
    store.applyVoiceConfigPatch(base, { studio: { clearKey: true, key: "new-key" } }),
    { studio: { url: "http://studio.local:8320", key: "" } },
  );

  // standard follows the same rules for its key.
  const standardBase = { standard: { url: "http://l.local/x", model: "m", key: "k" } };
  assert.deepEqual(store.applyVoiceConfigPatch(standardBase, { standard: { key: "" } }), standardBase);
  assert.deepEqual(
    store.applyVoiceConfigPatch(standardBase, { standard: { clearKey: true } }),
    { standard: { url: "http://l.local/x", model: "m", key: "" } },
  );
});

test("applyVoiceConfigPatch empty url/model clears the field; all-empty sections drop", (t) => {
  t.after(restoreEnv);
  freshConfigFile();

  const base = {
    studio: { url: "http://studio.local:8320", key: "svc-key" },
    standard: { url: "http://l.local/x", model: "m", key: "k" },
  };

  // Clearing the url keeps the key (section stays partially configured).
  assert.deepEqual(
    store.applyVoiceConfigPatch(base, { studio: { url: "" } }),
    { studio: { url: "", key: "svc-key" }, standard: base.standard },
  );

  // Clearing everything drops the section from the stored config.
  const cleared = store.applyVoiceConfigPatch(base, {
    studio: { url: "", clearKey: true },
    standard: { url: "", model: "", clearKey: true },
  });
  assert.deepEqual(cleared, {});
});

test("applyVoiceConfigPatch validates urls and patch shapes with user-facing errors", (t) => {
  t.after(restoreEnv);
  freshConfigFile();

  for (const badUrl of ["ftp://studio.local", "not a url", "studio.local:8320", "javascript:alert(1)"]) {
    assert.throws(
      () => store.applyVoiceConfigPatch({}, { studio: { url: badUrl } }),
      /must be a valid http:\/\/ or https:\/\/ URL/,
      `url ${badUrl} should be rejected`,
    );
  }
  // url with whitespace is trimmed before validation.
  assert.deepEqual(
    store.applyVoiceConfigPatch({}, { studio: { url: "  http://studio.local:8320  " } }),
    { studio: { url: "http://studio.local:8320", key: "" } },
  );

  assert.throws(() => store.applyVoiceConfigPatch({}, "junk"), /must be an object/);
  assert.throws(() => store.applyVoiceConfigPatch({}, { studio: "junk" }), /`studio` section must be an object/);
  assert.throws(() => store.applyVoiceConfigPatch({}, { studio: { url: 42 } }), /Voice Studio URL must be a string/);
  assert.throws(() => store.applyVoiceConfigPatch({}, { standard: { model: 42 } }), /Transcription model must be a string/);
  assert.throws(() => store.applyVoiceConfigPatch({}, { studio: { clearKey: "yes" } }), /clearKey/);
  assert.throws(
    () => store.applyVoiceConfigPatch({}, { standard: { url: "http://ok.local", key: 7 } }),
    /Transcription key must be a string/,
  );
});
