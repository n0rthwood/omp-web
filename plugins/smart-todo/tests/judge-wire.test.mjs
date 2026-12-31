// Judge wire test: callJudge() with the REAL default completeSimple against
// a loopback openai-completions fixture. No injected complete, no module or
// global mocks — the only stand-in is the in-process HTTP provider below.
// A 5 MB document and planted credentials exist only in the local materials;
// they must reach the wire solely as a redacted request cut to the cap.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog";

import { MAX_REQUEST_BYTES, buildJudgeRequest, callJudge } from "../src/judge.ts";

const SENTINEL = "WIRE-SENTINEL-SECRET-9f27c41a";
const BEARER_SENTINEL = "WIREBEARERSENTINEL51d8e203";
const MIDDLE_MARKER = "MIDDLE-ONLY-MARKER-77aa";
const FIXTURE_KEY = "judge-wire-fixture-key";

const VERDICT = {
	achieved: false,
	method_ok: true,
	methodOk: true,
	reasoning: "吞吐只有 3.1 tok/s，目标未达成",
	quotes: ["吞吐只有 3.1 tok/s"],
	gaps: [{ title: "定位瓶颈", kind: "task", purpose: "吞吐只有 3.1 tok/s", acceptance: "给出瓶颈报告" }],
};

// Loopback stand-in for an OpenAI-compatible provider: records every request
// verbatim and answers with the scripted finish reasons, one per request.
function startServer(finishReasons) {
	const requests = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const url = new URL(req.url);
			if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
				return new Response("not found", { status: 404 });
			}
			const body = await req.json();
			const finish = finishReasons[Math.min(requests.length, finishReasons.length - 1)];
			requests.push({ auth: req.headers.get("authorization"), body });
			const id = `judge-wire-${crypto.randomUUID()}`;
			const created = Math.floor(Date.now() / 1000);
			const chunk = (choices, extra = {}) =>
				`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices, ...extra })}\n\n`;
			const text = JSON.stringify(VERDICT);
			const content = finish === "length" ? text.slice(0, 40) : text;
			// reasoning_tokens (15) is a subset of completion_tokens (40):
			// output is counted verbatim, never reduced by it.
			const sse =
				chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]) +
				chunk([{ index: 0, delta: { content }, finish_reason: null }]) +
				chunk([{ index: 0, delta: {}, finish_reason: finish }], {
					usage: {
						prompt_tokens: 120,
						completion_tokens: 40,
						total_tokens: 160,
						prompt_tokens_details: { cached_tokens: 0 },
						completion_tokens_details: { reasoning_tokens: 15 },
					},
				}) +
				"data: [DONE]\n\n";
			return new Response(sse, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
		},
	});
	return { server, requests };
}

function fixtureModel(port) {
	return {
		// pi-ai requires a resolved catalog identity and transport policy.
		...getBundledModel("openai", "gpt-4o-mini"),
		id: "judge-fixture-1",
		name: "Judge fixture",
		api: "openai-completions",
		provider: "judge-fixture",
		baseUrl: `http://127.0.0.1:${port}/v1`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		headers: {},
		contextWindow: 128_000,
		maxTokens: 16_384,
		// The bundled entry carries a compat resolved for its own API, which
		// has no chat-completions max-token field; let pi-ai resolve it for
		// this endpoint as it does for a registry model.
		compat: undefined,
	};
}

function fixtureDeps(port, traces) {
	const model = fixtureModel(port);
	return {
		resolveModel: (spec) => (spec === "@judge" ? model : undefined),
		getAuth: async () => ({ ok: true, apiKey: FIXTURE_KEY, headers: {} }),
		trace: (record) => traces.push(record),
	};
}

function materials() {
	// ~5 MB of ordinary prose (not one opaque token), credentials planted at
	// the head and the tail, which the middle cut keeps.
	const filler = "基准日志 line of ordinary benchmark output\n".repeat(60_000) + MIDDLE_MARKER + "\n" + "基准日志 line of ordinary benchmark output\n".repeat(60_000);
	const report =
		`HEAD-OF-REPORT api_key=${SENTINEL}\n吞吐只有 3.1 tok/s\n` +
		filler +
		`\nAuthorization: Bearer ${BEARER_SENTINEL}\nTAIL-OF-REPORT 目标 ≥10 tok/s`;
	assert.ok(Buffer.byteLength(report, "utf8") > 5_000_000);
	return {
		goal: "把 joysort2026 从 x86 迁移到 Jetson",
		docs: [
			{ label: "node", text: "t2.1 [task] in_progress 基准测试 purpose: 确认 Jetson 吞吐" },
			{ label: "report", text: report },
		],
	};
}

