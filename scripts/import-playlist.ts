/**
 * Dávkový import playlistu z textového souboru do lokální knihovny (downloads/) — stejné zpracování
 * jako import ze studia (importSpotifyTrack: YT Music/YouTube → master → info.json ready).
 *
 * Spuštění: npx tsx scripts/import-playlist.ts <soubor> [--limit N] [--dry-run] [--station northstar]
 * Řádek: `Interpret - Název`, nebo `?? Název` (jen podle názvu); `#` komentář, prázdné řádky se ignorují.
 * Skladby se stahují sekvenčně (1 naráz). Každé importované/existující skladbě se do info.json
 * zapíše stations ["miss", <stanice>] (id rovnou do JSON, bez registru stanic).
 */
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SpotifyTrackMeta } from "../src/lib/spotify";

export type Wanted = { raw: string; artist: string | null; title: string };

/** Řádek souboru → hledaná skladba (null = přeskočit; chybná syntaxe vrací { error }). */
export function parseLine(line: string): Wanted | { error: string } | null {
  const t = line.replace(/^﻿/, "").trim();
  if (!t || t.startsWith("#")) return null;
  if (t.startsWith("??")) {
    const title = t.slice(2).trim();
    return title ? { raw: t, artist: null, title } : { error: `prázdný název: ${t}` };
  }
  const i = t.indexOf(" - ");
  if (i <= 0) return { error: `očekávám „Interpret - Název“: ${t}` };
  const artist = t.slice(0, i).trim();
  const title = t.slice(i + 3).trim();
  return artist && title ? { raw: t, artist, title } : { error: `chybí interpret nebo název: ${t}` };
}

export function parseFile(text: string): { wanted: Wanted[]; errors: string[] } {
  const wanted: Wanted[] = [];
  const errors: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const p = parseLine(line);
    if (!p) continue;
    if ("error" in p) errors.push(p.error);
    else wanted.push(p);
  }
  return { wanted, errors };
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/in['’](?=\s|$)/g, "ing") // Comin' = Coming
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const normArtist = (s: string) => norm(s).replace(/^the /, "");

/** Dovětek verze („- Remastered 2011“, „(Single Version)“) se při porovnání názvu zahodí. */
const VERSION_RE = /remaster|version|radio edit|single|mono|stereo|\b(19|20)\d\d\b/i;
function stripVersion(title: string): string {
  return title
    .replace(/[([]([^)\]]*)[)\]]/g, (w, inner: string) => (VERSION_RE.test(inner) ? " " : w))
    .replace(/\s[-–]\s(.*)$/, (w, tail: string) => (VERSION_RE.test(tail) ? " " : w));
}

/** Nežádoucí verze (karaoke, cover, remix, zrychlené…) — penalizace, ledaže je slovo i v hledaném názvu. */
const BAD_TITLE =
  /karaoke|cover|remix|sped up|speed up|slowed|nightcore|instrumental|tribute|8d |8 bit|lo fi|lofi|reverb|made famous|originally|in the style|lullaby|piano version|acoustic|\blive\b|\bdemo\b/;
const BAD_ALBUM = /karaoke|tribute|cover|sped up|nightcore|lullaby|made famous|party tyme|hits of/;
/** Novodobé orchestrální / klavírní předělávky a duety místo originálu — penalizace, ledaže je slovo i v hledaném řádku. */
const BAD_RERECORD = /royal philharmonic|london symphony|relaxing|lang lang|piano|chalet|natalie cole/;

/** Skóre kandidáta vůči hledané skladbě (< 50 = nevyhovuje). */
export function scoreCandidate(w: Wanted, c: SpotifyTrackMeta): number {
  const wt = norm(w.title);
  const ct = norm(stripVersion(c.title));
  let score: number;
  if (ct === wt) score = 100;
  else if (ct.startsWith(wt + " ") || wt.startsWith(ct + " ")) score = 70;
  else if (` ${ct} `.includes(` ${wt} `)) score = 55;
  else return 0;

  if (w.artist) {
    const wa = normArtist(w.artist);
    const names = c.artist.split(/,\s*/).map(normArtist);
    if (!names.some((n) => n === wa || n.includes(wa) || wa.includes(n))) return 0;
    if (names[0] === wa) score += 10;
    score -= names.length - 1; // duety/hosté až po sólové verzi
  }
  if (BAD_TITLE.test(norm(c.title)) && !BAD_TITLE.test(wt)) score -= 60;
  if (c.album && BAD_ALBUM.test(norm(c.album)) && !BAD_ALBUM.test(wt)) score -= 60;
  if (BAD_RERECORD.test(norm(`${c.artist} ${c.album ?? ""}`)) && !BAD_RERECORD.test(wt) && !BAD_RERECORD.test(norm(w.artist ?? ""))) score -= 40;
  return score;
}

/** Nejlepší shoda; při shodě skóre vyhrává dřívější výsledek (pořadí relevance Spotify). */
export function pickBest(w: Wanted, candidates: SpotifyTrackMeta[]): SpotifyTrackMeta | null {
  let best: SpotifyTrackMeta | null = null;
  let bestScore = 49;
  for (const c of candidates) {
    const s = scoreCandidate(w, c);
    if (s > bestScore) {
      best = c;
      bestScore = s;
    }
  }
  return best;
}

