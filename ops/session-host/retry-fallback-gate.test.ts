/**
 * Issue #163: a retriable provider error must be retried on the SAME model
 * before any fallback is considered.
 *
 * Session 01a23115-014e observed `openai-codex/gpt-6.2-sol` answering a single
 * `server_is_overloaded` failure (`errorId` 135168 = `Flag.Class | Flag.Transient`)
 * by hopping to `anthropic/claude-sonnet-5-5`. `fallbackRevertPolicy:
 * cooldown-expiry` then restored Sol, which failed again on the preserved image
 * turn → another hop, 14 Sonnet turns and 474,883 cache-write tokens.
 *
 * These tests drive the real SDK (`TurnRecovery`) over a stub host so the
 * assertions are about the retry policy itself, not about a copy of it.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AuthCredential, Model } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { type TurnRecoveryHost, TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";

/** The exact failure the session recorded (message text and error id verbatim). */
const CODEX_OVERLOAD =
	"Codex error event: Our servers are currently overloaded. Please try again later. (code=server_is_overloaded)";
const OVERLOAD_ID = 135168;
const USAGE_LIMIT = "You have exceeded your usage limit for this week.";
const USAGE_LIMIT_ID = 528384;
const HARD_BAD_REQUEST = "invalid request: unsupported parameter value";
const HARD_BAD_REQUEST_ID = 400;

const PRIMARY = "openai-codex/gpt-6.2-sol";
const FALLBACK = "anthropic/claude-sonnet-5-5";

function fakeMessage(errorId: number, errorMessage: string, errorStatus?: number): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-6.2-sol",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorId,
		errorMessage,
		...(errorStatus === undefined ? {} : { errorStatus }),
		timestamp: Date.now(),
	};
}

/** SQLite-backed auth over a throwaway database; the store's full contract is needed for writes. */
function createAuthStorage(): { authStorage: AuthStorage; store: SqliteAuthCredentialStore } {
	const store = new SqliteAuthCredentialStore(new Database(join(mkdtempSync(join(tmpdir(), "retry-gate-")), "agent.db")));
	const authStorage = new AuthStorage(store);
	authStorage.keys.setRuntime("openai-codex", "test-key");
	authStorage.keys.setRuntime("anthropic", "test-key");
	return { authStorage, store };
}

/**
 * A scratch `models.yml` defining the two models this harness needs as
 * custom models, so `ModelRegistry` resolves them from the file itself instead
 * of the process-global agent dir's catalog cache (which a sibling suite may
 * repoint mid-run). Relocating the config also moves its companion `models.db`
 * under `dir`, so no host cache leaks in either.
 */
function writeScratchModels(dir: string): string {
	const modelsPath = join(dir, "models.yml");
	writeFileSync(
		modelsPath,
		[
			"providers:",
			"  openai-codex:",
			"    baseUrl: https://chatgpt.com/backend-api",
			"    apiKey: test-key",
			"    models:",
			"      - id: gpt-6.2-sol",
			"        name: GPT 6.2 Sol",
			"        api: openai-codex-responses",
			"        input: [text, image]",
			"        contextWindow: 400000",
			"        maxTokens: 128000",
			"  anthropic:",
			"    baseUrl: https://api.anthropic.com/v1",
			"    apiKey: test-key",
			"    models:",
			"      - id: claude-sonnet-5-5",
			"        name: Claude Sonnet 5.5",
			"        api: anthropic-messages",
			"        input: [text, image]",
			"        contextWindow: 200000",
			"        maxTokens: 64000",
		].join("\n"),
	);
	return modelsPath;
}

type FallbackApplied = Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>;
type AutoRetryStart = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;

type Harness = {
	recovery: TurnRecovery;
	events: AgentSessionEvent[];
	store: SqliteAuthCredentialStore;
	model: () => Model | undefined;
};

/**
 * The members `#applyRetryPolicy` reads on the paths under test; everything
 * else is inert so no persistence, scheduling, or I/O runs.
 */
