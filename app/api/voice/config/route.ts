import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getWebUserOrSynthetic } from "@/lib/web-auth-context";
import {
  applyVoiceConfigPatch,
  maskVoiceConfig,
  readVoiceConfig,
  writeVoiceConfig,
} from "@/lib/voice-config-store";
import { NO_STORE, voiceError } from "@/lib/voice-transcribe";

export const dynamic = "force-dynamic";

/**
 * GET/PUT /api/voice/config — the Settings → Voice backend configuration
 * (issue #193). Stored per host in `~/.omp/agent/omp-web-voice.json` via
 * lib/voice-config-store.ts; every response is the masked shape
 * (`hasKey` booleans, never raw keys).
 *
 * Admin-only at BOTH layers: this prefix is in
 * ADMIN_ONLY_API_PREFIXES (lib/admin-api-policy.ts, proxy.ts step 5) and the
 * explicit role check below is defense in depth, like /api/web-users.
 */

/** Trust gate + auth + admin. Returns a rejection response, or null to proceed. */
async function requireVoiceConfigAdmin(request: Request): Promise<NextResponse | null> {
  if (!isApiRequestAllowed(request)) return voiceError(403, "Untrusted API request");
  const user = await getWebUserOrSynthetic(request);
  if (!user) return voiceError(401, "Authentication required");
  if (user.role !== "admin") return voiceError(403, "Admin access required");
  return null;
}

export async function GET(req: Request) {
  const denied = await requireVoiceConfigAdmin(req);
  if (denied) return denied;
  return NextResponse.json(maskVoiceConfig(readVoiceConfig()), { headers: NO_STORE });
}

export async function PUT(req: Request) {
  const denied = await requireVoiceConfigAdmin(req);
  if (denied) return denied;
  if (!hasJsonContentType(req)) return voiceError(415, "Content-Type must be application/json.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return voiceError(400, "Expected a JSON body.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return voiceError(400, "Voice config patch must be an object.");
  }

  let config;
  try {
    config = applyVoiceConfigPatch(readVoiceConfig(), body);
  } catch (error) {
    return voiceError(400, error instanceof Error ? error.message : "Invalid voice config patch.");
  }

  writeVoiceConfig(config);
  return NextResponse.json(maskVoiceConfig(config), { headers: NO_STORE });
}
