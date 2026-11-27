import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { MixAnalysis } from "@/lib/mix-analysis";
import type { TrackHealth } from "@/lib/track-health";
import type { SpotifyTrackMeta } from "@/lib/spotify";
import type { TrackHealthOverride } from "@/lib/types";
import { cleanTitle } from "@/lib/title-style";
import { currentStationId, stationPaths } from "@/lib/stations";
import { withFileLock } from "@/lib/file-lock";
import { UUID_RE } from "./ids";

export type LibraryTrackStatus = "ready" | "failed" | "downloading";

export type LibraryTrack = {
  uuid: string;
  spotifyId: string;
  /** Název v jednotném stylu (title-style.ts) — to vidí všichni spotřebitelé. */
  title: string;
  /** Původní název (Spotify / info.json), jen když se od `title` liší. */
  rawTitle?: string;
  artist: string;
  album: string | null;
  year: string | null;
  releaseDate: string | null;
  /** Délka dle Spotify / katalogu — neprepisovat probem z YouTube. */
  catalogDuration?: number | null;
  duration: number | null;
  thumbnail: string | null;
  webpageUrl: string;
  sourceTitle: string | null;
  sourceUrl: string | null;
  extractor: string | null;
  audioFile: string | null;
  broadcastFile?: string | null;
  /** Sekundy odříznuté z intro ticha (po masteringu). */
  trimStart?: number | null;
  /** Sekundy odříznuté z outro ticha. */
  trimEnd?: number | null;
  /** Délka po masteringu — používá DJ loop. */
  playDuration?: number | null;
  processedAt?: string | null;
  /** Hlasitost a body pro mix (počítá engine, cache). */
  mixAnalysis?: MixAnalysis | null;
  /** Kontrola zdraví souboru (klipování, ticho, zkrácení, hlasitost) — viz track-health.ts. */
  health?: TrackHealth | null;
  /** Ruční povolení ze studia: hraje i přes vážný problém zdraví (vratné; nová kontrola ho zruší). */
  healthOverride?: TrackHealthOverride | null;
  /**
   * Ruční přiřazení ke stanicím ze studia (sdílená knihovna). Chybí = automaticky podle žánru
   * (station-filter.ts); pole má přednost (prázdné = nehraje nikde).
   */
  stations?: string[] | null;
  /** Žánry skladby z katalogu / ruční (volitelné; mají přednost před AI žánrem z genres.json). */
  genres?: string[] | null;
  status: LibraryTrackStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

const AUDIO_EXTS = [".mp3", ".m4a", ".opus", ".webm", ".ogg", ".wav", ".mp4"];

/** Pre-renderovaný soubor pro broadcast — bez runtime filtrů. */
export const BROADCAST_FILENAME = "track.broadcast.mp3";

/**
 * Knihovna (složky skladeb) aktuální stanice — viz stations.ts. Výchozí stanice = `downloads/`;
 * stanice se sdílenou knihovnou (`library: "shared"`) míří na stejnou složku.
 * Id stanice nikdy nepochází přímo z požadavku: jen z whitelistu stations.json.
 */
export function getDownloadsDir(): string {
  return stationPaths(currentStationId()).libraryDir;
}

/** Soubor pronájmu společné práce nad knihovnou (`.lease-<jméno>.json` v kořeni knihovny). */
export function libraryLeasePath(name: string): string {
  if (!/^[a-z0-9-]{1,32}$/.test(name)) throw new Error("Neplatné jméno pronájmu.");
  return path.join(getDownloadsDir(), `.lease-${name}.json`);
}

/** Stavové soubory aktuální stanice (fronta, statistiky, přání, ai-dj…). Výchozí stanice = `downloads/`. */
export function getDataDir(): string {
  return stationPaths(currentStationId()).dataDir;
}

/** ID skladby je vždy UUID — nic jiného nesmí skončit v cestě na disku. */
export function isTrackId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function getTrackDir(uuid: string): string {
  if (!isTrackId(uuid)) throw new Error("Neplatné ID skladby.");
  return path.join(getDownloadsDir(), uuid);
}

export function getInfoPath(uuid: string): string {
  return path.join(getTrackDir(uuid), "info.json");
}

export async function ensureDownloadsDir(): Promise<string> {
  const dir = getDownloadsDir();
  await mkdir(dir, { recursive: true });
  const data = getDataDir();
  if (data !== dir) await mkdir(data, { recursive: true });
  await mkdir(path.join(data, "jobs"), { recursive: true });
  return dir;
}

export async function findBroadcastInDir(dir: string): Promise<string | null> {
  const broadcast = path.join(dir, BROADCAST_FILENAME);
  if (existsSync(broadcast)) return broadcast;
  return null;
}

export async function resolveBroadcastPath(uuid: string): Promise<string | null> {
  const dir = getTrackDir(uuid);
  const broadcast = await findBroadcastInDir(dir);
  if (broadcast) return broadcast;
  return resolveAudioPath(uuid);
}

const AUDIO_PRIORITY = [
  "track.mp3",
  "track.m4a",
  "track.opus",
  "track.webm",
  "track.ogg",
  "track.wav",
];

export async function findAudioInDir(dir: string): Promise<string | null> {
  // Jeden asynchronní readdir místo až 6× existsSync — listTracks to volá pro celou
  // knihovnu a synchronní stat blokuje smyčku událostí (vysílač mixuje zvuk).
  try {
    const files = await readdir(dir);
    const names = new Set(files);
    // Windows: existsSync byl bez ohledu na velikost písmen — zachovat.
    const lower = new Map(files.map((f) => [f.toLowerCase(), f]));
    for (const name of AUDIO_PRIORITY) {
      if (names.has(name)) return path.join(dir, name);
      const ci = lower.get(name);
      if (ci) return path.join(dir, ci);
    }
    const match = files.find(
      (f) =>
        f.startsWith("track.") &&
        AUDIO_EXTS.includes(path.extname(f).toLowerCase()),
    );
    return match ? path.join(dir, match) : null;
  } catch {
    return null;
  }
}

/** Jednotný styl názvu při čtení (soubor na disku se nepřepisuje, původní název zůstane v rawTitle). */
function applyTitleStyle(info: LibraryTrack): LibraryTrack {
  if (typeof info.title !== "string") return info;
  const clean = cleanTitle(info.title);
  if (clean !== info.title) {
    info.rawTitle ??= info.title;
    info.title = clean;
  }
  return info;
}

export async function readTrackInfo(uuid: string): Promise<LibraryTrack | null> {
  try {
    const raw = await readFile(getInfoPath(uuid), "utf8");
    return applyTitleStyle(JSON.parse(raw) as LibraryTrack);
  } catch {
    return null;
  }
}

export async function writeTrackInfo(track: LibraryTrack): Promise<void> {
  const dir = getTrackDir(track.uuid);
  await mkdir(dir, { recursive: true });
  const file = getInfoPath(track.uuid);
  // Stejný zámek jako updateTrackInfo — celý zápis se nepromíchá se změnou z jiného procesu.
  await withFileLock(`${file}.lock`, () => writeInfoAtomic(file, track), {
    staleMs: 15_000,
    waitMs: 8_000,
    onTimeout: "run",
  }).finally(invalidateLibraryCache);
}

/**
 * Změna info.json bez ztráty cizích polí: zámek mezi procesy (dva broadcastery + web nad sdílenou
 * knihovnou), čtení syrového souboru těsně před zápisem, sloučení jen změněných polí, atomický zápis.
 * `patch` může být funkce nad aktuálním stavem (null = nic neměnit). Skladba neexistuje → null.
 */
export async function updateTrackInfo(
  uuid: string,
  patch: Partial<LibraryTrack> | ((current: LibraryTrack) => Partial<LibraryTrack> | null),
): Promise<LibraryTrack | null> {
  const file = getInfoPath(uuid);
  // Smazaná skladba: nezakládat znovu její složku (zámek by ji vytvořil).
  if (!existsSync(file)) return null;
  const out = await withFileLock(
    `${file}.lock`,
    async () => {
      let current: LibraryTrack;
      try {
        current = JSON.parse(await readFile(file, "utf8")) as LibraryTrack;
      } catch {
        return null;
      }
      const change = typeof patch === "function" ? patch(current) : patch;
      if (!change) return current;
      const next = { ...current, ...change, uuid: current.uuid } as LibraryTrack;
      // undefined = pole odebrat (JSON.stringify ho vynechá).
      await writeInfoAtomic(file, next);
      return next;
    },
    { staleMs: 15_000, waitMs: 8_000, onTimeout: "run" },
  ).finally(invalidateLibraryCache);
  return out ?? null;
}

async function writeInfoAtomic(file: string, track: LibraryTrack): Promise<void> {
  // Atomicky (tmp + rename): pád uprostřed zápisu nesmí nechat rozbitý info.json —
  // readTrackInfo by pak vrátil null a skladba by z knihovny „zmizela“.
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(track, null, 2), "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, file);
      break;
    } catch (err) {
      // Windows: cíl může mít chvilku otevřený jiný proces (čtení) → zkusit znovu.
      if (attempt >= 5) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
}

/**
 * Krátká paměťová cache čtení knihovny (listTracks) a index duplicit. Klíč = složka knihovny
 * (per stanice / sdílená). Vlastní zápis (writeTrackInfo / updateTrackInfo / deleteLibraryTrack)
 * zvýší generaci a cache zahodí; zápis z jiného procesu se projeví nejpozději po TTL.
 * Stav je na globalThis — Next může modul načíst víckrát (route bundly).
 */
export const LIST_CACHE_TTL_MS = 3_000;
export const DUP_INDEX_TTL_MS = 30_000;

type DupIndex = {
  at: number;
  gen: number;
  bySpotify: Map<string, LibraryTrack>;
  byKey: Map<string, LibraryTrack>;
};
type LibCacheState = {
  gen: number;
  now: () => number;
  lists: Map<string, { at: number; gen: number; tracks: LibraryTrack[] }>;
  dups: Map<string, DupIndex>;
};
const LIB_CACHE_SYM = Symbol.for("ai-radio.libraryCache");
function libCache(): LibCacheState {
  const g = globalThis as unknown as Record<symbol, LibCacheState | undefined>;
  return (g[LIB_CACHE_SYM] ??= { gen: 0, now: () => Date.now(), lists: new Map(), dups: new Map() });
}

/** Zahodí cache čtení knihovny (volat po každém zápisu do knihovny). */
export function invalidateLibraryCache(): void {
  const c = libCache();
  c.gen++;
  c.lists.clear();
  c.dups.clear();
}

/** Generace cache — mění se s každým zápisem; pro navazující cache (studio gate, /api/library). */
export function libraryCacheGeneration(): number {
  return libCache().gen;
}

/** Jen pro testy: vlastní hodiny cache. */
export function __setLibraryCacheClock(fn: (() => number) | null): void {
  libCache().now = fn ?? (() => Date.now());
}

const cloneTracks = (tracks: LibraryTrack[]): LibraryTrack[] => tracks.map((t) => ({ ...t }));

export async function listTracks(options?: {
  readyOnly?: boolean;
}): Promise<LibraryTrack[]> {
  const c = libCache();
  const key = `${getDownloadsDir()}|${options?.readyOnly ? 1 : 0}`;
  const hit = c.lists.get(key);
  if (hit && hit.gen === c.gen && c.now() - hit.at < LIST_CACHE_TTL_MS) return cloneTracks(hit.tracks);
  const gen = c.gen;
  const tracks = await listTracksUncached(options);
  // Zápis během čtení → výsledek může být zastaralý, necachovat.
  if (gen === c.gen) c.lists.set(key, { at: c.now(), gen, tracks: cloneTracks(tracks) });
  return tracks;
}

async function listTracksUncached(options?: {
  readyOnly?: boolean;
}): Promise<LibraryTrack[]> {
  await ensureDownloadsDir();
  const root = getDownloadsDir();
  const entries = await readdir(root, { withFileTypes: true });
  const names = entries
    .filter((e) => e.isDirectory() && e.name !== "jobs")
    .map((e) => e.name);

  const loadOne = async (name: string): Promise<LibraryTrack | null> => {
    const info = await readTrackInfo(name);
    if (!info) return null;
    if (options?.readyOnly && info.status !== "ready") return null;

    const audio = await findAudioInDir(getTrackDir(name));
    if (audio && info.audioFile !== path.basename(audio)) {
      info.audioFile = path.basename(audio);
    }
    if (options?.readyOnly && !audio) return null;
    return info;
  };

  // Po dávkách souběžně (ne 500× za sebou); pořadí zůstává stejné jako v readdir.
  const tracks: LibraryTrack[] = [];
  const BATCH = 32;
  for (let i = 0; i < names.length; i += BATCH) {
    const loaded = await Promise.all(names.slice(i, i + BATCH).map(loadOne));
    for (const t of loaded) if (t) tracks.push(t);
  }

  tracks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return dedupeBySpotifyId(tracks);
}

/** Jedna skladba na Spotify ID — nejlepší kopie (ready, delší audio). */
export function dedupeBySpotifyId(tracks: LibraryTrack[]): LibraryTrack[] {
  const byKey = new Map<string, LibraryTrack>();

  const score = (t: LibraryTrack): number => {
    let s = 0;
    if (t.status === "ready") s += 1000;
    s += t.playDuration ?? t.duration ?? 0;
    return s;
  };

  for (const track of tracks) {
    const key = track.spotifyId || track.uuid;
    const existing = byKey.get(key);
    if (!existing || score(track) > score(existing)) {
      byKey.set(key, track);
    }
  }

  return [...byKey.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listTracksWithAudio(options?: {
  readyOnly?: boolean;
}): Promise<LibraryTrack[]> {
  // listTracks s readyOnly už skladby bez audia vyřadil (findAudioInDir) — druhý průchod
  // po disku by jen zopakoval stejné kontroly pro celou knihovnu.
  return listTracks(options);
}

/**
 * Přívěsky, které nemění skladbu (remaster, radio edit, feat. …).
 * Remixy, živáky a covery jsou jiné nahrávky — ty se nesjednocují.
 */
const SAME_SONG_SUFFIX =
  /\b(remaster(ed)?|radio edit|single version|album version|original mix|original version|(7|12)\s?("|”|inch|in)?\s?mix|club mix|extended (mix|version)|radio (mix|version)|short (mix|version)|explicit|clean|mono|stereo|bonus track|deluxe|soundtrack|from ".*")\b/i;

function stripVersionInfo(title: string): string {
  return title
    .replace(/[([]([^)\]]*)[)\]]/g, (whole, inner: string) =>
      SAME_SONG_SUFFIX.test(inner) || /^\s*(feat|ft|with)\b/i.test(inner) ? " " : whole,
    )
    .replace(/\s[-–]\s(.*)$/, (whole, tail: string) => (SAME_SONG_SUFFIX.test(tail) ? " " : whole));
}

function normalizeKeyPart(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Klíč „stejné skladby“: hlavní interpret + název bez verzí. */
export function trackMatchKey(title: string, artist: string): string {
  const primary = artist.split(/,|&|\sfeat\.?\s|\sft\.?\s|\sx\s/i)[0] ?? artist;
  return `${normalizeKeyPart(primary)}|${normalizeKeyPart(stripVersionInfo(cleanTitle(title)))}`;
}

/** Je skladba už v knihovně? Stejné Spotify ID, nebo stejná skladba v jiné verzi. */
export async function findDuplicateTrack(meta: {
  id: string;
  title: string;
  artist: string;
}): Promise<{ track: LibraryTrack; sameVersion: boolean } | null> {
  const idx = await getDupIndex();
  const exact = idx.bySpotify.get(meta.id);
  if (exact) return { track: { ...exact }, sameVersion: true };
  const similar = idx.byKey.get(trackMatchKey(meta.title, meta.artist));
  return similar ? { track: { ...similar }, sameVersion: false } : null;
}

/** Index ready skladeb: Spotify ID a normalizovaný klíč → první skladba v pořadí listTracks (jako dřívější find). */
async function getDupIndex(): Promise<DupIndex> {
  const c = libCache();
  const key = getDownloadsDir();
  const hit = c.dups.get(key);
  if (hit && hit.gen === c.gen && c.now() - hit.at < DUP_INDEX_TTL_MS) return hit;
  const gen = c.gen;
  const tracks = (await listTracks()).filter((t) => t.status === "ready");
  const bySpotify = new Map<string, LibraryTrack>();
  const byKey = new Map<string, LibraryTrack>();
  for (const t of tracks) {
    if (!bySpotify.has(t.spotifyId)) bySpotify.set(t.spotifyId, t);
    const k = trackMatchKey(t.title, t.artist);
    if (!byKey.has(k)) byKey.set(k, t);
  }
  const idx: DupIndex = { at: c.now(), gen, bySpotify, byKey };
  if (gen === c.gen) c.dups.set(key, idx);
  return idx;
}

export async function findBySpotifyId(
  spotifyId: string,
): Promise<LibraryTrack | null> {
  const tracks = await listTracks();
  return (
    tracks.find((t) => t.spotifyId === spotifyId && t.status === "ready") ??
    null
  );
}

export async function getTrack(uuid: string): Promise<LibraryTrack | null> {
  const info = await readTrackInfo(uuid);
  if (!info) return null;
  const audio = await findAudioInDir(getTrackDir(uuid));
  if (audio) info.audioFile = path.basename(audio);
  return info;
}

export function toPublicTrack(track: LibraryTrack) {
  return {
    ...track,
    sourceUrl: null,
    downloadUrl: null,
  };
}

export function toStudioTrack(track: LibraryTrack) {
  return {
    ...track,
    downloadUrl:
      track.status === "ready" && track.audioFile
        ? `/api/audio/${track.uuid}`
        : null,
  };
}

export function createTrackRecord(
  meta: SpotifyTrackMeta,
  uuid = randomUUID(),
): LibraryTrack {
  const now = new Date().toISOString();
  return {
    uuid,
    spotifyId: meta.id,
    title: cleanTitle(meta.title),
    ...(cleanTitle(meta.title) !== meta.title ? { rawTitle: meta.title } : {}),
    artist: meta.artist,
    album: meta.album,
    year: meta.year,
    releaseDate: meta.releaseDate,
    catalogDuration: meta.duration,
    duration: meta.duration,
    thumbnail: meta.thumbnail,
    webpageUrl: meta.webpageUrl,
    sourceTitle: null,
    sourceUrl: null,
    extractor: null,
    audioFile: null,
    status: "downloading",
    error: null,
    createdAt: now,
    updatedAt: now,
  };
}

export async function resolveAudioPath(uuid: string): Promise<string | null> {
  const dir = getTrackDir(uuid);
  try {
    await access(dir);
  } catch {
    return null;
  }

  return findAudioInDir(dir);
}

async function rmTrackDir(dir: string, retries = 6): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code =
        err instanceof Error && "code" in err
          ? String((err as NodeJS.ErrnoException).code)
          : "";
      if (code === "ENOENT") return;
      lastError = err;
      if (attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

/** Smaže skladbu z disku (s retry — Windows drží soubor otevřený při streamu). */
export async function deleteLibraryTrack(uuid: string): Promise<void> {
  const track = await getTrack(uuid);
  if (!track) {
    throw new Error("Skladba nenalezena.");
  }

  const dir = getTrackDir(uuid);
  try {
    await access(dir);
  } catch {
    return;
  }

  try {
    await rmTrackDir(dir);
  } finally {
    invalidateLibraryCache();
  }
}
