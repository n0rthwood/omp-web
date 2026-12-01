/**
 * Issue #163, pre-send half: a text-only model never sees the image.
 *
 * `sdk.ts`'s `convertToLlmWithBlockImages` strips image blocks from EVERY
 * request when the active model's declared `input` lacks `"image"`, so a
 * genuinely text-only model never 404s and the post-send recovery cannot fire.
 * The admission gate asks the same three-way question BEFORE the request:
 *
 * - interactive (`hasUI` + `interactivePrompts`): the user decides, through the
 *   one frozen dialog, and the replayed user turn carries the mutation;
 * - headless: unchanged (`images.describeForTextModels` describes, else the
 *   image is dropped);
 * - `images.blockImages`: unchanged (the image never reaches the provider).
 *
 * Each case builds a REAL `AgentSession` over a local fake provider — the same
 * construction the #163 smoke uses — and asserts on the request the provider
 * actually received, so the gate, the model switch, and the wire scrub are all
 * exercised as shipped. Everything is hermetic: scratch HOME/agent dir and a
 * per-test `models.yml`.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionRunner, ExtensionUIContext, ExtensionUISelectItem } from "@oh-my-pi/pi-coding-agent";

/** A 1x1 PNG. */
const IMAGE = {
	type: "image" as const,
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	mimeType: "image/png",
};

const TEXT_ONLY_MODEL = "smoke-model";
const VISION_MODEL = "smoke-vision";
const IMAGE_UNSUPPORTED = "No endpoints found that support image input";

type WireEntry = { hasImage: boolean; tag: string };

/**
 * Hermetic environment per case, installed before the SDK reads any config.
 * `HOME`/`PI_CODING_AGENT_DIR` stay process-global for the SDK's lifetime, so
 * each case rewrites the config files under a fresh root.
 */
