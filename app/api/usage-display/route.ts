import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  mergeUsageDisplayPrefs,
  readUsageDisplayPrefs,
} from "@/lib/usage-display-store";
import type { UsageDisplayPrefs } from "@/lib/usage-display";

export const dynamic = "force-dynamic";

/**
 * Per-provider strip display preferences (issue #190), stored per host in
 * `~/.omp/agent/omp-web-usage-display.json` via lib/usage-display-store.ts.
 * GET returns the full prefs map; PUT merges a patch map
 * (`id -> { show?: boolean, label?: string } | null`, null deletes) and
 * returns the new full prefs. Junk field values are ignored by the merge.
 */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  return NextResponse.json(readUsageDisplayPrefs());
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = (await req.json()) as unknown;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return NextResponse.json({ error: "usage display patch must be an object" }, { status: 400 });
    }
    const prefs = mergeUsageDisplayPrefs(body as UsageDisplayPrefs);
    return NextResponse.json(prefs);
  } catch {
    return NextResponse.json({ error: "Unable to save usage display preferences" }, { status: 500 });
  }
}
