import { requireStudio } from "@/lib/studio-guard";
import { brokerFetch } from "@/lib/radio-broker";
import { isTrackId } from "@/lib/library";
import { studioStationGate } from "@/lib/station-library";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";

async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const body = (await request.json().catch(() => ({}))) as { uuid?: unknown; force?: unknown };
  // Skladba jiné stanice (sdílená knihovna) jen s výslovným potvrzením ze studia (force: true).
  if (typeof body.uuid === "string" && isTrackId(body.uuid.trim())) {
    const gate = await studioStationGate(body.uuid.trim(), body.force);
    if (gate) return gate;
  }
  const res = await brokerFetch("/queue/next", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uuid: body.uuid }),
  });
  const data = await res.json().catch(() => ({
    error: "Broker nevrátil odpověď.",
  }));
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
