import { NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getWebUserOrSynthetic } from "@/lib/web-auth-context";
import { getVoiceStandardConfig, getVoiceStudioConfig } from "@/lib/voice-config-store";
import { NO_STORE, voiceError } from "@/lib/voice-transcribe";

export const dynamic = "force-dynamic";

/**
 * GET /api/voice/status — which voice modes are usable on this host (#193).
 * The composer checks this on mount, so it is open to every authenticated
 * user: booleans only, no URLs, no models, no keys.
 *
 * LOCAL-ONLY surface: deliberately NOT in the fleet proxy allow-list
 * (lib/machines/proxy-allowlist.ts) — realtime voice relays through this
 * host's own proxy daemon, not through the gateway.
 */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return voiceError(403, "Untrusted API request");
  const user = await getWebUserOrSynthetic(req);
  if (!user) return voiceError(401, "Authentication required");

  // Hot reads (Settings → Voice changes apply without a restart).
  return NextResponse.json(
    {
      realtime: Boolean(getVoiceStudioConfig()),
      standard: Boolean(getVoiceStandardConfig()),
    },
    { headers: NO_STORE },
  );
}
