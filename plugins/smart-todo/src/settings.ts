import { join } from "node:path";
import { getPluginsLockfile } from "@oh-my-pi/pi-utils";
import manifest from "../package.json";

const schema = manifest.omp.settings;
type Values = Partial<Record<keyof typeof schema, unknown>>;

export interface Settings {
  reviewModel: string;
  allowSameModel: boolean;
  reviewEveryTurns: number;
  reviewTokenBudget: number;
  maxNodes: number;
  maxDepth: number;
  reminders: boolean;
}

function limit(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

// PluginManager.getPluginSettings has already merged the project layer. Read
// the two layers separately so a checkout can only reduce the user's spend.
export function settingsFor(global: Values = {}, project: Values = {}): Settings {
  const ceiling = (key: "maxNodes" | "maxDepth" | "reviewTokenBudget") => {
    const spec = schema[key];
    const fallback = key === "reviewTokenBudget" && global[key] !== undefined ? 0 : spec.default;
    const max = limit(global[key], fallback, spec.min, "max" in spec ? spec.max : Number.MAX_SAFE_INTEGER);
    return limit(project[key], max, spec.min, max);
  };
  const { min, max, default: defaultInterval } = schema.reviewEveryTurns;
  const interval = limit(global.reviewEveryTurns, defaultInterval, min, max);
  return {
    reviewModel: typeof global.reviewModel === "string" && global.reviewModel.trim() || schema.reviewModel.default,
    allowSameModel: global.allowSameModel === true,
    reviewEveryTurns: limit(project.reviewEveryTurns, interval, interval, max),
    reviewTokenBudget: ceiling("reviewTokenBudget"),
    maxNodes: ceiling("maxNodes"),
    maxDepth: ceiling("maxDepth"),
    reminders: global.reminders !== false && project.reminders !== false,
  };
}

async function readLayer(path: string): Promise<Values> {
  try {
    const data = await Bun.file(path).json();
    return data?.settings?.[manifest.name] ?? {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // Do not spend against an unreadable policy. The deterministic tool still works.
    return { reviewTokenBudget: 0 };
  }
}

export async function loadSettings(cwd: string): Promise<Settings> {
  const [global, project] = await Promise.all([
    readLayer(getPluginsLockfile()), readLayer(join(cwd, ".omp", "plugin-overrides.json")),
  ]);
  return settingsFor(global, project);
}