async function createHarness(
	retry: Record<string, unknown>,
	options: { credentialFor?: (provider: string) => AuthCredential } = {},
): Promise<Harness> {
	const settings = Settings.isolated({
		"retry.enabled": true,
		"retry.modelFallback": true,
		"retry.fallbackOn": "any",
		"retry.fallbackChains": { default: [FALLBACK] },
		"retry.fallbackRevertPolicy": "never",
		...retry,
	});
	const { authStorage, store } = createAuthStorage();
	// A real journal on a throwaway directory: SessionManager has private members,
	// so a structural stub cannot satisfy the host contract.
	const scratchDir = mkdtempSync(join(tmpdir(), "retry-gate-session-"));
	const sessionManager = SessionManager.create(scratchDir, join(scratchDir, "sessions"));
	const modelsPath = writeScratchModels(scratchDir);
	const modelRegistry = new ModelRegistry(authStorage, modelsPath, { settings });
	const primary = modelRegistry.find("openai-codex", "gpt-6.2-sol");
	const fallback = modelRegistry.find("anthropic", "claude-sonnet-5-5");
	if (!primary || !fallback) throw new Error("catalog models missing");
	let current: Model = primary;
	const events: AgentSessionEvent[] = [];

	const host = {
		agent: new Agent({ initialState: { model: primary } }),
		sessionManager,

		settings,
		modelRegistry,
		configWarnings: [],
		model: () => current,
		contextFitsModel: () => true,
		textOutputCommitted: () => false,
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => "auto",
		setThinkingLevel: () => {},
		thinkingLevelCeiling: () => undefined,
		isDisposed: () => false,
		isStreaming: () => false,
		isCompacting: () => false,
		abortInProgress: () => false,
		streamingEditAbortTriggered: () => false,
		promptGeneration: () => 1,
		promptSequence: () => 1,
		sessionId: () => "retry-gate-test",
		emitSessionEvent: async (event: AgentSessionEvent) => {
			events.push(event);
		},
		scheduleAgentContinue: () => {},
		waitForSessionMessagePersistence: async () => {},
		appendSessionMessage: () => {},
		persistedAssistantEntryId: () => undefined,
		sessionMessageAlreadyPersisted: () => true,
		setModelWithProviderSessionReset: async (model: Model) => {
			current = model;
		},
		resolveActiveEditMode: () => "replace",
		syncAfterModelChange: async () => {},
		resetCurrentResponsesProviderSession: () => {},
		maybeAutoRedeemReset: async () => ({ restored: false }),
		runAutoCompaction: async () => ({ continuationScheduled: false }),
		shakeForRequestBodyReadTimeout: async () => false,
		withBashBranchTransition: <T>(operation: () => T) => operation(),
		localProtocolOptions: () => ({
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getSessionId: () => sessionManager.getSessionId(),
		}),
	} satisfies TurnRecoveryHost;

	if (options.credentialFor) {
		for (const provider of ["openai-codex", "anthropic"]) {
			await store.upsertAuthCredential(provider, options.credentialFor(provider));
		}
	}

	const recovery = new TurnRecovery(host, { deferFallbackChainValidation: true });
	return { recovery, events, store, model: () => current };
}

function fallbackApplied(events: readonly AgentSessionEvent[]): FallbackApplied[] {
	return events.filter((event): event is FallbackApplied => event.type === "retry_fallback_applied");
}

function autoRetryStarts(events: readonly AgentSessionEvent[]): AutoRetryStart[] {
	return events.filter((event): event is AutoRetryStart => event.type === "auto_retry_start");
}

