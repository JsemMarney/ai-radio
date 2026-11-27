/**
 * Test cache čtení knihovny a indexu duplicit (src/lib/library.ts) — bez sítě a serveru.
 *
 *   npx tsx scripts/test-library-cache.ts      (nebo npm run test:library-cache)
 *
 * Pokrývá: hit (zásah cache nečte disk), vypršení TTL, invalidaci po vlastním zápisu
 * (writeTrackInfo / updateTrackInfo / deleteLibraryTrack), izolaci kopií, správnost
 * findDuplicateTrack (přesná shoda / jiná verze / nenalezeno / jen ready). Exit code 1 při selhání.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const env = process.env as Record<string, string | undefined>;
delete env.STATION_ID;
delete env.STATIONS_FILE;
const tmp = mkdtempSync(path.join(os.tmpdir(), "libcache-test-"));
process.chdir(tmp);

let failed = 0;
let passed = 0;
function check(name: string, cond: boolean): void {
  if (cond) passed++;
  else {
    failed++;
    console.error(`  ✗ ${name}`);
  }
}

async function main() {
  const lib = await import("../src/lib/library");
  let clock = 1_000_000;
  lib.__setLibraryCacheClock(() => clock);

  const ids = [1, 2, 3, 4].map((n) => `0000000${n}-0000-4000-8000-000000000000`);
  const mk = (n: number, over: Record<string, unknown>) => ({
    uuid: ids[n],
    spotifyId: `sp${n}`,
    title: `Song ${n}`,
    artist: `Artist ${n}`,
    album: null,
    year: null,
    releaseDate: null,
    duration: 200,
    thumbnail: null,
    webpageUrl: "",
    sourceTitle: null,
    sourceUrl: null,
    extractor: null,
    audioFile: "track.mp3",
    status: "ready",
    error: null,
    createdAt: new Date(2024, 0, 1 + n).toISOString(),
    updatedAt: new Date(2024, 0, 1 + n).toISOString(),
    ...over,
  }) as import("../src/lib/library").LibraryTrack;
  const seed = (t: import("../src/lib/library").LibraryTrack) => {
    const dir = path.join(lib.getDownloadsDir(), t.uuid);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "info.json"), JSON.stringify(t), "utf8");
    writeFileSync(path.join(dir, "track.mp3"), "x");
  };

  await lib.ensureDownloadsDir();
  seed(mk(0, { title: "Hello", artist: "Adele" }));
  seed(mk(1, { title: "Numb", artist: "Linkin Park" }));
  seed(mk(2, { title: "Pending", artist: "Nobody", status: "downloading" }));

  // hit: zápis přímo na disk (mimo knihovnu) se v rámci TTL neprojeví
  const a = await lib.listTracks();
  check("seznam má 3 skladby", a.length === 3);
  seed(mk(3, { title: "Late", artist: "Direct" }));
  const b = await lib.listTracks();
  check("hit: přímý zápis na disk není vidět v TTL", b.length === 3);
  b[0].title = "MUTATED";
  const b2 = await lib.listTracks();
  check("kopie: mutace výsledku nepoškodí cache", b2.every((t) => t.title !== "MUTATED"));

  // TTL
  clock += lib.LIST_CACHE_TTL_MS + 1;
  const c = await lib.listTracks();
  check("TTL: po vypršení se čte znovu", c.length === 4);

  // invalidace po vlastním zápisu
  await lib.writeTrackInfo(mk(3, { title: "Late", artist: "Direct", status: "failed" }));
  const readyOnly = await lib.listTracks({ readyOnly: true });
  check("writeTrackInfo invaliduje (readyOnly bez failed)", readyOnly.length === 2);
  await lib.updateTrackInfo(ids[2], { status: "ready" });
  const readyOnly2 = await lib.listTracks({ readyOnly: true });
  check("updateTrackInfo invaliduje", readyOnly2.length === 3);

  // duplicity
  const dupExact = await lib.findDuplicateTrack({ id: "sp0", title: "x", artist: "y" });
  check("dup: přesné Spotify ID", dupExact?.sameVersion === true && dupExact.track.uuid === ids[0]);
  const dupSim = await lib.findDuplicateTrack({ id: "other", title: "Hello (Remastered 2015)", artist: "Adele feat. X" });
  check("dup: jiná verze", dupSim?.sameVersion === false && dupSim.track.uuid === ids[0]);
  const dupNone = await lib.findDuplicateTrack({ id: "zzz", title: "Nope", artist: "Nobody Else" });
  check("dup: nenalezeno", dupNone === null);
  const dupFailed = await lib.findDuplicateTrack({ id: "sp3", title: "Late", artist: "Direct" });
  check("dup: failed skladba se nepočítá", dupFailed === null);
  const dupNow = await lib.findDuplicateTrack({ id: "sp2", title: "Pending", artist: "Nobody" });
  check("dup: po updateTrackInfo ready je vidět", dupNow?.track.uuid === ids[2]);

  // dup index: zásah (přímý zápis neviditelný), invalidace po delete, TTL 30 s
  seed(mk(3, { title: "Direct Hit", artist: "Direct", spotifyId: "spD" }));
  check("dup hit: přímý zápis nevidět", (await lib.findDuplicateTrack({ id: "spD", title: "q", artist: "w" })) === null);
  clock += lib.DUP_INDEX_TTL_MS + 1;
  check("dup TTL: po vypršení vidět", (await lib.findDuplicateTrack({ id: "spD", title: "q", artist: "w" }))?.track.uuid === ids[3]);
  await lib.deleteLibraryTrack(ids[3]);
  check("dup: po deleteLibraryTrack zmizí", (await lib.findDuplicateTrack({ id: "spD", title: "q", artist: "w" })) === null);
  check("list: po deleteLibraryTrack zmizí", (await lib.listTracks()).length === 3);

  // vrácená skladba z dup je kopie
  const d1 = await lib.findDuplicateTrack({ id: "sp0", title: "x", artist: "y" });
  if (d1) d1.track.title = "MUT";
  const d2 = await lib.findDuplicateTrack({ id: "sp0", title: "x", artist: "y" });
  check("dup: kopie izolovaná", d2?.track.title === "Hello");

  lib.__setLibraryCacheClock(null);
}

main()
  .catch((e) => {
    failed++;
    console.error(e);
  })
  .finally(() => {
    try {
      process.chdir(os.tmpdir());
      rmSync(tmp, { recursive: true, force: true });
    } catch {}
    console.log(`${passed} OK, ${failed} selhalo`);
    process.exit(failed ? 1 : 0);
  });
