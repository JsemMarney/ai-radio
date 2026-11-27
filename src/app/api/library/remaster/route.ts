import { requireStudio } from "@/lib/studio-guard";
import { NextResponse } from "next/server";
import { getRemasterJob, startRemasterJob } from "@/lib/remaster";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";

async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const id = new URL(request.url).searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "Chybí id." }, { status: 400 });
  }
  const job = await getRemasterJob(id);
  if (!job) {
    return NextResponse.json({ error: "Job nenalezen." }, { status: 404 });
  }
  return NextResponse.json({ job });
}

async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  let force = false;
  try {
    const body = (await request.json()) as { force?: boolean };
    force = body.force === true;
  } catch {
    // default force false
  }
  // Remaster už běží → vrátí se stávající job (nespouští se druhý).
  const job = await startRemasterJob(force);
  return NextResponse.json({ job });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
export const POST = withStation(handlePOST);