function installHermeticHome(configYml: string[]): { root: string; agentDir: string; cwd: string } {
	const root = mkdtempSync(join(tmpdir(), "image-preflight-"));
	const home = join(root, "home");
	const agentDir = join(root, "omp");
	const cwd = join(root, "proj");
	for (const dir of [home, agentDir, cwd]) mkdirSync(dir, { recursive: true });
	process.env.HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.OMP_AGENT_DIR = agentDir;
	process.env.XDG_CONFIG_HOME = join(home, ".config");
	process.env.XDG_CACHE_HOME = join(home, ".cache");
	process.env.XDG_DATA_HOME = join(home, ".local", "share");
	writeFileSync(join(agentDir, "config.yml"), configYml.join("\n"));
	writeFileSync(
		join(agentDir, "models.yml"),
		[
			"providers:",
			"  smoke:",
			`    baseUrl: __BASE_URL__`,
			"    api: openai-completions",
			"    apiKey: smoke-key",
			"    authHeader: true",
			"    models:",
			`      - id: ${TEXT_ONLY_MODEL}`,
			"        name: Smoke Model",
			"        input:",
			"          - text",
			"        contextWindow: 65536",
			"        maxTokens: 1024",
			`      - id: ${VISION_MODEL}`,
			"        name: Smoke Vision",
			"        input:",
			"          - text",
			"          - image",
			"        contextWindow: 65536",
			"        maxTokens: 1024",
			"",
		].join("\n"),
	);
	return { root, agentDir, cwd };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function contentParts(record: Record<string, unknown> | undefined): unknown[] {
	const content = record?.content;
	return Array.isArray(content) ? content : [];
}

function bodyMessages(body: unknown): Record<string, unknown>[] {
	const messages = asRecord(body)?.messages;
	if (!Array.isArray(messages)) return [];
	const records: Record<string, unknown>[] = [];
	for (const message of messages) {
		const record = asRecord(message);
		if (record) records.push(record);
	}
	return records;
}

function messageHasImage(message: Record<string, unknown> | undefined): boolean {
	for (const part of contentParts(message)) {
		const block = asRecord(part);
		if (!block) continue;
		if (block.type === "image_url" || block.type === "image" || block.type === "input_image") return true;
		if (asRecord(block.image_url) !== undefined) return true;
	}
	return false;
}

function bodyHasImage(body: unknown): boolean {
	return bodyMessages(body).some(messageHasImage);
}

function lastUserText(body: unknown): string {
	const users = bodyMessages(body).filter(message => message.role === "user");
	const lastUser = users[users.length - 1];
	if (!lastUser) return "";
	if (typeof lastUser.content === "string") return lastUser.content;
	const parts: string[] = [];
	for (const part of contentParts(lastUser)) {
		const block = asRecord(part);
		if (block?.type === "text") parts.push(String(block.text ?? ""));
	}
	return parts.join("");
}

/** True for the oneshot vision-description calls (not the user's own turn). */
function isVisionOneshot(entry: WireEntry): boolean {
	return entry.tag.startsWith("Describe the image in enough detail");
}

/** The user's own turns only: everything the gate and the wire scrub decide. */
function turnRequests(wire: WireEntry[]): WireEntry[] {
	return wire.filter(entry => !isVisionOneshot(entry));
}

function textOnlyCompletion(text: string): Response {
	const chunk = {
		id: `cmp-${Date.now()}`,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model: TEXT_ONLY_MODEL,
		choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
	};
	const done = {
		...chunk,
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
	};
	const sse = `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`;
	return new Response(sse, {
		status: 200,
		headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
	});
}

/** A local OpenAI-compatible provider that records every request it receives. */
function startFakeProvider(): { baseUrl: string; wire: WireEntry[]; stop: () => void } {
	const wire: WireEntry[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/v1/models") {
				return Response.json({
					object: "list",
					data: [
						{ id: TEXT_ONLY_MODEL, object: "model", owned_by: "smoke" },
						{ id: VISION_MODEL, object: "model", owned_by: "smoke" },
					],
				});
			}
			if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
			const raw = await request.text();
			let body: unknown = {};
			try {
				body = raw.length > 0 ? JSON.parse(raw) : {};
			} catch {
				body = { unparsable: raw.slice(0, 200) };
			}
			const hasImage = bodyHasImage(body);
			wire.push({ hasImage, tag: lastUserText(body) });
			if (hasImage) {
				return Response.json(
					{ error: { message: IMAGE_UNSUPPORTED, type: "invalid_request_error", code: 404 } },
					{ status: 404, headers: { "content-type": "application/json" } },
				);
			}
			return textOnlyCompletion("ack: no image on this request");
		},
	});
	return { baseUrl: `http://127.0.0.1:${server.port}/v1`, wire, stop: () => void server.stop(true) };
}

function configLines(options: { describe: boolean; blockImages: boolean }): string[] {
	return [
		"images:",
		`  describeForTextModels: ${options.describe}`,
		`  blockImages: ${options.blockImages}`,
		"retry:",
		"  enabled: true",
		"  maxRetries: 0",
		"  modelFallback: true",
		"  fallbackOn: any",
		"  fallbackChains:",
		"    default:",
		`      - smoke/${VISION_MODEL}`,
		"  fallbackRevertPolicy: never",
		"modelRoles:",
		`  default: smoke/${TEXT_ONLY_MODEL}`,
		`  vision: smoke/${VISION_MODEL}`,
		"",
	];
}

