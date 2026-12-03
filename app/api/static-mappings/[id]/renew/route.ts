import { NextResponse } from "next/server";
import { hasJsonContentType } from "@/lib/request-security";
import { getStaticMapping, isStaticMappingError, LOCAL_STATIC_MACHINE_ID, renewStaticMapping, staticMappingResponse } from "@/lib/static-mapping-store";
import { canManageStaticMapping } from "@/lib/static-mapping-visibility";
import { getWebUserOrSynthetic } from "@/lib/web-auth-context";
import { jsonError, readJsonBody, requireMachineGrant } from "@/app/api/web-users/_guard";

export const dynamic = "force-dynamic";

interface RouteContext { params: Promise<{ id: string }> }

export async function POST(request: Request, context: RouteContext) {
  const denied = await requireMachineGrant(request, LOCAL_STATIC_MACHINE_ID, "/api/static-mappings/renew");
  if (denied) return denied;
  if (!hasJsonContentType(request)) return jsonError(415, "Content-Type must be application/json");
  const body = await readJsonBody(request);
  if (body !== undefined && (body === null || Array.isArray(body) || typeof body !== "object")) return jsonError(400, "Invalid JSON body");
  const { id } = await context.params;
  try {
    const current = getStaticMapping(id);
    if (!current) return jsonError(404, "Static mapping not found");
    const user = await getWebUserOrSynthetic(request);
    if (!user || !canManageStaticMapping(user, current)) return jsonError(404, "Static mapping not found");
    const ttlSeconds = body && typeof body === "object" && typeof (body as Record<string, unknown>).ttlSeconds === "number"
      ? (body as Record<string, unknown>).ttlSeconds as number
      : undefined;
    const mapping = renewStaticMapping(id, ttlSeconds);
    if (!mapping) return jsonError(404, "Static mapping not found");
    const response = staticMappingResponse(mapping);
    return NextResponse.json({ mapping: response, writeDir: response.writeDir, publicPath: response.publicPath }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isStaticMappingError(error)) return NextResponse.json({ error: error.message, ...(error.field ? { field: error.field } : {}) }, { status: error.status });
    return jsonError(500, "Unable to renew static mapping");
  }
}
