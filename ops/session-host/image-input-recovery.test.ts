/**
 * Issue #163, image half: a model that cannot read images must not cascade the
 * turn through the fallback chain.
 *
 * Session 01a23115-014e observed `openrouter/baidu/ernie-5.5-flash-preview:free`
 * answering a user message that carried an image block with
 * `404 No endpoints found that support image input` (`errorStatus` 404). The
 * image stays in persisted history, so every later request 404s again — falling
 * back walks Ernie → Sol → Sonnet for a fault no model switch can fix.
 *
 * These tests drive the real SDK (`TurnRecovery`) over a stub host with a real
 * `Agent` (message mutation happens there), a real journal, and a real catalog
 * `ModelRegistry`, so the assertions are about the shipped policy.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AuthCredential, ImageContent, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import {
	IMAGE_INPUT_RECOVERY_LABELS,
	type ImageInputRecoveryUi,
	isImageUnsupportedError,
} from "@oh-my-pi/pi-coding-agent/session/image-input-recovery";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type TurnRecoveryHost, TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The exact failure the session recorded (text and status verbatim). */
const IMAGE_UNSUPPORTED = "No endpoints found that support image input";
const IMAGE_UNSUPPORTED_ID = 404;
const PRIMARY = "openai-codex/gpt-6.2-sol";
const FALLBACK = "anthropic/claude-sonnet-5-5";
const VISION = "anthropic/claude-sonnet-5-5";
const IMAGE: ImageContent = { type: "image", data: "aW1hZ2UtYnl0ZXM=", mimeType: "image/png" };

function fakeMessage(
	errorId: number,
	errorMessage: string,
	errorStatus?: number,
	provider = "openai-codex",
	model = "gpt-6.2-sol",
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-codex-responses",
		provider,
		model,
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

/** A user turn carrying text plus one image, the shape the prompt path produces. */
function userMessageWithImage(): UserMessage {
	return {
		role: "user",
		content: [
			{ type: "text", text: "what does this component do?" },
			IMAGE,
		],
		attribution: "user",
		timestamp: Date.now(),
	};
}

type FallbackApplied = Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>;
type AutoRetryStart = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;
type AutoRetryEnd = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

type Harness = {
	recovery: TurnRecovery;
	agent: Agent;
	events: AgentSessionEvent[];
	continues: { source: string; delayMs?: number }[];
	model: () => Model | undefined;
	uiCalls: { title: string; options: unknown[] }[];
};

type HarnessOptions = {
	/** Simulated user answer; `undefined` (with a UI) is a dismissed dialog. */
	answer?: string;
	/** Install a dialog surface test hook by default; `false` keeps the host headless. */
	withUi?: boolean;
	/** Keep the `vision` model role; `false` is a deployment with no vision model at all. */
	withVisionRole?: boolean;
	credentialFor?: (provider: string) => AuthCredential;
};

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

/**
 * Members `handleImageInputRecovery` and the fallback gates read; everything
 * else is inert so no persistence, scheduling, or I/O runs.
 */
async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	// One throwaway root per harness: settings/credentials/model-usage writes land here.
	const scratchRoot = mkdtempSync(join(tmpdir(), "image-recovery-"));
	const scratchDir = join(scratchRoot, "session");
	// Settings resolve model-match preferences through `getStorage()`, so the
	// store is the real AgentStorage (its `model_usage` MRU included).
	const storage = await AgentStorage.open(join(scratchRoot, "agent.db"));
	const settings = Settings.isolated(
		{
			"retry.enabled": true,
			"retry.maxRetries": 3,
			"retry.modelFallback": true,
			"retry.fallbackOn": "any",
			"retry.fallbackChains": { default: [FALLBACK] },
			"retry.fallbackRevertPolicy": "never",
			"modelRoles": options.withVisionRole === false ? { default: PRIMARY } : { default: PRIMARY, vision: VISION },
		},
		{ storage },
	);
	const store = await SqliteAuthCredentialStore.open(join(scratchRoot, "agent.db"));
	const authStorage = new AuthStorage(store);
	authStorage.keys.setRuntime("openai-codex", "test-key");
	authStorage.keys.setRuntime("anthropic", "test-key");
	if (options.credentialFor) {
		for (const provider of ["openai-codex", "anthropic"]) {
			await store.upsertAuthCredential(provider, options.credentialFor(provider));
		}
	}
	const sessionManager = SessionManager.create(scratchDir, join(scratchDir, "sessions"));
	const modelsPath = writeScratchModels(scratchRoot);
	const modelRegistry = new ModelRegistry(authStorage, modelsPath, { settings });
	const primary = modelRegistry.find("openai-codex", "gpt-6.2-sol");
	const fallback = modelRegistry.find("anthropic", "claude-sonnet-5-5");
	if (!primary || !fallback) throw new Error("catalog models missing");

	let current: Model = primary;
	const events: AgentSessionEvent[] = [];
	const continues: { source: string; delayMs?: number }[] = [];
	const uiCalls: { title: string; options: unknown[] }[] = [];
	const agent = new Agent({ initialState: { model: primary } });
	agent.appendMessage(userMessageWithImage());

	const host = {
		agent,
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
		sessionId: () => "image-recovery-test",
		emitSessionEvent: async (event: AgentSessionEvent) => {
			events.push(event);
		},
		scheduleAgentContinue: (continueOptions: { source: string; delayMs?: number }) => {
			continues.push({ source: continueOptions.source, delayMs: continueOptions.delayMs });
		},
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
			getArtifactsDir: () => join(scratchDir, "artifacts"),
			getSessionId: () => "image-recovery-test",
		}),
		imageInputDialog:
			options.withUi === false
				? undefined
				: () => ({
						select: async (title: string, dialogOptions: unknown[]) => {
							uiCalls.push({ title, options: dialogOptions });
							return options.answer;
						},
					}) satisfies ImageInputRecoveryUi,
	} satisfies TurnRecoveryHost;

	const recovery = new TurnRecovery(host, { deferFallbackChainValidation: true });
	return { recovery, agent, events, continues, model: () => current, uiCalls };
}