function buildUiContext(answer: string | undefined, selects: { title: string; labels: string[] }[]): ExtensionUIContext {
	return {
		select: async (title: string, options: ExtensionUISelectItem[]) => {
			selects.push({
				title,
				labels: options.map(option => (typeof option === "string" ? option : option.label)),
			});
			return answer;
		},
		confirm: async () => false,
		input: async () => undefined,
		notify: () => {},
		onTerminalInput: () => () => {},
		setStatus: () => {},
		setWorkingMessage: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		custom: async () => undefined,
		setEditorText: () => {},
		pasteToEditor: () => {},
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider: () => {},
		setEditorComponent: () => {},
		get theme() {
			return undefined as unknown as ExtensionUIContext["theme"];
		},
		getAllThemes: () => Promise.resolve([]),
		getTheme: () => Promise.resolve(undefined),
		setTheme: () => Promise.resolve({ success: false, error: "no theme UI" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	} as unknown as ExtensionUIContext;
}

/**
 * Each case loads its OWN settings instance from its own scratch `config.yml`
 * (`Settings.loadIsolated`), so `describeForTextModels` / `blockImages` never
 * leak between cases. The global singleton is deliberately untouched: other
 * suites in a combined run own it.
 */
type SettingsHandle = {
	settings: Awaited<ReturnType<(typeof import("@oh-my-pi/pi-coding-agent").Settings)["loadIsolated"]>>;
	agentDir: string;
	cwd: string;
};

async function loadCaseSettings(configLines: string[]): Promise<SettingsHandle> {
	const { agentDir, cwd } = installHermeticHome(configLines);
	const { Settings } = await import("@oh-my-pi/pi-coding-agent");
	const settings = await Settings.loadIsolated({ cwd, agentDir });
	return { settings, agentDir, cwd };
}

type Turn = {
	wire: WireEntry[];
	selects: { title: string; labels: string[] }[];
	model: () => { provider: string; id: string } | undefined;
	prompt: (text: string, withImages: boolean) => Promise<boolean>;
};

/** The two smoke models, shared by the runtime registration (the file copy is YAML). */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const SMOKE_MODELS: Array<{
	id: string;
	name: string;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	cost: typeof NO_COST;
}> = [
	{ id: TEXT_ONLY_MODEL, name: "Smoke Model", input: ["text"], contextWindow: 65536, maxTokens: 1024, reasoning: false, cost: NO_COST },
	{ id: VISION_MODEL, name: "Smoke Vision", input: ["text", "image"], contextWindow: 65536, maxTokens: 1024, reasoning: false, cost: NO_COST },
];

/** Drive one prompt through a real `AgentSession` over the fake provider. */
async function runTurn(options: {
	answer?: string;
	withImages?: boolean;
	hasUI?: boolean;
	interactivePrompts?: boolean;
	describe?: boolean;
	blockImages?: boolean;
}): Promise<Turn> {
	const provider = startFakeProvider();
	const { settings, agentDir, cwd } = await loadCaseSettings(
		configLines({ describe: options.describe ?? true, blockImages: options.blockImages ?? false }),
	);
	const modelsPath = join(agentDir, "models.yml");
	writeFileSync(modelsPath, (await Bun.file(modelsPath).text()).replace("__BASE_URL__", provider.baseUrl));

	const {
		discoverAuthStorage,
		ModelRegistry,
		createAgentSession,
	} = await import("@oh-my-pi/pi-coding-agent");
	const authStorage = await discoverAuthStorage(agentDir, { settings, cwd });
	const modelRegistry = new ModelRegistry(authStorage, modelsPath, { settings, ignoreLocalModelConfig: true });
	const selects: { title: string; labels: string[] }[] = [];
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		authStorage,
		modelRegistry,
		settings,
		hasUI: options.hasUI ?? true,
		interactivePrompts: options.interactivePrompts ?? true,
		disableExtensionDiscovery: false,
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		cacheWarming: false,
		autoTitle: false,
	});
	modelRegistry.registerProvider(
		"smoke",
		{
			baseUrl: provider.baseUrl,
			api: "openai-completions",
			apiKey: "smoke-key",
			authHeader: true,
			models: SMOKE_MODELS,
		},
		"smoke-source",
	);
	const textOnly = modelRegistry.find("smoke", TEXT_ONLY_MODEL);
	if (!textOnly) throw new Error("smoke/smoke-model did not materialize");
	await session.setModel(textOnly);

	installDialog(session, options.hasUI ?? true, options.answer, selects);

	const prompt = async (text: string, withImages: boolean): Promise<boolean> =>
		session.prompt(text, withImages ? { images: [IMAGE] } : {});
	return {
		wire: provider.wire,
		selects,
		model: () => (session.model ? { provider: session.model.provider, id: session.model.id } : undefined),
		prompt,
	};
}

