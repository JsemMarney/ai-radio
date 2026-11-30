import { areSongRequestsEnabled } from "@/lib/song-requests";
import { brokerJsonCached } from "@/lib/radio-broker";
import { publicCacheHeaders } from "@/lib/shared-cache";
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
  // Výsledek závisí jen na stanici + hledání + limitu (ne na posluchači) → sdílet 5 s;
  // nové přání cache zahodí (POST /api/radio/request).
  const data = await brokerJsonCached(`/requests?search=${encodeURIComponent(search)}&limit=${limit}`, 5_000);
  if (!data) {
    return Response.json({ enabled: true, tracks: [], pending: 0, offline: true }, { headers: NO_STORE });
  }

  return Response.json(data, { headers: publicCacheHeaders(5, 10) });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
