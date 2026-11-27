import { requireStudio } from "@/lib/studio-guard";
import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const res = await brokerFetch("/break/beds");
  const data = await res.json().catch(() => ({ beds: [] }));
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