const tokenLimit = (body) => body.max_completion_tokens ?? body.max_tokens;

test("real completeSimple sends a redacted, capped judge request with a system prompt and no tools", async () => {
	const { server, requests } = startServer(["stop"]);
	try {
		const traces = [];
		const input = materials();
		const result = await callJudge(fixtureDeps(server.port, traces), "acceptance", input, {
			models: ["@missing", "@judge"],
			maxOutputTokens: 4096,
			thinking: "off",
			signal: new AbortController().signal,
			remainingBudget: 2_000_000,
		});

		assert.equal(result.error, undefined);
		assert.deepEqual(result.output, VERDICT);
		assert.deepEqual(result.dropped, []);
		assert.deepEqual(result.spend, { calls: 1, inputTokens: 120, outputTokens: 40 });
		assert.equal(result.model, "judge-fixture/judge-fixture-1");

		// What actually went on the wire.
		assert.equal(requests.length, 1);
		const { auth, body } = requests[0];
		assert.equal(auth, `Bearer ${FIXTURE_KEY}`);
		assert.equal(body.model, "judge-fixture-1");
		assert.equal("tools" in body, false);
		assert.equal("tool_choice" in body, false);
		assert.equal("functions" in body, false);
		assert.equal(tokenLimit(body), 4096);
		assert.equal(body.messages.length, 2);
		const expected = buildJudgeRequest("acceptance", input);
		assert.ok(["system", "developer"].includes(body.messages[0].role), body.messages[0].role);
		const systemText = typeof body.messages[0].content === "string" ? body.messages[0].content : body.messages[0].content.map((part) => part.text).join("");
		assert.equal(systemText, expected.system);
		assert.match(systemText, /focused technical expert/);
		assert.match(systemText, /"method_ok"/);
		assert.equal(body.messages[1].role, "user");
		const user = typeof body.messages[1].content === "string" ? body.messages[1].content : body.messages[1].content.map((part) => part.text).join("");
		assert.equal(user, expected.user);
		const wireBytes = Buffer.byteLength(systemText, "utf8") + Buffer.byteLength(user, "utf8");
		assert.ok(wireBytes <= MAX_REQUEST_BYTES, String(wireBytes));
		assert.match(user, /HEAD-OF-REPORT api_key=\[REDACTED\]/);
		assert.match(user, /\[REDACTED\]\nTAIL-OF-REPORT/);
		assert.match(user, /bytes omitted from the middle/);
		assert.match(user, /t2\.1 \[task\] in_progress/);

		const rawBody = JSON.stringify(body);
		assert.doesNotMatch(rawBody, /WIRE-SENTINEL|9f27c41a|WIREBEARERSENTINEL/);
		assert.doesNotMatch(rawBody, new RegExp(MIDDLE_MARKER));
		assert.ok(rawBody.length < 400_000, String(rawBody.length));

		// The trace is the same redacted request, without any credential.
		assert.equal(traces.length, 1);
		const trace = JSON.stringify(traces[0]);
		assert.equal(traces[0].user, user);
		assert.equal(traces[0].requestBytes, wireBytes);
		assert.equal(traces[0].attempts[0].stopReason, "stop");
		assert.doesNotMatch(trace, /WIRE-SENTINEL|9f27c41a|WIREBEARERSENTINEL/);
		assert.doesNotMatch(trace, new RegExp(FIXTURE_KEY));
	} finally {
		server.stop(true);
	}
}, 30_000);

test("a provider length stop is retried on the wire with doubled max tokens", async () => {
	const { server, requests } = startServer(["length", "stop"]);
	try {
		const traces = [];
		const result = await callJudge(
			fixtureDeps(server.port, traces),
			"acceptance",
			{ goal: "迁移到 Jetson", docs: [{ label: "report", text: "吞吐只有 3.1 tok/s" }] },
			{ models: ["@judge"], maxOutputTokens: 1024, thinking: "auto", signal: new AbortController().signal, remainingBudget: 2_000_000 },
		);
		assert.equal(result.error, undefined);
		assert.deepEqual(result.output, VERDICT);
		assert.equal(result.truncatedRetry, true);
		assert.deepEqual(result.spend, { calls: 2, inputTokens: 240, outputTokens: 80 });
		assert.equal(requests.length, 2);
		assert.equal(tokenLimit(requests[0].body), 1024);
		assert.equal(tokenLimit(requests[1].body), 2048);
		assert.deepEqual(requests[1].body.messages, requests[0].body.messages);
		assert.deepEqual(traces[0].attempts.map((attempt) => attempt.stopReason), ["length", "stop"]);
	} finally {
		server.stop(true);
	}
}, 30_000);
