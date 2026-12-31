import { join } from "node:path";
import { getAgentDir, getPluginsLockfile } from "@oh-my-pi/pi-utils/dirs";
import manifest from "../package.json";
import { JUDGE_THINKING, type JudgeThinking } from "./judge";

// Smart TODO v2 settings (#209). Layers, lowest to highest:
//   defaults
//   <- PluginManager lockfile (`settings["omp-smart-todo"]`, present when the
//      package is installed as a plugin)
//   <- the user file `~/.omp/agent/omp-web-smart-todo.json`
//      (env override OMP_WEB_SMART_TODO_FILE)
//   <- the project `.omp/plugin-overrides.json`, which may only LOWER budgets
//      and DISABLE: a checkout can never raise the user's spend, pick the
//      judge model or switch the extension on.

const schema = manifest.omp.settings;
export type Values = Record<string, unknown>;
export const USER_FILE = "omp-web-smart-todo.json";
export const USER_FILE_ENV = "OMP_WEB_SMART_TODO_FILE";

export interface Settings {
	enabled: boolean;
	/**
	 * Deep judge (the evaluator): the method audits of a stop or acceptance
	 * judgement, and triage. A fallback chain tried in order; each entry is an
	 * omp role alias or an explicit `provider/model` spec. Defaults to the omp
	 * roles `@plan` then `@task` then `@default` (no concrete model IDs): in
	 * production the aliases reuse omp's `modelRoles` config, tests pass
	 * explicit models. `@plan` counts only when explicitly configured there;
	 * an unconfigured `@plan` falls back to `@task`, not to omp's built-in
	 * plan defaults.
	 */
	judgeModel: string[];
	/**
	 * Fast judge: requirement checks, the owner-need check and the ledger. Same
	 * fallback-chain shape as `judgeModel`; defaults to the omp roles `@smol`
	 * (omp's fast role) then `@default`.
	 */
	judgeModelFast: string[];
	judgeMaxOutputTokens: number;
	judgeThinking: JudgeThinking;
	judgeThinkingFast: JudgeThinking;
	/** Focused questions in flight at once on the deep / the fast judge. */
	judgeParallel: number;
	judgeParallelFast: number;
	judgeTimeoutMs: number;
	judgeTokenBudget: number;
	maxStopContinues: number;
	maxNodes: number;
	maxDepth: number;
	reminders: boolean;
}

type NumberKey = "judgeMaxOutputTokens" | "judgeTimeoutMs" | "judgeTokenBudget" | "maxStopContinues" | "maxNodes" | "maxDepth" | "judgeParallel" | "judgeParallelFast";
const NUMBER_KEYS: readonly NumberKey[] = ["judgeMaxOutputTokens", "judgeTimeoutMs", "judgeTokenBudget", "maxStopContinues", "maxNodes", "maxDepth", "judgeParallel", "judgeParallelFast"];

function integer(value: unknown, min: number, max: number): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}

function models(value: unknown): string[] | undefined {
	const raw = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : undefined;
	if (!raw) return undefined;
	const out = raw.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
	return out.length > 0 ? out.slice(0, 8) : undefined;
}

export interface SettingLayers {
	/** Loaded by the omp-web host rather than through PluginManager. */
	builtin?: boolean;
	plugin?: Values;
	user?: Values;
	project?: Values;
}

export function settingsFor(layers: SettingLayers = {}): Settings {
	const globals = [layers.plugin ?? {}, layers.user ?? {}];
	const project = layers.project ?? {};
	const pick = <T>(read: (layer: Values) => T | undefined, fallback: T): T => {
		let value = fallback;
		for (const layer of globals) value = read(layer) ?? value;
		return value;
	};
	const number = (key: NumberKey): number => {
		const spec = schema[key] as { default: number; min: number; max?: number };
		const max = spec.max ?? Number.MAX_SAFE_INTEGER;
		// A present but malformed budget must not fall back to the generous default.
		let value = spec.default;
		for (const layer of globals) {
			if (layer[key] === undefined) continue;
			value = integer(layer[key], spec.min, max) ?? (key === "judgeTokenBudget" ? 0 : value);
		}
		// Project: lower only. `0` is the floor for the budget and the continue cap.
		return integer(project[key], spec.min, value) ?? value;
	};
	const enabled = pick((layer) => (typeof layer.enabled === "boolean" ? layer.enabled : undefined), layers.builtin !== true);
	const thinking = (key: "judgeThinking" | "judgeThinkingFast"): JudgeThinking =>
		pick((layer) => (typeof layer[key] === "string" && (JUDGE_THINKING as readonly string[]).includes(layer[key]) ? (layer[key] as JudgeThinking) : undefined), schema[key].default as JudgeThinking);
	const out = {
		enabled: enabled && project.enabled !== false,
		judgeModel: pick((layer) => models(layer.judgeModel), models(schema.judgeModel.default) as string[]),
		judgeModelFast: pick((layer) => models(layer.judgeModelFast), models(schema.judgeModelFast.default) as string[]),
		judgeThinking: thinking("judgeThinking"),
		judgeThinkingFast: thinking("judgeThinkingFast"),
		// `stopSecondOpinion` (v2 run 2) is gone: the key is tolerated in every layer and ignored.
		reminders: pick((layer) => (typeof layer.reminders === "boolean" ? layer.reminders : undefined), true) && project.reminders !== false,
	} as Settings;
	for (const key of NUMBER_KEYS) out[key] = number(key);
	return out;
}

/** Missing file = empty layer. An unreadable one must not spend: judge off. */
async function readJson(path: string, select: (data: unknown) => unknown): Promise<Values> {
	try {
		const file = Bun.file(path);
		if (!(await file.exists())) return {};
		const value = select(await file.json());
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Values) : {};
	} catch {
		return { judgeTokenBudget: 0 };
	}
}

function pluginSettings(data: unknown): unknown {
	return (data as { settings?: Record<string, unknown> } | null)?.settings?.[manifest.name];
}

export function userSettingsPath(): string {
	const override = process.env[USER_FILE_ENV];
	return override?.trim() ? override : join(getAgentDir(), USER_FILE);
}

export async function loadSettings(cwd: string, builtin = false, paths: { lockfile?: string; user?: string } = {}): Promise<Settings> {
	try {
		const [plugin, user, project] = await Promise.all([
			readJson(paths.lockfile ?? getPluginsLockfile(), pluginSettings),
			readJson(paths.user ?? userSettingsPath(), (data) => data),
			readJson(join(cwd, ".omp", "plugin-overrides.json"), pluginSettings),
		]);
		// An unreadable project file may only restrict, like any project value.
		return settingsFor({ builtin, plugin, user, project });
	} catch {
		return { ...settingsFor({ builtin }), judgeTokenBudget: 0 };
	}
}
