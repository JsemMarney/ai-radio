import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";
import { UUID_LOOSE_RE } from "@/lib/ids";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** Stav přání posluchače — jen podle id, která mu vrátil server. */
async function handleGET(request: Request) {
  const ids = (new URL(request.url).searchParams.get("ids") ?? "")
    .split(",")
    .filter((id) => UUID_LOOSE_RE.test(id))
    .slice(0, 20);
  if (!ids.length) return Response.json({ requests: [] }, { headers: NO_STORE });
  const res = await brokerFetch(`/requests/status?ids=${ids.join(",")}`);
  const data = await res.json().catch(() => ({ requests: [] }));
  return Response.json(data, { status: res.ok ? 200 : res.status, headers: NO_STORE });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
