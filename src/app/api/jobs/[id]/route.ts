import { requireStudio } from "@/lib/studio-guard";
import { NextResponse } from "next/server";
import { getJob } from "@/lib/jobs";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";

async function handleGET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const { id } = await context.params;
  const job = await getJob(id);
  if (!job) {
    return NextResponse.json({ error: "Job nenalezen." }, { status: 404 });
  }
  return NextResponse.json({ job });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
