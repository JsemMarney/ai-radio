import { publicStationList } from "@/lib/station-config";
import { getStationsLive } from "@/lib/station-live";
import { isMultiStation, withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Veřejný seznam stanic (id, jméno, slogan, logo, žánr, barva, aktuální) pro přepínač.
 *
 *   GET /api/stations?live=1 — navíc `live: { <id>: { onAir, listeners, nowPlaying } }`
 *   (krátká cache v paměti webu, timeout 1,5 s na broadcaster; nedostupná stanice = onAir:false).
 *   Jen víc stanic — s jednou stanicí `live` chybí (přepínač se stejně nezobrazí).
 */
async function handleGET(request: Request) {
  const stations = publicStationList();
  let live: Record<string, { onAir: boolean; listeners: number; nowPlaying: { artist: string; title: string } | null }> | undefined;
  if (isMultiStation() && new URL(request.url).searchParams.get("live") === "1") {
    const all = await getStationsLive();
    live = Object.fromEntries(
      Object.entries(all).map(([id, l]) => [id, { onAir: l.onAir, listeners: l.listeners, nowPlaying: l.nowPlaying }]),
    );
  }
  return Response.json(
    { stations, ...(live ? { live } : {}) },
    { headers: { "Cache-Control": "no-store", Vary: "Cookie" } },
  );
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
