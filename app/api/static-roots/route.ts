import { NextResponse } from "next/server";
import { getStaticAllowedRoots, getStaticReportRoot, LOCAL_STATIC_MACHINE_ID } from "@/lib/static-mapping-store";
import { requireMachineGrant } from "@/app/api/web-users/_guard";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const denied = await requireMachineGrant(request, LOCAL_STATIC_MACHINE_ID, "/api/static-roots");
  if (denied) return denied;
  return NextResponse.json({ roots: getStaticAllowedRoots(), reportRoot: getStaticReportRoot() }, {
    headers: { "Cache-Control": "no-store" },
  });
}
