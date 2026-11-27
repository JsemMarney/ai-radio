import { requireStudio } from "@/lib/studio-guard";
import { appendAudit } from "@/lib/audit-log";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { brokerFetch } from "@/lib/radio-broker";
import { getTrack, isTrackId } from "@/lib/library";
import { withStation } from "@/lib/stations";
import { studioStationGate } from "@/lib/station-library";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const body = (await request.json().catch(() => null)) as { uuid?: unknown; force?: unknown } | null;
  const uuid = typeof body?.uuid === "string" ? body.uuid.trim() : "";

  if (!uuid || !isTrackId(uuid)) {
    return Response.json({ error: "Chybí uuid." }, { status: 400 });
  }

  const track = await getTrack(uuid);
  if (!track || track.status !== "ready") {
    return Response.json({ error: "Skladba není připravená." }, { status: 404 });
  }
  // Skladba jiné stanice (sdílená knihovna) jen s výslovným potvrzením ze studia (force: true).
  const gate = await studioStationGate(uuid, body?.force);
  if (gate) return gate;

  const res = await brokerFetch("/play", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uuid }),
  });
  const data = await res.json().catch(() => ({ error: "Broker nevrátil odpověď." }));
  void appendAudit({ action: "play", detail: `${track.title ?? ""} (${uuid}) HTTP ${res.status}`, ip: getBestEffortIp(request) });
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
