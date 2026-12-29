// Digest-wire test: review() with the REAL default completeSimple against a
// loopback openai-completions fixture. No injected complete, no module or
// global mocks — the only stand-in is the in-process HTTP provider below.
// The 5 MB history and the old sentinel secret exist only in the local
// history fixture; they must reach the wire solely as a scrubbed, bounded
// digest built by summarize() + buildPrompt().
import assert from "node:assert/strict";
import { test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog";

import { review, summarize } from "../src/reviewer.ts";

const OLD_SENTINEL = "OLD-SENTINEL-SECRET-9f27c41a";
const TAIL_MARKER = "TAIL-ONLY-HISTORY-MARKER-51d8e203";
const FIXTURE_KEY = "digest-wire-fixture-key";

const VALID_OUTPUT = {
	progress: "on_track",
	focus: "t1",
	apply: [{ op: "note", id: "t1", text: "Benchmark next" }],
	propose: [],
	flag: { kind: "none", note: "" },
};

// Loopback stand-in for the OpenAI-completions provider: records every
// request verbatim and answers with a fixed streamed VALID_OUTPUT.
function startDigestServer() {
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
			requests.push({ method: req.method, pathname: url.pathname, auth: req.headers.get("authorization"), body });
			const id = `digest-wire-${crypto.randomUUID()}`;
			const created = Math.floor(Date.now() / 1000);
			const chunk = (choices, extra = {}) =>
				`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices, ...extra })}\n\n`;
			// reasoning_tokens (15) is a subset of completion_tokens (40);
			// review() must count output verbatim, never subtract it.
			const sse =
				chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]) +
				chunk([{ index: 0, delta: { content: JSON.stringify(VALID_OUTPUT) }, finish_reason: null }]) +
				chunk([{ index: 0, delta: {}, finish_reason: "stop" }], {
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

test("real completeSimple sends only a scrubbed bounded digest to a loopback provider", async () => {
	const { server, requests } = startDigestServer();

	try {
		const baseUrl = `http://127.0.0.1:${server.port}/v1`;
		const reviewModel = {
			// pi-ai requires a resolved catalog identity and transport policy.
			...getBundledModel("openai", "gpt-4o-mini"),
			id: "digest-small-1",
			name: "Digest fixture small",
			api: "openai-completions",
			provider: "digest-fixture",
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			headers: {},
			contextWindow: 128_000,
			maxTokens: 2_048,
		};
		const sessionModel = { ...reviewModel, id: "digest-big-1", name: "Digest fixture big" };
		const ctx = {
			model: sessionModel,
			models: {
				resolve: (spec) => (spec === "@smol" || spec === "digest-small-1" ? reviewModel : undefined),
				current: () => sessionModel,
			},
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: FIXTURE_KEY, headers: {} }) },
		};
		const state = {
			version: 1,
			goal: { source: "plugin", text: "Migrate joysort2026 from x86 to arm64/Jetson" },
			goalHistory: [],
			nodes: [
				{ id: "t0", parentId: null, title: "Migrate joysort2026", kind: "goal", status: "in_progress", origin: "user", createdSeq: 1, updatedSeq: 1 },
				{ id: "t1", parentId: "t0", title: "Compatibility migration", kind: "subgoal", status: "in_progress", origin: "agent", rationale: "Packages must build first", createdSeq: 2, updatedSeq: 2 },
			],
			focus: "t1",
			proposals: [],
			rollingSummary: "",
			seq: 3,
			lastReviewSeq: 0,
			revision: 1,
			pendingContext: false,
			spend: { reviews: 0, inputTokens: 0, outputTokens: 0 },
		};
		const settings = { reviewModel: "@smol", reviewTokenBudget: 24_000, allowSameModel: false };

		// Raw history fixture: 5 MB user message carrying the old sentinel at
		// the head and a tail-only marker, plus a tool result carrying the
		// same sentinel and an allowlisted metric. Only summarize() output
		// may cross into review().
		const history = [
			{ role: "user", content: `api_key=${OLD_SENTINEL} ${"x".repeat(5_000_000)} ${TAIL_MARKER}` },
			{
				role: "toolResult",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: `Benchmark: 3.1 tok/s, api_key=${OLD_SENTINEL}, 999 other numbers` }],
			},
		];
		const lines = history.map(summarize).filter(Boolean);
		assert.equal(lines.length, 2);
		assert.match(lines[0], /^user: api_key=\[REDACTED\]/);
		assert.doesNotMatch(lines[0], new RegExp(OLD_SENTINEL));
		assert.equal(lines[1], "tool bash: ok metric=3.1 tok/s");

		// Default completeSimple: no sixth argument, no injected provider.
		const result = await review(ctx, state, lines, settings, new AbortController().signal);

		assert.equal(result.error, undefined);
		assert.deepEqual(result.output, VALID_OUTPUT);
		assert.deepEqual(result.spend, { reviews: 1, inputTokens: 120, outputTokens: 40 });
		assert.equal(result.model, "digest-fixture/digest-small-1");
		assert.equal(result.summary, "review progress=on_track focus=t1 apply=1 propose=0");
		assert.ok(Buffer.byteLength(result.summary, "utf8") <= 320);

		// What actually went on the wire.
		assert.equal(requests.length, 1);
		const { method, pathname, auth, body } = requests[0];
		assert.equal(method, "POST");
		assert.equal(pathname, "/v1/chat/completions");
		assert.equal(auth, `Bearer ${FIXTURE_KEY}`);
		assert.equal(body.model, "digest-small-1");
		assert.equal(body.stream, true);
		assert.equal("tools" in body, false);
		assert.equal("tool_choice" in body, false);
		assert.equal("functions" in body, false);
		assert.equal(Array.isArray(body.messages), true);
		assert.equal(body.messages.length, 1);
		assert.equal(body.messages[0].role, "user");
		const prompt = body.messages[0].content;
		assert.equal(typeof prompt, "string");
		assert.ok(Buffer.byteLength(prompt, "utf8") <= 16_384, "digest must stay within MAX_PROMPT_BYTES");
		assert.match(prompt, /Migrate joysort2026 from x86 to arm64\/Jetson/);
		assert.match(prompt, /Recent activity:/);
		assert.match(prompt, /tool bash: ok metric=3\.1 tok\/s/);
		assert.doesNotMatch(prompt, /OLD-SENTINEL|9f27c41a/);
		assert.doesNotMatch(prompt, new RegExp(TAIL_MARKER));
		assert.doesNotMatch(prompt, /x{512}/);
		const rawBody = JSON.stringify(body);
		assert.doesNotMatch(rawBody, /OLD-SENTINEL|9f27c41a|TAIL-ONLY-HISTORY-MARKER/);
	} finally {
		server.stop(true);
	}
}, 30_000);

