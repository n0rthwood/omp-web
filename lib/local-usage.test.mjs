import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Database } from "bun:sqlite";

const { readLocalUsage, clearLocalUsageCache } = await import("./local-usage.ts");

// Same column list as `~/.omp/stats.db` `messages` (verified 2026-12-10 via
// `pragma table_info(messages)`), NOT NULLs and all, so the fixture fails
// loudly if the module ever relies on a column the real schema lacks.
const COLUMNS = [
	["id", "INTEGER", "PRIMARY KEY"],
	["session_file", "TEXT", "NOT NULL"],
	["entry_id", "TEXT", "NOT NULL"],
	["folder", "TEXT", "NOT NULL"],
	["model", "TEXT", "NOT NULL"],
	["provider", "TEXT", "NOT NULL"],
	["api", "TEXT", "NOT NULL"],
	["timestamp", "INTEGER", "NOT NULL"],
	["duration", "INTEGER", ""],
	["ttft", "INTEGER", ""],
	["stop_reason", "TEXT", "NOT NULL"],
	["error_message", "TEXT", ""],
	["input_tokens", "INTEGER", "NOT NULL"],
	["output_tokens", "INTEGER", "NOT NULL"],
	["cache_read_tokens", "INTEGER", "NOT NULL"],
	["cache_write_tokens", "INTEGER", "NOT NULL"],
	["total_tokens", "INTEGER", "NOT NULL"],
	["premium_requests", "REAL", "NOT NULL"],
	["aiu_nano", "REAL", ""],
	["cost_input", "REAL", "NOT NULL"],
	["cost_output", "REAL", "NOT NULL"],
	["cost_cache_read", "REAL", "NOT NULL"],
	["cost_cache_write", "REAL", "NOT NULL"],
	["cost_total", "REAL", "NOT NULL"],
	["cost_no_cache_input", "REAL", ""],
	["cost_unpriced", "INTEGER", "NOT NULL"],
	["agent_type", "TEXT", "NOT NULL"],
	["service_tier", "TEXT", ""],
	["purpose", "TEXT", ""],
];

let nextId = 1;

function createFixtureDb(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-web-local-usage-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const dbPath = path.join(dir, "stats.db");
	const db = new Database(dbPath);
	db.run(
		`create table messages (${COLUMNS.map(([name, type, extra]) => `${name} ${type}${extra ? " " + extra : ""}`).join(", ")})`,
	);
	const insert = db.prepare(
		`insert into messages (${COLUMNS.map(([name]) => name).join(", ")}) values (${COLUMNS.map(() => "?").join(", ")})`,
	);
	const insertMessage = (row) => {
		const values = {
			id: nextId++,
			session_file: "session.jsonl",
			entry_id: `entry-${nextId}`,
			folder: "proj",
			model: "m",
			provider: "p",
			api: "openai-completions",
			timestamp: Date.now(),
			duration: 1000,
			ttft: 100,
			stop_reason: "stop",
			error_message: null,
			input_tokens: 0,
			output_tokens: 0,
			cache_read_tokens: 0,
			cache_write_tokens: 0,
			total_tokens: 0,
			premium_requests: 0,
			aiu_nano: null,
			cost_input: 0,
			cost_output: 0,
			cost_cache_read: 0,
			cost_cache_write: 0,
			cost_total: 0,
			cost_no_cache_input: null,
			cost_unpriced: 0,
			agent_type: "main",
			service_tier: null,
			purpose: null,
			...row,
		};
		insert.run(...COLUMNS.map(([name]) => values[name]));
	};
	return { db, dbPath, insertMessage, close: () => db.close() };
}

/** Local noon of `daysAgo` days back — noon dodges DST edges; SQL only
 *  compares calendar days, so the exact hour is irrelevant. */
function localNoon(daysAgo = 0) {
	const d = new Date();
	d.setDate(d.getDate() - daysAgo);
	d.setHours(12, 0, 0, 0);
	return d.getTime();
}