describe("retry fallback gate (issue #163)", () => {
	let harness: Harness | undefined;
	beforeEach(() => {
		harness = undefined;
	});

	test("the recorded Codex overload classifies as transient, not as a usage limit", () => {
		const id = AIError.classifyMessage({
			errorMessage: CODEX_OVERLOAD,
			errorId: OVERLOAD_ID,
			api: "openai-codex-responses",
		});
		expect(id).toBe(OVERLOAD_ID);
		expect(AIError.retriable(id)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		// `Flag.UsageLimit` (0x80000) is disjoint from `Flag.Transient` (0x20000):
		// the gate can reject the overload without touching quota fallback.
		expect(AIError.is(id, AIError.Flag.UsageLimit)).toBe(false);
		expect((OVERLOAD_ID & AIError.Flag.UsageLimit) !== 0).toBe(false);
	});

	test("a transient overload retries the same model and never applies a fallback", async () => {
		harness = await createHarness({ "retry.maxRetries": 3 });
		const message = fakeMessage(OVERLOAD_ID, CODEX_OVERLOAD);

		const retried = await harness.recovery.handleRetryableError(message);

		expect(retried).toBe(true);
		expect(fallbackApplied(harness.events)).toHaveLength(0);
		expect(harness.model()?.provider).toBe("openai-codex");
		expect(harness.model()?.id).toBe("gpt-6.2-sol");
		// Same-model backoff is a real retry: it announces the attempt and
		// schedules the continuation.
		const starts = autoRetryStarts(harness.events);
		expect(starts).toHaveLength(1);
		expect(starts[0]?.attempt).toBe(1);
		expect(harness.recovery.attempt).toBe(1);
	});

	test("once retry.maxRetries is exhausted the chain is still consulted", async () => {
		harness = await createHarness({ "retry.maxRetries": 0 });
		const message = fakeMessage(OVERLOAD_ID, CODEX_OVERLOAD);

		const retried = await harness.recovery.handleRetryableError(message);

		expect(retried).toBe(true);
		const applied = fallbackApplied(harness.events);
		expect(applied).toHaveLength(1);
		expect(applied[0]?.from).toBe(PRIMARY);
		expect(applied[0]?.to).toBe(FALLBACK);
		expect(harness.model()?.provider).toBe("anthropic");
	});

	test("a non-retriable hard error still falls back on the first attempt", async () => {
		harness = await createHarness({ "retry.maxRetries": 10 });
		const message = fakeMessage(HARD_BAD_REQUEST_ID, HARD_BAD_REQUEST, 400);

		const retried = await harness.recovery.handleRetryableError(message, { hardErrorFallback: true });

		expect(retried).toBe(true);
		const applied = fallbackApplied(harness.events);
		expect(applied).toHaveLength(1);
		expect(applied[0]?.to).toBe(FALLBACK);
		expect(harness.model()?.provider).toBe("anthropic");
	});

	test("a usage-limit error still falls back without a same-model retry", async () => {
		// Quota exhaustion is persistent: retrying the same account only burns
		// budget, so the existing policy walks the chain immediately and the
		// transient gate must leave that path alone. `Flag.UsageLimit` never sets
		// `Flag.Transient`, so the predicate stays false. The single credential's
		// provider-scoped cap leaves no sibling to rotate to, which is what sends
		// the turn down the chain.
		harness = await createHarness(
			{ "retry.maxRetries": 3 },
			{ credentialFor: () => ({ type: "api_key", key: "test-key" }) },
		);
		const message = fakeMessage(USAGE_LIMIT_ID, USAGE_LIMIT, 429);
		await harness.recovery.recordUsageLimitOutcome(message);

		const retried = await harness.recovery.handleRetryableError(message);

		expect(retried).toBe(true);
		const applied = fallbackApplied(harness.events);
		expect(applied).toHaveLength(1);
		expect(applied[0]?.from).toBe(PRIMARY);
		expect(applied[0]?.to).toBe(FALLBACK);
		expect(harness.model()?.provider).toBe("anthropic");
		// The chain hop happens first; the single announced attempt belongs to
		// the fallback model and retries immediately (`delayMs: 0`) — there is no
		// same-model backoff against the exhausted account.
		const starts = autoRetryStarts(harness.events);
		expect(starts).toHaveLength(1);
		expect(starts[0]?.attempt).toBe(1);
		expect(starts[0]?.delayMs).toBe(0);
		expect(harness.events.indexOf(applied[0]!)).toBeLessThan(harness.events.indexOf(starts[0]!));
	});
});
