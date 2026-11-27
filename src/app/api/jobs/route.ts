import { requireStudio } from "@/lib/studio-guard";
import { NextResponse } from "next/server";
import { listRecentJobs } from "@/lib/jobs";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Seznam importů (běžící, čekající, nedávno hotové). */
async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  return NextResponse.json({ jobs: await listRecentJobs() });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