/**
 * Provider `alpha` fixture, shared by most tests:
 * - today (local noon): gamma total 1000, alpha-model total 400 (newest = noon+60s)
 * - 2 days ago (local noon): zeta 700, delta 600, beta 500, iota 500, epsilon 400,
 *   eta 300, theta 200  → 7 models, cap 5 keeps gamma/zeta/delta/beta/iota
 *   (beta before iota proves the name tie-break).
 * 7d: 9 requests / 4600 tokens. 1d: 2 requests / 1400 tokens.
 */
function seedAlpha(fx) {
	fx.insertMessage({ provider: "alpha", model: "gamma", timestamp: localNoon(0), input_tokens: 600, output_tokens: 300, cache_read_tokens: 50, cache_write_tokens: 50, total_tokens: 1000 });
	fx.insertMessage({ provider: "alpha", model: "alpha", timestamp: localNoon(0) + 60_000, input_tokens: 200, output_tokens: 150, cache_read_tokens: 30, cache_write_tokens: 20, total_tokens: 400 });
	const twoDaysAgo = localNoon(2);
	fx.insertMessage({ provider: "alpha", model: "zeta", timestamp: twoDaysAgo, total_tokens: 700, input_tokens: 700 });
	fx.insertMessage({ provider: "alpha", model: "delta", timestamp: twoDaysAgo, total_tokens: 600, input_tokens: 600 });
	fx.insertMessage({ provider: "alpha", model: "beta", timestamp: twoDaysAgo, total_tokens: 500, input_tokens: 500 });
	fx.insertMessage({ provider: "alpha", model: "iota", timestamp: twoDaysAgo, total_tokens: 500, input_tokens: 500 });
	fx.insertMessage({ provider: "alpha", model: "epsilon", timestamp: twoDaysAgo, total_tokens: 400, input_tokens: 400 });
	fx.insertMessage({ provider: "alpha", model: "eta", timestamp: twoDaysAgo, total_tokens: 300, input_tokens: 300 });
	fx.insertMessage({ provider: "alpha", model: "theta", timestamp: twoDaysAgo, total_tokens: 200, input_tokens: 200 });
}

test("sums today and 7d windows and keeps providers isolated", (t) => {
	clearLocalUsageCache();
	const fx = createFixtureDb(t);
	const now = Date.now();
	seedAlpha(fx);
	fx.insertMessage({ provider: "beta", model: "solo", timestamp: localNoon(0), total_tokens: 7, input_tokens: 7 });
	fx.close();

	const alpha = readLocalUsage("alpha", { now, dbPath: fx.dbPath, sync: true });
	assert.ok(alpha);
	assert.equal(alpha.window, "7d");
	assert.equal(alpha.sampledAt, now);
	assert.equal(alpha.today.requests, 2);
	assert.equal(alpha.today.totalTokens, 1400);
	assert.equal(alpha.today.inputTokens, 800);
	assert.equal(alpha.today.outputTokens, 450);
	assert.equal(alpha.today.cacheReadTokens, 80);
	assert.equal(alpha.today.cacheWriteTokens, 70);
	assert.equal(alpha.total.requests, 9);
	assert.equal(alpha.total.totalTokens, 4600);
	assert.equal(alpha.lastAt, localNoon(0) + 60_000);

	const beta = readLocalUsage("beta", { now, dbPath: fx.dbPath });
	assert.ok(beta);
	assert.equal(beta.total.requests, 1);
	assert.equal(beta.total.totalTokens, 7);
	assert.equal(beta.today.requests, 1);
	assert.deepEqual(
		beta.models.map((m) => m.model),
		["solo"],
	);
	// Isolation: alpha's numbers never absorbed beta's row.
	assert.equal(alpha.total.requests, 9);
});