/** Install the browser-shaped dialog surface (same call shape as the smoke). */
function installDialog(
	session: { extensionRunner?: ExtensionRunner; sendCustomMessage: Function; sendUserMessage: Function; sessionManager: unknown; getEnabledToolNames: Function; getAllToolInfos: Function; setActiveToolsByName: Function; setModel: Function; thinkingLevel: unknown; setThinkingLevel: Function; serviceTierByFamily: unknown; setServiceTierFamily: Function; queuedMessageCount: number; getContextUsage: Function; systemPrompt: string[]; runEphemeralTurn: Function; model: unknown; isStreaming: boolean; abort: Function },
	withUi: boolean,
	answer: string | undefined,
	selects: { title: string; labels: string[] }[],
): void {
	if (!withUi) return;
	const runner = session.extensionRunner;
	if (!runner) throw new Error("session.extensionRunner missing");
	runner.initialize(
		{
			sendMessage: (message: unknown, opts: unknown) => void session.sendCustomMessage(message, opts),
			sendUserMessage: (content: unknown, opts: unknown) => void session.sendUserMessage(content, opts),
			appendEntry: (customType: string, data: unknown) =>
				(session.sessionManager as unknown as { appendCustomEntry(customType: string, data: unknown): string }).appendCustomEntry(
					customType,
					data,
				),
			getActiveTools: () => session.getEnabledToolNames(),
			getAllTools: () => session.getAllToolInfos(),
			setActiveTools: (toolNames: string[]) => session.setActiveToolsByName(toolNames),
			getCommands: () => [],
			setModel: async (model: unknown) => {
				await session.setModel(model);
				return true;
			},
			getThinkingLevel: () => session.thinkingLevel,
			setThinkingLevel: (level: unknown) => session.setThinkingLevel(level),
			getSessionName: () =>
				(session.sessionManager as unknown as { getSessionName(): string | undefined }).getSessionName(),
			setSessionName: async (name: string) => {
				await (
					session.sessionManager as unknown as { setSessionName(name: string, source: string): Promise<void> }
				).setSessionName(name, "user");
			},
			getServiceTiers: () => session.serviceTierByFamily,
			setServiceTier: (family: string, tier: unknown) => session.setServiceTierFamily(family, tier),
		} as unknown as Parameters<ExtensionRunner["initialize"]>[0],
		{
			getModel: () => session.model,
			isIdle: () => !session.isStreaming,
			abort: () => void session.abort({ reason: "test" }),
			hasPendingMessages: () => session.queuedMessageCount > 0,
			shutdown: () => {},
			getContextUsage: () => session.getContextUsage(),
			getSystemPrompt: () => session.systemPrompt,
			runEphemeralTurn: (args: unknown) => session.runEphemeralTurn(args),
		} as unknown as Parameters<ExtensionRunner["initialize"]>[1],
		undefined,
		buildUiContext(answer, selects),
		"rpc",
	);
}

const LABELS = {
	describe: "Describe the image with the vision model and continue",
	ignore: "Ignore the image (send no image) and continue",
	switch: "Switch to a vision-capable model and continue",
} as const;