const COOKIE_ONE = "COOKIE-ONE-7c1d";
const COOKIE_TWO = "COOKIE-TWO-3e9a";

test("loopback wire never carries multi-cookie values or a password-shaped percentage", async () => {
	const { server, requests } = startDigestServer();

	try {
		const baseUrl = `http://127.0.0.1:${server.port}/v1`;
		const reviewModel = {
			...getBundledModel("openai", "gpt-4o-mini"),
			id: "digest-small-1",
			name: "Digest fixture small",
			api: "openai-completions",
			provider: "digest-fixture",
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			headers: {},
			contextWindow: 128_000,
			maxTokens: 2_048,
		};
		const sessionModel = { ...reviewModel, id: "digest-big-1", name: "Digest fixture big" };
		const ctx = {
			model: sessionModel,
			models: {
				resolve: (spec) => (spec === "@smol" || spec === "digest-small-1" ? reviewModel : undefined),
				current: () => sessionModel,
			},
			modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: FIXTURE_KEY, headers: {} }) },
		};
		const state = {
			version: 1,
			goal: { source: "plugin", text: "Migrate joysort2026 from x86 to arm64/Jetson" },
			goalHistory: [],
			nodes: [
				{ id: "t0", parentId: null, title: "Migrate joysort2026", kind: "goal", status: "in_progress", origin: "user", createdSeq: 1, updatedSeq: 1 },
				{ id: "t1", parentId: "t0", title: "Compatibility migration", kind: "subgoal", status: "in_progress", origin: "agent", rationale: "Packages must build first", createdSeq: 2, updatedSeq: 2 },
			],
			focus: "t1",
			proposals: [],
			rollingSummary: "",
			seq: 3,
			lastReviewSeq: 0,
			revision: 1,
			pendingContext: false,
			spend: { reviews: 0, inputTokens: 0, outputTokens: 0 },
		};
		const settings = { reviewModel: "@smol", reviewTokenBudget: 24_000, allowSameModel: false };

		// Raw history: a multi-cookie header (second pair after the
		// semicolon), and bash/eval results whose first line is a
		// password-shaped percentage above a genuine measurement.
		const history = [
			{ role: "user", content: `Cookie: session=${COOKIE_ONE}; prefs=${COOKIE_TWO}; theme=dark` },
			{
				role: "toolResult",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "password=12345678%\nBenchmark: 3.1 tok/s" }],
			},
			{
				role: "toolResult",
				toolName: "eval",
				isError: false,
				content: [{ type: "text", text: "password=12345678%\nBenchmark: 4.2 tok/s" }],
			},
		];
		const lines = history.map(summarize).filter(Boolean);
		assert.deepEqual(lines, [
			"user: Cookie=[REDACTED]",
			"tool bash: ok metric=3.1 tok/s",
			"tool eval: ok metric=4.2 tok/s",
		]);

		const result = await review(ctx, state, lines, settings, new AbortController().signal);

		assert.equal(result.error, undefined);
		assert.deepEqual(result.spend, { reviews: 1, inputTokens: 120, outputTokens: 40 });

		// Assertions on the actual bytes that crossed to the loopback
		// provider, not just on summarize() output.
		assert.equal(requests.length, 1);
		const { body } = requests[0];
		const prompt = body.messages[0].content;
		assert.match(prompt, /tool bash: ok metric=3\.1 tok\/s/);
		assert.match(prompt, /tool eval: ok metric=4\.2 tok\/s/);
		assert.doesNotMatch(prompt, new RegExp(COOKIE_ONE));
		assert.doesNotMatch(prompt, new RegExp(COOKIE_TWO));
		assert.doesNotMatch(prompt, /12345678/);
		const rawBody = JSON.stringify(body);
		assert.doesNotMatch(rawBody, new RegExp(COOKIE_ONE));
		assert.doesNotMatch(rawBody, new RegExp(COOKIE_TWO));
		assert.doesNotMatch(rawBody, /12345678/);
	} finally {
		server.stop(true);
	}
}, 30_000);
