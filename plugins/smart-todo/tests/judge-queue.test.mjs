import assert from "node:assert/strict";
import test from "node:test";

const Q = await import("../src/judge-queue.ts");

const result = (output = { verdict: "done" }) => ({
	output, dropped: [], spend: { calls: 1, inputTokens: 1, outputTokens: 1 }, ms: 1,
});

const host = (ask) => ({
	ask,
	charge() {},
	setTimeout: (cb, ms) => setTimeout(cb, ms),
	clearTimer: (t) => clearTimeout(t),
});

test("enqueue: timeout settles without applying, stale settles without applying", async () => {
	const seen = [];
	const queue = Q.judgeQueue(host(async () => {
		await new Promise((r) => setTimeout(r, 50));
		return result();
	}));
	const outcome = await queue.enqueue({
		kind: "stop", timeoutMs: 5,
		materials: () => ({ goal: "g" }),
		fresh: () => true,
		apply: () => { throw new Error("apply must not run on timeout"); },
		settle: (o) => seen.push(o.status),
	});
	assert.equal(outcome.status, "timeout");
	assert.deepEqual(seen, ["timeout"]);
	await queue.drained();
});

test("enqueue: ok applies then settles with the outcome", async () => {
	const order = [];
	const queue = Q.judgeQueue(host(async () => result()));
	const outcome = await queue.enqueue({
		kind: "ledger", timeoutMs: 1000,
		materials: () => ({ goal: "g" }),
		fresh: () => true,
		apply: () => order.push("apply"),
		settle: (o) => order.push(`settle:${o.status}`),
	});
	assert.equal(outcome.status, "ok");
	assert.deepEqual(order, ["apply", "settle:ok"]);
});

test("call: fresh() false settles as stale without applying", async () => {
	const seen = [];
	const queue = Q.judgeQueue(host(async () => result()));
	const outcome = await queue.call({
		kind: "acceptance", timeoutMs: 1000,
		materials: () => ({ goal: "g" }),
		fresh: () => false,
		apply: () => { throw new Error("apply must not run when stale"); },
		settle: (o) => seen.push(o.status),
	});
	assert.equal(outcome.status, "stale");
	assert.deepEqual(seen, ["stale"]);
});