describe("image input recovery at admission (issue #163)", () => {
	test("a text-only model asks once before any request, with the three frozen options", async () => {
		const turn = await runTurn({ answer: LABELS.ignore });
		await turn.prompt("what is this?", true);

		expect(turn.selects).toHaveLength(1);
		expect(turn.selects[0]?.title).toContain(`smoke/${TEXT_ONLY_MODEL}`);
		expect(turn.selects[0]?.title).toContain("cannot accept image input");
		expect(turn.selects[0]?.labels).toEqual([LABELS.describe, LABELS.ignore, LABELS.switch]);
		// One user turn went out after the decision, and never carried the image.
		const turns = turnRequests(turn.wire);
		expect(turns).toHaveLength(1);
		expect(turns[0]?.hasImage).toBe(false);
	});

	test("ignore drops the image from the sent turn and continues on the same model", async () => {
		const turn = await runTurn({ answer: LABELS.ignore });
		await turn.prompt("what is this?", true);

		// ONE request: no vision round-trip and no 404, just the rewritten turn.
		const turns = turnRequests(turn.wire);
		expect(turns).toHaveLength(1);
		expect(turns[0]?.tag).toContain("what is this?");
		expect(turns[0]?.tag).toContain("image omitted");
		expect(turn.model()?.id).toBe(TEXT_ONLY_MODEL);
	});

	test("describe sends the vision description in place of the image", async () => {
		const turn = await runTurn({ answer: LABELS.describe });
		await turn.prompt("what is this?", true);

		// Requests: the oneshot vision calls, then ONE text-only turn. The final
		// request carries the description and no image block at all.
		const final = turnRequests(turn.wire).at(-1);
		expect(final?.hasImage).toBe(false);
		expect(final?.tag).toContain("what is this?");
		expect(final?.tag).toContain("<image path=");
		expect(turn.wire.some(entry => entry.hasImage)).toBe(true);
		expect(turn.model()?.id).toBe(TEXT_ONLY_MODEL);
	});

	test("switch moves to the vision model and keeps the image", async () => {
		const turn = await runTurn({ answer: LABELS.switch });
		await turn.prompt("what is this?", true);

		expect(turn.model()?.id).toBe(VISION_MODEL);
		const turns = turnRequests(turn.wire);
		expect(turns.length).toBeGreaterThanOrEqual(1);
		expect(turns[0]?.hasImage).toBe(true);
		expect(turn.wire[0]?.hasImage).toBe(true);
	});

	test("a dismissed dialog sends nothing and keeps the model", async () => {
		const turn = await runTurn({ answer: undefined });
		await turn.prompt("what is this?", true);

		expect(turn.selects).toHaveLength(1);
		expect(turnRequests(turn.wire)).toHaveLength(0);
		expect(turn.model()?.id).toBe(TEXT_ONLY_MODEL);
	});

	test("a text-only prompt without images never asks", async () => {
		const turn = await runTurn({ answer: LABELS.describe });
		await turn.prompt("plain question", false);

		expect(turn.selects).toHaveLength(0);
		expect(turnRequests(turn.wire)).toHaveLength(1);
	});

	test("headless keeps describeForTextModels=true: describes silently, no dialog", async () => {
		const turn = await runTurn({ hasUI: false, interactivePrompts: false, describe: true });
		await turn.prompt("what is this?", true);

		expect(turn.selects).toHaveLength(0);
		// The silent description is a oneshot vision call; the turn itself is image-free.
		expect(isVisionOneshot(turn.wire[0] as WireEntry)).toBe(true);
		const turns = turnRequests(turn.wire);
		expect(turns).toHaveLength(1);
		expect(turns[0]?.hasImage).toBe(false);
	});

	test("headless keeps describeForTextModels=false: drops the image, no dialog", async () => {
		const turn = await runTurn({ hasUI: false, interactivePrompts: false, describe: false });
		await turn.prompt("what is this?", true);

		const turns = turnRequests(turn.wire);
		expect(turns).toHaveLength(1);
		expect(turns[0]?.hasImage).toBe(false);
	});

	test("images.blockImages=true keeps its own path and never asks", async () => {
		const turn = await runTurn({ answer: LABELS.describe, blockImages: true });
		await turn.prompt("what is this?", true);

		// `images.blockImages` is untouched by the recovery: no dialog, and the
		// image never reaches the wire.
		expect(turn.selects).toHaveLength(0);
		expect(turn.wire.every(entry => !entry.hasImage)).toBe(true);
		expect(turnRequests(turn.wire)).toHaveLength(1);
	});
});