function fallbackApplied(events: readonly AgentSessionEvent[]): FallbackApplied[] {
	return events.filter((event): event is FallbackApplied => event.type === "retry_fallback_applied");
}

function autoRetryStarts(events: readonly AgentSessionEvent[]): AutoRetryStart[] {
	return events.filter((event): event is AutoRetryStart => event.type === "auto_retry_start");
}

function autoRetryEnds(events: readonly AgentSessionEvent[]): AutoRetryEnd[] {
	return events.filter((event): event is AutoRetryEnd => event.type === "auto_retry_end");
}

function imagesIn(message: UserMessage | undefined): ImageContent[] {
	if (!message || typeof message.content === "string") return [];
	return message.content.filter((part): part is ImageContent => part.type === "image");
}

function textIn(message: UserMessage | undefined): string {
	if (!message || typeof message.content === "string") return "";
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map(part => part.text)
		.join("\n");
}

describe("image input recovery (issue #163)", () => {
	let harness: Harness | undefined;
	beforeEach(() => {
		harness = undefined;
	});

	test("recognizes the observed 404 image error and no other 404", () => {
		const context = [userMessageWithImage()];
		expect(isImageUnsupportedError(fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404), context)).toBe(true);
		// A 404 for a missing model is a different fault.
		expect(isImageUnsupportedError(fakeMessage(404, "model gpt-9 not found", 404), context)).toBe(false);
		// The image wording without a 404 does not claim this path.
		expect(isImageUnsupportedError(fakeMessage(400, IMAGE_UNSUPPORTED, 400), context)).toBe(false);
	});

	test("a 404 after the image was already resolved is not an image fault", async () => {
		harness = await createHarness({ answer: IMAGE_INPUT_RECOVERY_LABELS.ignore });
		const failed = fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404);
		harness.agent.appendMessage(failed);
		await harness.recovery.handleImageInputRecovery(failed);
		// The image is gone from the user turn the retry replays.
		expect(imagesIn(harness.agent.state.messages.find(message => message.role === "user"))).toHaveLength(0);
		expect(isImageUnsupportedError(failed, harness.agent.state.messages)).toBe(false);
	});

	test("describe replaces the image with the vision description and retries the same turn", async () => {
		harness = await createHarness({ answer: IMAGE_INPUT_RECOVERY_LABELS.describe });
		const failed = fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404);
		harness.agent.appendMessage(failed);

		const retried = await harness.recovery.handleImageInputRecovery(failed);

		expect(retried).toBe(true);
		expect(fallbackApplied(harness.events)).toHaveLength(0);
		// The model never moved: the SAME model is retried.
		expect(harness.model()?.provider).toBe("openai-codex");
		expect(harness.model()?.id).toBe("gpt-6.2-sol");
		const userTurn = harness.agent.state.messages.find(message => message.role === "user");
		expect(imagesIn(userTurn)).toHaveLength(0);
		expect(textIn(userTurn)).toContain("what does this component do?");
		expect(textIn(userTurn)).toContain("<image path=");
		const starts = autoRetryStarts(harness.events);
		expect(starts).toHaveLength(1);
		expect(starts[0]?.delayMs).toBe(0);
		expect(harness.continues).toEqual([{ source: "image-input-recovery", delayMs: 1 }]);
		// The failed assistant turn is dropped so `continue()` can run; only the
		// hidden description companion the retry sends next remains queued.
		expect(harness.agent.state.messages.map(message => message.role)).toEqual(["user", "custom"]);
	});

	test("ignore drops the image and retries the same turn", async () => {
		harness = await createHarness({ answer: IMAGE_INPUT_RECOVERY_LABELS.ignore });
		const failed = fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404);
		harness.agent.appendMessage(failed);

		const retried = await harness.recovery.handleImageInputRecovery(failed);

		expect(retried).toBe(true);
		expect(fallbackApplied(harness.events)).toHaveLength(0);
		expect(harness.model()?.provider).toBe("openai-codex");
		const userTurn = harness.agent.state.messages.find(message => message.role === "user");
		expect(imagesIn(userTurn)).toHaveLength(0);
		expect(textIn(userTurn)).toContain("what does this component do?");
		expect(textIn(userTurn)).toContain("image omitted");
		const starts = autoRetryStarts(harness.events);
		expect(starts).toHaveLength(1);
		expect(starts[0]?.delayMs).toBe(0);
		expect(harness.continues).toEqual([{ source: "image-input-recovery", delayMs: 1 }]);
	});

	test("switch moves to the vision model and retries the same turn", async () => {
		harness = await createHarness({ answer: IMAGE_INPUT_RECOVERY_LABELS.switch });
		const failed = fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404);
		harness.agent.appendMessage(failed);

		const retried = await harness.recovery.handleImageInputRecovery(failed);

		expect(retried).toBe(true);
		expect(harness.model()?.provider).toBe("anthropic");
		expect(harness.model()?.id).toBe("claude-sonnet-5-5");
		// A user decision is not fallback routing: no chain frame.
		expect(fallbackApplied(harness.events)).toHaveLength(0);
		const userTurn = harness.agent.state.messages.find(message => message.role === "user");
		expect(imagesIn(userTurn)).toHaveLength(1);
		expect(autoRetryStarts(harness.events)).toHaveLength(1);
		expect(harness.continues).toEqual([{ source: "image-input-recovery", delayMs: 1 }]);
	});

	test("a dismissed dialog ends the turn: no retry, no model change", async () => {
		harness = await createHarness({ answer: undefined });
		const failed = fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404);
		harness.agent.appendMessage(failed);

		const retried = await harness.recovery.handleImageInputRecovery(failed);

		expect(retried).toBe(false);
		expect(harness.uiCalls).toHaveLength(1);
		expect(harness.model()?.provider).toBe("openai-codex");
		expect(autoRetryStarts(harness.events)).toHaveLength(0);
		expect(autoRetryEnds(harness.events)).toHaveLength(0);
		expect(fallbackApplied(harness.events)).toHaveLength(0);
		expect(harness.continues).toHaveLength(0);
		// The image stays: nothing was decided.
		expect(imagesIn(harness.agent.state.messages.find(message => message.role === "user"))).toHaveLength(1);
	});

	test("the dialog offers exactly the three frozen options", async () => {
		harness = await createHarness({ answer: IMAGE_INPUT_RECOVERY_LABELS.ignore });
		const failed = fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404);
		harness.agent.appendMessage(failed);

		await harness.recovery.handleImageInputRecovery(failed);

		expect(harness.uiCalls).toHaveLength(1);
		const [call] = harness.uiCalls;
		expect(call?.title).toContain("openai-codex/gpt-6.2-sol");
		expect(call?.title).toContain("cannot accept image input");
		expect(call?.options).toEqual([
			{ label: IMAGE_INPUT_RECOVERY_LABELS.describe },
			{ label: IMAGE_INPUT_RECOVERY_LABELS.ignore },
			{ label: IMAGE_INPUT_RECOVERY_LABELS.switch, description: VISION },
		]);
	});

	test("no UI context takes the deterministic describe default and never switches", async () => {
		harness = await createHarness({ withUi: false });
		const failed = fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404);
		harness.agent.appendMessage(failed);

		const retried = await harness.recovery.handleImageInputRecovery(failed);

		expect(retried).toBe(true);
		expect(harness.uiCalls).toHaveLength(0);
		expect(harness.model()?.provider).toBe("openai-codex");
		expect(imagesIn(harness.agent.state.messages.find(message => message.role === "user"))).toHaveLength(0);
	});

	test("no UI context and no vision role takes the ignore default", async () => {
		harness = await createHarness({ withUi: false, withVisionRole: false });
		const failed = fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404);
		harness.agent.appendMessage(failed);

		const retried = await harness.recovery.handleImageInputRecovery(failed);

		expect(retried).toBe(true);
		expect(harness.uiCalls).toHaveLength(0);
		// The image is dropped and the turn stays on the model that already runs.
		expect(harness.model()?.provider).toBe("openai-codex");
		expect(imagesIn(harness.agent.state.messages.find(message => message.role === "user"))).toHaveLength(0);
		expect(textIn(harness.agent.state.messages.find(message => message.role === "user"))).toContain("image omitted");
	});

	test("a 404 unrelated to images still follows the hard-error fallback", async () => {
		harness = await createHarness({ answer: IMAGE_INPUT_RECOVERY_LABELS.describe });
		const failed = fakeMessage(404, "model gpt-9 not found", 404);
		harness.agent.appendMessage(failed);

		// The image path declines, and the hard-error gate still admits the chain.
		expect(harness.recovery.isHardErrorFallbackEligible(failed)).toBe(true);
		const retried = await harness.recovery.handleImageInputRecovery(failed);
		expect(retried).toBe(false);

		const fallbackRetried = await harness.recovery.handleRetryableError(failed, { hardErrorFallback: true });
		expect(fallbackRetried).toBe(true);
		const applied = fallbackApplied(harness.events);
		expect(applied).toHaveLength(1);
		expect(applied[0]?.to).toBe(FALLBACK);
		expect(harness.model()?.provider).toBe("anthropic");
	});

	test("the image 404 never enters the hard-error fallback while unresolved", async () => {
		harness = await createHarness({ answer: IMAGE_INPUT_RECOVERY_LABELS.ignore });
		const failed = fakeMessage(IMAGE_UNSUPPORTED_ID, IMAGE_UNSUPPORTED, 404);
		harness.agent.appendMessage(failed);

		// The path that used to cascade Ernie -> Sol -> Sonnet now refuses to.
		expect(harness.recovery.isHardErrorFallbackEligible(failed)).toBe(false);
		expect(await harness.recovery.handleImageInputRecovery(failed)).toBe(true);
		expect(fallbackApplied(harness.events)).toHaveLength(0);
	});
});