export function mergeStations(existing: string[] | null | undefined, station: string): string[] {
  return [...new Set([...(existing ?? []), "miss", station])];
}

// ---------------------------------------------------------------- běh (jen při přímém spuštění)

type Row = { line: string; status: "hotovo" | "už bylo" | "nenalezeno" | "chyba" | "dry-run"; detail: string };

// shortcut: po timeoutu stažení na pozadí dobíhá (nejde ho zrušit) — při opakovaných timeoutech skript ukonči.
const IMPORT_TIMEOUT_MS = 15 * 60_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout;
  const timeout = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new Error(`${what}: timeout ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const dryRun = args.includes("--dry-run");
  const limit = opt("--limit") ? Number(opt("--limit")) : Infinity;
  const station = opt("--station") ?? "northstar";
  const valueIdx = new Set(["--limit", "--station"].filter((n) => args.includes(n)).map((n) => args.indexOf(n) + 1));
  const file = args.find((a, i) => !a.startsWith("--") && !valueIdx.has(i));
  if (!file || !/^[a-z0-9-]{1,24}$/.test(station) || !(limit > 0)) {
    console.error("Použití: npx tsx scripts/import-playlist.ts <soubor> [--limit N] [--dry-run] [--station northstar]");
    process.exit(2);
  }

  const { loadEnvFiles } = await import("../src/lib/load-env");
  loadEnvFiles();
  // Dynamické importy až po načtení .env (spotify/ytdlp čtou proměnné prostředí).
  const { searchSpotifyTracks, SpotifySearchBusyError } = await import("../src/lib/spotify");
  const { importSpotifyTrack } = await import("../src/lib/ytdlp");
  const { ensureDownloadsDir, findDuplicateTrack, updateTrackInfo } = await import("../src/lib/library");

  const { wanted, errors } = parseFile(readFileSync(file, "utf8"));
  for (const e of errors) console.warn(`[import-playlist] přeskakuji řádek: ${e}`);
  const todo = wanted.slice(0, limit);
  await ensureDownloadsDir();

  const rows: Row[] = [];
  const addStation = (uuid: string) =>
    updateTrackInfo(uuid, (cur) => ({ stations: mergeStations(cur.stations, station) }));

  for (const [n, w] of todo.entries()) {
    const tag = `[${n + 1}/${todo.length}]`;
    const push = (status: Row["status"], detail: string) => {
      rows.push({ line: w.raw, status, detail });
      console.log(`${tag} ${status.toUpperCase()}  ${w.raw}  ${detail}`);
    };
    try {
      const query = w.artist ? `${w.artist} ${w.title}` : w.title;
      let found: SpotifyTrackMeta[];
      try {
        found = await searchSpotifyTracks(query, 10);
      } catch (e) {
        if (!(e instanceof SpotifySearchBusyError)) throw e;
        console.log(`${tag} Spotify je přetížený, čekám ${e.retryAfterSec} s…`);
        await new Promise((r) => setTimeout(r, (e.retryAfterSec + 1) * 1000));
        found = await searchSpotifyTracks(query, 10);
      }
      const meta = pickBest(w, found);
      if (!meta) {
        push("nenalezeno", `Spotify: ${found.length} výsledků, žádný nevyhovuje`);
        continue;
      }
      const picked = `${meta.artist} - ${meta.title} (${meta.album ?? "?"}, ${meta.year ?? "?"}, ${Math.round(meta.duration ?? 0)} s)`;
      if (dryRun) {
        push("dry-run", picked);
        continue;
      }
      const dup = await findDuplicateTrack(meta);
      if (dup) {
        await addStation(dup.track.uuid);
        push("už bylo", `${dup.track.uuid} · stanice doplněny`);
        continue;
      }
      const track = await withTimeout(
        importSpotifyTrack(meta, (p) => {
          if (p.detail) console.log(`${tag}   ${p.detail}`);
        }),
        IMPORT_TIMEOUT_MS,
        "import",
      );
      await addStation(track.uuid);
      push("hotovo", `${track.uuid} · ${picked}`);
    } catch (e) {
      push("chyba", (e instanceof Error ? e.message : String(e)).slice(0, 300));
    }
  }

  const count = (s: Row["status"]) => rows.filter((r) => r.status === s).length;
  const summary = `hotovo ${count("hotovo")} / už bylo ${count("už bylo")} / nenalezeno ${count("nenalezeno")} / chyba ${count("chyba")}${dryRun ? ` / dry-run ${count("dry-run")}` : ""}`;
  const report = [
    summary,
    "",
    ...rows.map((r) => `${r.status.padEnd(10)} | ${r.line} | ${r.detail}`),
    ...errors.map((e) => `chybný řádek | ${e}`),
  ].join("\n");
  console.log(`\n${report}`);
  const out = path.join(os.tmpdir(), `import-playlist-report-${Date.now()}.txt`);
  writeFileSync(out, report + "\n", "utf8");
  console.log(`\nReport: ${out}`);
}

// Při importu z testu se main nespouští.
if (/[\\/]import-playlist\.ts$/.test(process.argv[1] ?? "")) {
  main().then(
    () => process.exit(0),
    (e) => {
      console.error("[import-playlist] fatální chyba:", e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