test("1d window excludes rows older than a day", (t) => {
	clearLocalUsageCache();
	const fx = createFixtureDb(t);
	const now = Date.now();
	seedAlpha(fx);
	fx.close();

	const oneDay = readLocalUsage("alpha", { now, window: "1d", dbPath: fx.dbPath });
	assert.ok(oneDay);
	assert.equal(oneDay.window, "1d");
	assert.equal(oneDay.total.requests, 2);
	assert.equal(oneDay.total.totalTokens, 1400);
	assert.equal(oneDay.today.totalTokens, 1400);
	assert.deepEqual(
		oneDay.models.map((m) => m.model),
		["gamma", "alpha"],
	);
});

test("caps model rows at 5, biggest totalTokens first, ties by model name", (t) => {
	clearLocalUsageCache();
	const fx = createFixtureDb(t);
	const now = Date.now();
	seedAlpha(fx);
	fx.close();

	const summary = readLocalUsage("alpha", { now, dbPath: fx.dbPath });
	assert.ok(summary);
	assert.equal(summary.models.length, 5);
	assert.deepEqual(
		summary.models.map((m) => m.model),
		["gamma", "zeta", "delta", "beta", "iota"],
	);
	assert.deepEqual(
		summary.models.map((m) => m.totalTokens),
		[1000, 700, 600, 500, 500],
	);
	for (const row of summary.models) {
		assert.equal(row.provider, "alpha");
		assert.ok(Number.isFinite(row.lastAt) && row.lastAt > 0);
	}
	assert.equal(summary.models[0].lastAt, localNoon(0));
	assert.equal(summary.models[1].lastAt, localNoon(2));
});

test("returns null for an unknown provider without throwing", (t) => {
	clearLocalUsageCache();
	const fx = createFixtureDb(t);
	seedAlpha(fx);
	fx.close();

	assert.equal(readLocalUsage("ghost", { dbPath: fx.dbPath }), null);
});

test("returns null for a missing db file without throwing", () => {
	clearLocalUsageCache();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-web-local-usage-"));
	try {
		const missing = path.join(dir, "no-such-stats.db");
		assert.equal(readLocalUsage("alpha", { dbPath: missing }), null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("returns null when the messages table or schema is missing", (t) => {
	clearLocalUsageCache();
	const fx = createFixtureDb(t);
	fx.db.run("drop table messages");
	fx.close();
	assert.equal(readLocalUsage("alpha", { dbPath: fx.dbPath }), null);

	const fx2 = createFixtureDb(t);
	fx2.db.run("create table other (id integer primary key)");
	fx2.close();
	assert.equal(readLocalUsage("alpha", { dbPath: fx2.dbPath }), null);
});

test("memoizes per (provider, window) for 60s and clearLocalUsageCache resets it", (t) => {
	clearLocalUsageCache();
	const fx = createFixtureDb(t);
	const now = Date.now();
	seedAlpha(fx);
	fx.close();

	const first = readLocalUsage("alpha", { now, dbPath: fx.dbPath });
	assert.ok(first);
	// Within TTL: same object identity, no second read.
	const cached = readLocalUsage("alpha", { now: now + 30_000, dbPath: fx.dbPath });
	assert.equal(cached, first);
	// Different window is a different cache key.
	const oneDay = readLocalUsage("alpha", { now: now + 30_000, window: "1d", dbPath: fx.dbPath });
	assert.ok(oneDay);
	assert.notEqual(oneDay, first);
	// Past TTL: fresh read with a fresh sampledAt.
	const fresh = readLocalUsage("alpha", { now: now + 61_000, dbPath: fx.dbPath });
	assert.ok(fresh);
	assert.notEqual(fresh, first);
	assert.equal(fresh.sampledAt, now + 61_000);
	// Explicit clear forces an immediate re-read.
	clearLocalUsageCache();
	const afterClear = readLocalUsage("alpha", { now: now + 62_000, dbPath: fx.dbPath });
	assert.notEqual(afterClear, fresh);
	assert.equal(afterClear.sampledAt, now + 62_000);
});