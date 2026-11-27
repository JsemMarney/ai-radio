/**
 * Test úklidové vlny F: sdílené ID regexy, parita pravidel stanic (station-runner.js vs
 * src/lib/stations.ts), úklid _preview a failed skladeb. Jen tmp složky, bez sítě.
 * Spuštění: npx tsx scripts/test-cleanup-wave-f.ts   (npm run test:cleanup-f)
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { UUID_LOOSE_RE, UUID_RE, UUID_STRICT_RE } from "../src/lib/ids";
import {
  FAILED_MAX_AGE_MS,
  isPruneDue,
  isPruneFailedEnabled,
  pruneFailedTracks,
  prunePreviewDir,
  selectPreviewsToDelete,
  shouldPruneFailedTrack,
} from "../src/lib/prune";
import { STATION_ID_RE, listStations, reloadStations } from "../src/lib/stations";

let failed = 0;
function check(name: string, ok: boolean): void {
  if (!ok) failed += 1;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}`);
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "cleanup-f-"));
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

async function main(): Promise<void> {
  // ── ID regexy ──
  const U = "123e4567-e89b-12d3-a456-426614174000";
  check("UUID_RE: platné + velká písmena", UUID_RE.test(U) && UUID_RE.test(U.toUpperCase()));
  check("UUID_RE: odmítne traversal / krátké", !UUID_RE.test("../x") && !UUID_RE.test(U.slice(1)) && !UUID_RE.test(U + "x"));
  check("UUID_RE: nestriktní verze (v0 projde)", UUID_RE.test("123e4567-e89b-02d3-0456-426614174000"));
  check(
    "UUID_STRICT_RE: v1–5 a varianta 8/9/a/b",
    UUID_STRICT_RE.test(U) && !UUID_STRICT_RE.test("123e4567-e89b-02d3-a456-426614174000") && !UUID_STRICT_RE.test("123e4567-e89b-12d3-0456-426614174000"),
  );
  check(
    "UUID_LOOSE_RE: 36 znaků [0-9a-f-]",
    UUID_LOOSE_RE.test(U) && UUID_LOOSE_RE.test("-".repeat(36)) && !UUID_LOOSE_RE.test("g".repeat(36)) && !UUID_LOOSE_RE.test(U + "a"),
  );

  // ── parita station-runner.js ↔ stations.ts ──
  const runner = createRequire(__filename)("../deploy/pterodactyl/station-runner.js") as {
    STATION_ID_RE: RegExp;
    loadStations: (root: string, env: Record<string, string | undefined>) => { id: string | null; port: number; dataDir: string }[];
  };
  check("parita: STATION_ID_RE shodný", runner.STATION_ID_RE.source === STATION_ID_RE.source && runner.STATION_ID_RE.flags === STATION_ID_RE.flags);
  const miss = { id: "miss", name: "Miss", default: true, library: "shared" };
  const barz = { id: "barz", name: "Barz", library: "shared", streamPort: 8790 };
  const cases: Record<string, unknown[]> = {
    "dvě platné": [miss, barz],
    "vadné id": [miss, { ...barz, id: "../barz" }],
    "velká písmena v id": [miss, { ...barz, id: "BARZ" }],
    "id 25 znaků": [miss, { ...barz, id: "a".repeat(25) }],
    "kolize portu": [miss, { ...barz, streamPort: 8788 }],
    "traversal dataDir": [miss, { ...barz, dataDir: "../x" }],
    "absolutní dataDir": [miss, { ...barz, dataDir: "/etc" }],
    "duplicitní id": [miss, barz, { ...barz, streamPort: 8791 }],
    "vlastní knihovna": [miss, { id: "rock", streamPort: 8792, libraryDir: "stations/rock/lib", dataDir: "stations/rock/data" }],
  };
  const saveEnv = { f: process.env.STATIONS_FILE, p: process.env.RADIO_STREAM_PORT, s: process.env.STATION_ID };
  delete process.env.RADIO_STREAM_PORT;
  delete process.env.STATION_ID;
  const origErr = console.error;
  console.error = () => {};
  try {
    for (const [name, list] of Object.entries(cases)) {
      const file = path.join(tmp, "stations.json");
      writeFileSync(file, JSON.stringify(list));
      process.env.STATIONS_FILE = file;
      reloadStations();
      const ts = listStations().map((s) => `${s.id}:${s.streamPort}:${s.dataDirRel}`);
      const js = runner.loadStations(tmp, { STATIONS_FILE: file }).map((s) => `${s.id ?? "miss"}:${s.port}:${s.dataDir}`);
      console.log(`    ${name}: ts=${ts.join(",")} js=${js.join(",")}`);
      check(`parita: ${name} (${ts.length} stanic)`, JSON.stringify(ts) === JSON.stringify(js));
    }
  } finally {
    console.error = origErr;
    if (saveEnv.f === undefined) delete process.env.STATIONS_FILE;
    else process.env.STATIONS_FILE = saveEnv.f;
    if (saveEnv.p !== undefined) process.env.RADIO_STREAM_PORT = saveEnv.p;
    if (saveEnv.s !== undefined) process.env.STATION_ID = saveEnv.s;
    reloadStations();
  }

  // ── _preview: čistá funkce ──
  const now = 10 * DAY;
  const pn = (i: number) => `${String(i).padStart(8, "0")}-0000-0000-0000-000000000000.mp3`;
  const f = (i: number, ageMs: number, size = 1000) => ({ name: pn(i), mtimeMs: now - ageMs, size });
  const sel = selectPreviewsToDelete([f(1, 25 * HOUR), f(2, 2 * HOUR), f(3, 5 * MIN), f(4, 30 * HOUR)], now);
  check("preview: starší než 24 h pryč, ostatní zůstanou", sel.length === 2 && sel.includes(pn(1)) && sel.includes(pn(4)));
  check("preview: mladší než 10 min se nemaže ani při překročení limitu", selectPreviewsToDelete([f(1, 2 * MIN), f(2, 3 * MIN)], now, { maxFiles: 0 }).length === 0);
  const over = selectPreviewsToDelete([f(1, 5 * HOUR), f(2, 4 * HOUR), f(3, 3 * HOUR), f(4, 20 * MIN)], now, { maxFiles: 2 });
  check("preview: nad limit počtu mizí nejstarší", over.length === 2 && over.includes(pn(1)) && over.includes(pn(2)));
  const bytes = selectPreviewsToDelete([f(1, 5 * HOUR, 600), f(2, 4 * HOUR, 600), f(3, 3 * HOUR, 600)], now, { maxBytes: 1000 });
  check("preview: nad limit velikosti mizí nejstarší", bytes.length === 2 && bytes[0] === pn(1));
  check(
    "preview: cizí soubory se nikdy nemažou",
    selectPreviewsToDelete([{ name: "notes.txt", mtimeMs: 0, size: 1 }, { name: "../x.mp3", mtimeMs: 0, size: 1 }], now).length === 0,
  );

  // ── _preview: I/O v tmp ──
  const pdir = path.join(tmp, "_preview");
  mkdirSync(pdir);
  const mk = (i: number, ageMs: number) => {
    const p = path.join(pdir, pn(i));
    writeFileSync(p, "x");
    const t = new Date(Date.now() - ageMs);
    utimesSync(p, t, t);
    return p;
  };
  const old = mk(1, 30 * HOUR);
  const young = mk(2, 1 * MIN);
  const other = path.join(pdir, "keep.txt");
  writeFileSync(other, "x");
  const n1 = await prunePreviewDir(pdir);
  check("preview I/O: smazán starý, mladý a cizí zůstal", n1 === 1 && !existsSync(old) && existsSync(young) && existsSync(other));
  const old2 = mk(3, 40 * HOUR);
  const n2 = await prunePreviewDir(pdir);
  check("preview I/O: max 1× za hodinu", n2 === 0 && existsSync(old2));
  check("preview I/O: chybějící složka nehází", (await prunePreviewDir(path.join(tmp, "nope"))) === 0);

  // ── failed skladby: rozhodnutí ──
  const iso = (ago: number) => new Date(now - ago).toISOString();
  const base = { status: "failed", createdAt: iso(10 * DAY), updatedAt: iso(8 * DAY), audioSizes: [] as number[] };
  check("failed: starý failed bez audia → smazat", shouldPruneFailedTrack(base, now));
  check("failed: mladší než 7 dní → ne", !shouldPruneFailedTrack({ ...base, updatedAt: iso(6 * DAY) }, now));
  check("failed: ready / downloading → ne", !shouldPruneFailedTrack({ ...base, status: "ready" }, now) && !shouldPruneFailedTrack({ ...base, status: "downloading" }, now));
  check("failed: status není explicitně failed → ne", !shouldPruneFailedTrack({ ...base, status: undefined }, now) && !shouldPruneFailedTrack({ ...base, status: "FAILED" }, now));
  check("failed: audio s velikostí > 0 → ne", !shouldPruneFailedTrack({ ...base, audioSizes: [0, 1234] }, now));
  check("failed: prázdné audio (0 B) neblokuje", shouldPruneFailedTrack({ ...base, audioSizes: [0] }, now));
  check("failed: bez čitelného data → ne", !shouldPruneFailedTrack({ ...base, createdAt: "x", updatedAt: undefined }, now));
  check("failed: 1× za 24 h", isPruneDue(null, now) && !isPruneDue(now - 23 * HOUR, now) && isPruneDue(now - 25 * HOUR, now));
  check("failed: RADIO_PRUNE_FAILED=0 vypíná", !isPruneFailedEnabled({ RADIO_PRUNE_FAILED: "0" }) && isPruneFailedEnabled({}));
  check("failed: výchozí limit 7 dní", FAILED_MAX_AGE_MS === 7 * DAY);

  // ── failed skladby: I/O v tmp ──
  const lib = path.join(tmp, "lib");
  mkdirSync(lib);
  const real = Date.now();
  const mkTrack = (id: string, status: string, ageDays: number, audioBytes?: number) => {
    const d = path.join(lib, id);
    mkdirSync(d);
    const at = new Date(real - ageDays * DAY).toISOString();
    writeFileSync(path.join(d, "info.json"), JSON.stringify({ status, createdAt: at, updatedAt: at }));
    if (audioBytes !== undefined) writeFileSync(path.join(d, "track.mp3"), Buffer.alloc(audioBytes));
    return d;
  };
  const ids = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;
  const dOld = mkTrack(ids(1), "failed", 9);
  const dYoung = mkTrack(ids(2), "failed", 2);
  const dReady = mkTrack(ids(3), "ready", 30, 10);
  const dDl = mkTrack(ids(4), "downloading", 30);
  const dAudio = mkTrack(ids(5), "failed", 30, 500);
  const dEmptyAudio = mkTrack(ids(6), "failed", 30, 0);
  mkdirSync(path.join(lib, "jobs"));
  const readInfo = async (id: string) => {
    try {
      return JSON.parse(readFileSync(path.join(lib, id, "info.json"), "utf8"));
    } catch {
      return null;
    }
  };
  const removed: string[] = [];
  const remove = async (id: string) => {
    removed.push(id);
    rmSync(path.join(lib, id), { recursive: true, force: true });
  };
  const marker = path.join(tmp, "prune-failed.json");
  const logs: string[] = [];
  const r0 = await pruneFailedTracks({ libraryDir: lib, markerFile: marker, readInfo, remove, env: { RADIO_PRUNE_FAILED: "0" } });
  check("failed I/O: vypnuto → nic, bez značky", r0 === null && removed.length === 0 && !existsSync(marker));
  const r1 = await pruneFailedTracks({ libraryDir: lib, markerFile: marker, readInfo, remove, env: {}, log: (m) => logs.push(m) });
  check("failed I/O: smazány jen starý failed a failed s prázdným audiem", r1 === 2 && !existsSync(dOld) && !existsSync(dEmptyAudio));
  check(
    "failed I/O: zůstal mladý, ready, downloading, failed s audiem, jobs",
    existsSync(dYoung) && existsSync(dReady) && existsSync(dDl) && existsSync(dAudio) && existsSync(path.join(lib, "jobs")),
  );
  check("failed I/O: loguje počet", logs.length === 1 && logs[0]!.includes("2"));
  const r2 = await pruneFailedTracks({ libraryDir: lib, markerFile: marker, readInfo, remove, env: {} });
  check("failed I/O: druhý běh do 24 h přeskočen", r2 === null);
}

main()
  .catch((e) => {
    failed += 1;
    console.error(e);
  })
  .finally(() => {
    rmSync(tmp, { recursive: true, force: true });
    console.log(failed ? `\n${failed} FAIL` : "\nvše OK");
    process.exit(failed ? 1 : 0);
  });
