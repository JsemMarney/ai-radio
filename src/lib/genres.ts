import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { getDataDir, getDownloadsDir } from "@/lib/library";
import { withFileLock } from "@/lib/file-lock";

/**
 * Žánr a energie skladeb (downloads/genres.json) — doplňuje je AI podle interpreta a názvu.
 * Zvlášť od knihovny, ať se engine a web nepřepisují v jednom souboru.
 */

export const GENRES = [
  "pop",
  "český pop",
  "rock",
  "český rock",
  "metal",
  "punk",
  "hip hop",
  "český rap",
  "r&b",
  "techno",
  "house",
  "trance",
  "eurodance",
  "edm",
  "drum and bass",
  "disco",
  "funk",
  "reggae",
  "latino",
  "country",
  "folk",
  "jazz",
  "blues",
  "balada",
  "chill",
  "klasika",
  "šlágr",
] as const;

export type GenreInfo = { genre: string; energy: number };

/**
 * genres.json patří ke knihovně (sdílená knihovna = jeden soubor pro všechny stanice; pro výchozí
 * stanici je to pořád `downloads/genres.json`). Starší soubor v dataDir stanice s vlastním stavem
 * (dřív `stations/<id>/data/genres.json`) se přimíchá při čtení — knihovna má přednost.
 */
function filePath(): string {
  return path.join(getDownloadsDir(), "genres.json");
}

function legacyPath(): string | null {
  const data = path.join(getDataDir(), "genres.json");
  return data === filePath() ? null : data;
}

let cache: Record<string, GenreInfo> | null = null;
/** Pro který soubor (knihovnu) cache platí a s jakou verzí souboru. */
let cacheKey: string | null = null;
let cacheBase: string | null = null;
let cacheCheckedAt = 0;
/** Jiný proces (druhá stanice) mohl soubor mezitím doplnit — znovu zkontrolovat nejdřív po tomhle. */
const RECHECK_MS = 15_000;

async function fileVersion(file: string | null): Promise<string> {
  if (!file) return "-";
  const st = await stat(file).catch(() => null);
  return st ? `${st.mtimeMs}:${st.size}` : "0";
}

async function readJson(file: string | null): Promise<Record<string, GenreInfo>> {
  if (!file) return {};
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, GenreInfo>) : {};
  } catch {
    return {};
  }
}

export async function loadGenres(): Promise<Record<string, GenreInfo>> {
  const file = filePath();
  const legacy = legacyPath();
  const now = Date.now();
  const base = `${file}|${legacy ?? ""}`;
  if (cache && cacheBase === base && now - cacheCheckedAt < RECHECK_MS) return cache;
  const key = `${base}|${await fileVersion(file)}|${await fileVersion(legacy)}`;
  cacheCheckedAt = now;
  cacheBase = base;
  if (cache && cacheKey === key) return cache;
  cache = { ...(await readJson(legacy)), ...(await readJson(file)) };
  cacheKey = key;
  return cache;
}

export function genreOf(uuid: string): GenreInfo | null {
  return cache?.[uuid] ?? null;
}

// Zápisy za sebou — dva souběžné by psaly do stejného .tmp (rozbitý soubor / ENOENT při rename).
let saving: Promise<unknown> = Promise.resolve();

export function saveGenres(add: Record<string, GenreInfo>): Promise<void> {
  const run = saving.then(async () => {
    const file = filePath();
    await mkdir(path.dirname(file), { recursive: true });
    // Zámek mezi procesy + čtení z disku těsně před zápisem: druhá stanice mohla soubor doplnit.
    await withFileLock(
      `${file}.lock`,
      async () => {
        const all = { ...(await readJson(legacyPath())), ...(await readJson(file)), ...add };
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(all), "utf8");
        await rename(tmp, file);
        cache = all;
        cacheKey = null;
        cacheCheckedAt = 0;
      },
      { staleMs: 15_000, waitMs: 8_000, onTimeout: "run" },
    );
  });
  saving = run.catch(() => {});
  return run;
}

/** Prompt pro dávku skladeb → řádky „číslo|žánr|energie 1–5“. */
export function genrePrompt(tracks: { artist: string; title: string }[]): string {
  return (
    `Urči žánr a energii (1 = klidná balada, 5 = nejrychlejší pecka) těchto skladeb. ` +
    `Žánr vyber VŽDY jen z tohoto seznamu: ${GENRES.join(", ")}.\n` +
    `Odpověz jen řádky ve tvaru „číslo|žánr|energie“, nic jiného.\n\n` +
    tracks.map((t, i) => `${i + 1}. ${t.artist} — ${t.title}`).join("\n")
  );
}

export function parseGenreReply(reply: string, count: number): (GenreInfo | null)[] {
  const out: (GenreInfo | null)[] = Array.from({ length: count }, () => null);
  for (const line of reply.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s*[|.)]\s*([^|]+?)\s*\|\s*([1-5])/.exec(line);
    if (!m) continue;
    const i = Number(m[1]) - 1;
    const genre = m[2]!.toLowerCase().trim();
    if (i < 0 || i >= count || !(GENRES as readonly string[]).includes(genre)) continue;
    out[i] = { genre, energy: Number(m[3]) };
  }
  return out;
}
