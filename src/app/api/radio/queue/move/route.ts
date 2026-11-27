import { requireStudio } from "@/lib/studio-guard";
import { brokerFetch } from "@/lib/radio-broker";
import { isTrackId } from "@/lib/library";
import { studioStationGate } from "@/lib/station-library";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";

async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const body = (await request.json().catch(() => ({}))) as { uuid?: unknown; toIndex?: unknown };
  // Rotační fronta drží jen skladby stanice (sdílená knihovna, žánrový filtr) — skladba jiné stanice
  // by z ní při doplnění zase vypadla. Jednorázově ji jde pustit „Jako další“ / „Teď“ s potvrzením.
  if (typeof body.uuid === "string" && isTrackId(body.uuid.trim())) {
    const gate = await studioStationGate(body.uuid.trim(), false);
    if (gate) {
      const data = (await gate.json().catch(() => ({}))) as { error?: string };
      return Response.json(
        { ok: false, error: `${data.error ?? "Skladba na téhle stanici nehraje."} Do fronty ji nejde přidat — použij „Jako další“.` },
        { status: 409 },
      );
    }
  }
  const res = await brokerFetch("/queue/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uuid: body.uuid, toIndex: body.toIndex }),
  });
  const data = await res.json().catch(() => ({
    error: "Broker nevrátil odpověď.",
  }));
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
