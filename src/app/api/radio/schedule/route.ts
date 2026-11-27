import { requireStudio } from "@/lib/studio-guard";
import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Plánovač vysílání — seznam akcí v daný čas. */
async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const res = await brokerFetch("/schedule");
  const data = await res.json().catch(() => ({ error: "Broker nevrátil odpověď." }));
  return Response.json(data, { status: res.status });
}

async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const body = await request.json().catch(() => ({}));
  const res = await brokerFetch("/schedule", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: "Broker nevrátil odpověď." }));
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
export const POST = withStation(handlePOST);
