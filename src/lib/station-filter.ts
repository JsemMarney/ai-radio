import { getStation, isValidStationId, listStations, type StationGenreFilter } from "@/lib/stations";

/**
 * Která stanice hraje kterou skladbu ze sdílené knihovny — čisté funkce (bez disku), viz test-stations.ts.
 *
 * Pořadí rozhodnutí pro skladbu a stanici:
 *   1. ruční přiřazení ze studia (info.json → `stations: string[]`) má přednost — hraje jen na
 *      vyjmenovaných stanicích (prázdné pole = nikde); neznámá id se ignorují, a když po nich nic
 *      nezbude z neprázdného pole (stanice zrušena), platí automatika,
 *   2. automaticky podle žánru: žánrový filtr stanice (stations.json → `genres`) nad žánry skladby.
 *
 * Žánry skladby (`trackGenreTags`), od nejspolehlivějšího:
 *   - info.json `genres: string[]` / `genre: string` (ruční nebo z katalogu, když je repo uloží),
 *   - AI žánr z genres.json (doplňuje engine podle interpreta a názvu),
 *   - žánr interpreta z ostatních jeho skladeb v knihovně (`buildArtistGenreIndex`) — nová skladba
 *     rappera tak jde na rapovou stanici hned, ještě než ji AI zařadí.
 */

/** Klíčová slova rapu / hip-hopu (výchozí pro stations.json; porovnání po celých slovech bez diakritiky). */
export const RAP_KEYWORDS = [
  "rap",
  "hip hop",
  "hip-hop",
  "hiphop",
  "trap",
  "drill",
  "boom bap",
  "grime",
  "český rap",
  "slovenský rap",
  "czech rap",
  "slovak rap",
  "cz rap",
  "sk rap",
] as const;

export type GenreSource = "manual" | "info" | "ai" | "artist" | "none";

export type GenreTags = { tags: string[]; source: Exclude<GenreSource, "manual"> };

/** Část skladby, kterou filtr potřebuje (LibraryTrack i katalog). */
export type FilterableTrack = {
  uuid: string;
  artist: string;
  stations?: unknown;
  genres?: unknown;
  genre?: unknown;
};

/** malá písmena, bez diakritiky, jen [a-z0-9] oddělené jednou mezerou. */
export function normalizeGenre(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Obsahuje žánr některé klíčové slovo (celá slova: „rap“ ano v „český rap“, ne v „grape“)? */
export function genreMatches(genre: string, keywords: readonly string[] | undefined): boolean {
  if (!keywords?.length) return false;
  const g = ` ${normalizeGenre(genre)} `;
  if (g.trim() === "") return false;
  return keywords.some((k) => {
    const n = normalizeGenre(k);
    return n !== "" && g.includes(` ${n} `);
  });
}

function stringList(v: unknown): string[] {
  if (typeof v === "string") return v.trim() ? [v.trim().slice(0, 60)] : [];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim().slice(0, 60)).slice(0, 20);
}

/** Primární interpret (bez feat. / & / x) — klíč pro žánr interpreta. */
export function artistKey(artist: string): string {
  const base = normalizeGenre(artist.split(/\s+(?:feat\.?|ft\.?|featuring|with|x|vs\.?)\s+|[,&/]/i)[0] ?? artist);
  return base;
}

/** Žánry ze skladby samotné (info.json) nebo z AI; bez nich prázdné. */
export function ownGenreTags(track: FilterableTrack, aiGenre?: string | null): GenreTags {
  const own = [...stringList(track.genres), ...stringList(track.genre)];
  if (own.length) return { tags: own, source: "info" };
  if (aiGenre && aiGenre.trim()) return { tags: [aiGenre.trim()], source: "ai" };
  return { tags: [], source: "none" };
}

/** Interpret → nejčastější žánr jeho skladeb (jen ze skladeb, které žánr mají). */
export function buildArtistGenreIndex(
  tracks: Iterable<FilterableTrack>,
  aiGenreOf: (uuid: string) => string | null | undefined,
): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const t of tracks) {
    const key = artistKey(t.artist ?? "");
    if (!key) continue;
    const { tags } = ownGenreTags(t, aiGenreOf(t.uuid));
    if (!tags.length) continue;
    const m = counts.get(key) ?? new Map<string, number>();
    for (const tag of tags) m.set(tag, (m.get(tag) ?? 0) + 1);
    counts.set(key, m);
  }
  const out = new Map<string, string>();
  for (const [key, m] of counts) {
    const best = [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    if (best) out.set(key, best[0]);
  }
  return out;
}

/** Žánry skladby včetně záložního žánru interpreta. */
export function trackGenreTags(
  track: FilterableTrack,
  aiGenre?: string | null,
  artistIndex?: Map<string, string>,
): GenreTags {
  const own = ownGenreTags(track, aiGenre);
  if (own.tags.length) return own;
  const fromArtist = artistIndex?.get(artistKey(track.artist ?? ""));
  return fromArtist ? { tags: [fromArtist], source: "artist" } : own;
}

/** Projde skladba žánrovým filtrem stanice? Bez filtru vždy ano. */
export function filterAllowsTags(filter: StationGenreFilter | undefined, tags: readonly string[]): boolean {
  if (!filter) return true;
  const include = filter.include?.length ? filter.include : undefined;
  if (!tags.length) return filter.includeUntagged ?? !include;
  if (filter.exclude?.length && tags.some((t) => genreMatches(t, filter.exclude))) return false;
  if (include) return tags.some((t) => genreMatches(t, include));
  return true;
}

/**
 * Ruční přiřazení stanic z info.json: null = automaticky. Jen platná id ze stations.json;
 * neprázdné pole, ze kterého nic platného nezbude (zrušená stanice), = automaticky.
 */
export function manualStations(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const valid = [...new Set(value.filter((v): v is string => isValidStationId(v)))];
  if (!valid.length && value.length) return null;
  return valid;
}

export type FilterContext = {
  aiGenre?: string | null;
  artistIndex?: Map<string, string>;
};

/** Hraje stanice `stationId` tuhle skladbu? Neznámé / neplatné id stanice → nikdy. */
export function stationAllows(stationId: string, track: FilterableTrack, ctx: FilterContext = {}): boolean {
  const station = getStation(stationId);
  if (!station) return false;
  const manual = manualStations(track.stations);
  if (manual) return manual.includes(station.id);
  if (station.manualOnly) return false; // tematická stanice: jen ručně přiřazené skladby
  return filterAllowsTags(station.genres, trackGenreTags(track, ctx.aiGenre, ctx.artistIndex).tags);
}

/** Na kterých stanicích skladba hraje (pořadí jako ve stations.json). */
export function stationsForTrack(track: FilterableTrack, ctx: FilterContext = {}): string[] {
  return listStations()
    .filter((s) => stationAllows(s.id, track, ctx))
    .map((s) => s.id);
}
