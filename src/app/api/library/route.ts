import { publicError } from "@/lib/api-error";
import { requireStudio } from "@/lib/studio-guard";
import { NextResponse } from "next/server";
import { getDownloadsDir, libraryCacheGeneration, listTracks, toStudioTrack } from "@/lib/library";
import { stationMembership } from "@/lib/station-library";
import { currentStationId, isMultiStation, listStations, withStation } from "@/lib/stations";

export const runtime = "nodejs";

/**
 * Správa knihovny ve studiu: celá (sdílená) knihovna — import, mazání a přehled jsou společné.
 * Každá skladba nese, na kterých stanicích hraje (`onStations`), ruční přiřazení (`stations`)
 * a žánr, podle kterého se o stanici rozhodlo.
 */
const RESPONSE_TTL_MS = 3_000;
const responseCache = new Map<string, { at: number; gen: number; body: unknown }>();

async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  try {
    // Krátká cache hotové odpovědi (studio polluje); zápis do knihovny ji zneplatní přes generaci.
    const cacheKey = `${getDownloadsDir()}|${currentStationId()}`;
    const gen = libraryCacheGeneration();
    const cached = responseCache.get(cacheKey);
    if (cached && cached.gen === gen && Date.now() - cached.at < RESPONSE_TTL_MS) {
      return NextResponse.json(cached.body);
    }
    const tracks = await listTracks();
    const membership = await stationMembership(tracks);
    const station = currentStationId();
    const out = tracks.map((t) => {
      const g = membership.genreInfo(t);
      return {
        ...toStudioTrack(t),
        stations: membership.manual(t),
        onStations: membership.stationsOf(t),
        genreTag: g.genre,
        genreSource: g.source,
      };
    });
    const ready = out.filter((t) => t.status === "ready");
    const body = {
      tracks: out,
      count: tracks.length,
      ready: ready.length,
      station,
      multiStation: isMultiStation(),
      stations: listStations().map((s) => ({ id: s.id, name: s.name })),
      /** Připravené skladby, které aktuální stanice hraje. */
      stationReady: ready.filter((t) => t.onStations.includes(station)).length,
    };
    if (libraryCacheGeneration() === gen) responseCache.set(cacheKey, { at: Date.now(), gen, body });
    return NextResponse.json(body);
  } catch (error) {
    return NextResponse.json(
      { error: publicError(error, "Nelze načíst knihovnu.", { context: "[library]" }) },
      { status: 500 },
    );
  }
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
