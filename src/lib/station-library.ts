import { genreOf, loadGenres } from "@/lib/genres";
import {
  getDownloadsDir,
  libraryCacheGeneration,
  listTracks,
  type LibraryTrack,
} from "@/lib/library";
import {
  buildArtistGenreIndex,
  manualStations,
  stationAllows,
  stationsForTrack,
  trackGenreTags,
  type FilterableTrack,
  type GenreSource,
} from "@/lib/station-filter";
import { currentStationId, getStation } from "@/lib/stations";

/**
 * Žánrový filtr stanic nad skutečnou knihovnou: načte genres.json (AI žánry) a sestaví žánr
 * interpretů z celé knihovny, ať se stejné rozhodnutí použije v rotaci, přáních, knihovně i studiu.
 */
export type StationMembership = {
  /** Hraje stanice skladbu? */
  allows: (track: FilterableTrack, stationId?: string) => boolean;
  /** Všechny stanice, kde skladba hraje. */
  stationsOf: (track: FilterableTrack) => string[];
  /** Žánr pro studio a odkud je. */
  genreInfo: (track: FilterableTrack) => { genre: string | null; source: Exclude<GenreSource, "manual"> };
  /** Ruční přiřazení stanic (null = automaticky). */
  manual: (track: FilterableTrack) => string[] | null;
};

/**
 * Studio „Hrát hned“ / „Jako další“ / „Do fronty“: skladba z jiné stanice (žánr / ruční přiřazení)
 * se odmítne s 409 a `needsConfirm: true`; studio se zeptá a pošle znovu s `force: true`
 * (jednorázově — přiřazení skladby se tím nemění). Neznámá skladba → null (rozhodne broker).
 */
const GATE_TTL_MS = 3_000;
const gateCache = new Map<
  string,
  { at: number; gen: number; byUuid: Map<string, LibraryTrack>; membership: StationMembership }
>();

async function gateContext() {
  const key = `${getDownloadsDir()}|${currentStationId()}`;
  const gen = libraryCacheGeneration();
  const hit = gateCache.get(key);
  if (hit && hit.gen === gen && Date.now() - hit.at < GATE_TTL_MS) return hit;
  const all = await listTracks();
  const membership = await stationMembership(all);
  const ctx = { at: Date.now(), gen, byUuid: new Map(all.map((t) => [t.uuid, t])), membership };
  if (libraryCacheGeneration() === gen) gateCache.set(key, ctx);
  return ctx;
}

export async function studioStationGate(uuid: string, force: unknown): Promise<Response | null> {
  if (force === true) return null;
  const { byUuid, membership } = await gateContext();
  const track = byUuid.get(uuid);
  if (!track) return null;
  const station = currentStationId();
  if (membership.allows(track, station)) return null;
  const name = getStation(station)?.name ?? station;
  return Response.json(
    {
      ok: false,
      needsConfirm: true,
      error: `„${track.title}“ na stanici ${name} nehraje (jiný žánr nebo ruční přiřazení).`,
    },
    { status: 409 },
  );
}

export async function stationMembership(tracks: Iterable<LibraryTrack | FilterableTrack>): Promise<StationMembership> {
  await loadGenres();
  const list = [...tracks];
  const ai = (uuid: string) => genreOf(uuid)?.genre ?? null;
  const artistIndex = buildArtistGenreIndex(list, ai);
  const ctxOf = (t: FilterableTrack) => ({ aiGenre: ai(t.uuid), artistIndex });
  return {
    allows: (t, stationId = currentStationId()) => stationAllows(stationId, t, ctxOf(t)),
    stationsOf: (t) => stationsForTrack(t, ctxOf(t)),
    genreInfo: (t) => {
      const g = trackGenreTags(t, ai(t.uuid), artistIndex);
      return { genre: g.tags[0] ?? null, source: g.source };
    },
    manual: (t) => manualStations(t.stations),
  };
}
