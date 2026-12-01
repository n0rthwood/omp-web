import { NextResponse } from "next/server";
import { resolve } from "path";
import { invalidateModelsCache } from "@/lib/models-cache";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { getOmpRuntime, getSettingsForCwd } from "@/lib/omp-runtime";
import {
  listAgentModelOverrides,
  writeAgentModelOverride,
  type AgentModelOverrideValue,
} from "@/lib/model-roles";
import { resolveVisibleModels } from "@/lib/model-scope";
import { getOmpSetting } from "@/lib/omp-setting-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

async function requireAllowedCwd(rawCwd: string | null): Promise<{ cwd: string } | { error: NextResponse }> {
  if (!rawCwd) return { error: NextResponse.json({ error: "cwd required" }, { status: 400 }) };
  const cwd = resolve(rawCwd);
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { error: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
  }
  return { cwd };
}

// GET /api/model-roles/agent-overrides?cwd=<path> — every configured
// `task.agentModelOverrides` entry with its effective value and the
// lower-precedence config it shadows. Global-only: the record has no
// project-scoped layer in omp.
export async function GET(req: Request) {
  const result = await requireAllowedCwd(new URL(req.url).searchParams.get("cwd"));
  if ("error" in result) return result.error;

  try {
    const { modelRegistry } = await getOmpRuntime();
    const settings = await getSettingsForCwd(result.cwd);
    const { visible } = await resolveVisibleModels(modelRegistry, getOmpSetting(settings, "enabledModels"), settings);
    return NextResponse.json({ overrides: listAgentModelOverrides(settings, [...visible]) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

/**
 * PUT /api/model-roles/agent-overrides  body: { cwd, agent, override }
 *
 * `override` is a single selector string, an ordered array of selectors, or
 * `null` to remove just this agent's entry. Sibling entries are preserved: the
 * write goes through the SDK's per-entry record API, so editing one agent never
 * flattens or drops the rest of the record. The section is global-only.
 */
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = await req.json() as {
      cwd?: string;
      agent?: string;
      override?: string | string[] | null;
    };
    const result = await requireAllowedCwd(body.cwd ?? null);
    if ("error" in result) return result.error;

    const agent = body.agent?.trim();
    if (!agent) return NextResponse.json({ error: "agent required" }, { status: 400 });

    const override = normalizeOverride(body.override);
    if (override === undefined) {
      return NextResponse.json({ error: "override must be a string, an array of strings, or null" }, { status: 400 });
    }

    const runtime = await getOmpRuntime();
    writeAgentModelOverride(runtime.settings, agent, override);
    await runtime.settings.flush();
    invalidateModelsCache();

    const settings = await getSettingsForCwd(result.cwd);
    const { visible } = await resolveVisibleModels(
      runtime.modelRegistry,
      getOmpSetting(settings, "enabledModels"),
      settings,
    );
    return NextResponse.json({ overrides: listAgentModelOverrides(settings, [...visible]) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

/**
 * Coerce an untrusted `override` body value into the persisted shape, or
 * `undefined` when it is not a string, an array of strings, or `null`.
 */
function normalizeOverride(value: string | string[] | null | undefined): AgentModelOverrideValue | null | undefined {
  if (value === null) return null;
  if (typeof value === "string") return value.trim() || null;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  }
  return undefined;
}
