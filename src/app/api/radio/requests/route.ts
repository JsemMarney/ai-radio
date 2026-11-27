import { areSongRequestsEnabled } from "@/lib/song-requests";
import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

async function handleGET(request: Request) {
  if (!areSongRequestsEnabled()) {
    return Response.json({ enabled: false, tracks: [], pending: 0 }, { headers: NO_STORE });
  }

  const url = new URL(request.url);
  const search = (url.searchParams.get("search") ?? "").slice(0, 200);
  // Jen číslo — nic dalšího se do dotazu na broker nepropašuje (?limit=40&x=…).
  const n = Number.parseInt(url.searchParams.get("limit") ?? "40", 10);
  const limit = Number.isFinite(n) ? Math.min(Math.max(n, 1), 200) : 40;
  const res = await brokerFetch(
    `/requests?search=${encodeURIComponent(search)}&limit=${limit}`,
  );

  if (!res.ok) {
    return Response.json({ enabled: true, tracks: [], pending: 0, offline: true }, { headers: NO_STORE });
  }

  return Response.json(await res.json(), { headers: NO_STORE });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
