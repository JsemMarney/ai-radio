import { readAlertLog } from "@/lib/alerts";
import { listTracks } from "@/lib/library";
import { publicStationList } from "@/lib/station-config";
import { stationMembership } from "@/lib/station-library";
import { getStationsLive } from "@/lib/station-live";
import { isMultiStation, listStations, withStation } from "@/lib/stations";
import { requireStudio } from "@/lib/studio-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Studio: přehled všech stanic (karta „Stanice“ ve Statistikách) — chráněno heslem studia
 * (prefix /api/radio/stats v proxy + requireStudio).
 *
 * U každé stanice: vysílá / nevysílá, posluchači, co hraje, délka fronty, kolik skladeb hraje
 * (v rotaci) z kolika připravených ve sdílené knihovně a poslední upozornění (alerts-log.json).
 * `unassigned` = připravené skladby, které nehraje žádná stanice (žánr nesedí nikam).
 */
async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const [live, tracks] = await Promise.all([getStationsLive(), listTracks().catch(() => [])]);
  const ready = tracks.filter((t) => t.status === "ready");
  const membership = await stationMembership(tracks).catch(() => null);
  const onStations = new Map(ready.map((t) => [t.uuid, membership ? membership.stationsOf(t) : []]));
  const brand = new Map(publicStationList().map((s) => [s.id, s]));
  const stations = await Promise.all(
    listStations().map(async (s) => ({
      id: s.id,
      name: s.name,
      isDefault: s.isDefault,
      genre: s.genre,
      logoUrl: brand.get(s.id)?.logoUrl ?? s.logoUrl,
      accent: s.colors.accent,
      current: brand.get(s.id)?.current === true,
      live: live[s.id] ?? null,
      rotation: membership ? ready.filter((t) => onStations.get(t.uuid)?.includes(s.id)).length : null,
      alerts: (await readAlertLog(s.id)).slice(0, 5),
    })),
  );
  return Response.json(
    {
      multiStation: isMultiStation(),
      libraryReady: ready.length,
      unassigned: membership ? ready.filter((t) => (onStations.get(t.uuid) ?? []).length === 0).length : null,
      stations,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
