/**
 * Předpočítá tempo (BPM), takt, tóninu a energii (1–5 ze zvuku) skladbám z lokální knihovny.
 *
 *   npm run analyze            → 50 skladeb, které to ještě nemají
 *   npm run analyze -- 120     → 120 skladeb
 *   npm run analyze -- all     → všechny
 *   npm run analyze -- 50 --force   → i ty, které už mají tempo (přepočítat)
 *   npm run analyze -- all --no-health → bez kontroly zdraví souborů
 *
 * Pak kontrola zdraví (track-health.ts: klipování, ticho uprostřed, zkrácený/poškozený soubor,
 * hlasitost) skladbám bez aktuální kontroly → info.json `health` a shrnutí problémů. Vážné
 * problémy rotace nepouští.
 *
 * Výsledek se ukládá do downloads/<uuid>/info.json (mixAnalysis.tempo, mixAnalysis.energy). Běžící rádio ho při
 * dalším načtení knihovny použije pro řazení skladeb a přechody na beat.
 */
import { listTracksWithAudio } from "../src/lib/library";
import { resolveFfmpeg } from "../src/lib/ffmpeg";
import { getMixAnalysis } from "../src/lib/mix-analysis";
import { ENERGY_VERSION } from "../src/lib/energy";
import { ensureBroadcastFile } from "../src/lib/remaster";
import { checkTrackHealth, isHealthFresh, worstSeverity } from "../src/lib/track-health";

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "H"];

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const numArg = args.find((a) => !a.startsWith("--"));
  const limit = numArg === "all" ? Infinity : Math.max(1, Number(numArg ?? 50) || 50);

  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) {
    console.error("ffmpeg nenalezen.");
    process.exit(1);
  }

  const tracks = await listTracksWithAudio({ readyOnly: true });
  const todo = tracks.filter((t) => {
    if (!t.processedAt) return false; // jen skladby s hotovým vysílacím souborem
    if (force) return true;
    const tempo = t.mixAnalysis?.tempo;
    const e = t.mixAnalysis;
    // chybí tempo, je staré, nebo chybí / zastarala energie ze zvuku
    return tempo === undefined || (tempo !== null && tempo.v < 2) || e?.energy === undefined || e.energyV !== ENERGY_VERSION;
  });
  const batch = todo.slice(0, Number.isFinite(limit) ? limit : todo.length);
  console.log(`Knihovna: ${tracks.length} skladeb, ${todo.length} čeká na analýzu, dělám ${batch.length}.`);

  let ok = 0;
  let fail = 0;
  const t0 = Date.now();
  for (const [i, t] of batch.entries()) {
    const file = await ensureBroadcastFile(t.uuid);
    if (!file) {
      fail++;
      console.log(`✗ ${t.artist} – ${t.title}: chybí soubor`);
      continue;
    }
    const a = await getMixAnalysis(ffmpeg, file, t.uuid);
    const tempo = a?.tempo;
    const en = a?.energy != null ? ` | energie ${a.energy.toFixed(1)}` : "";
    if (tempo) {
      ok++;
      const k = tempo.key;
      const key = k ? `${NAMES[k.pc]}${k.minor ? "m" : ""}` : "?";
      const shaky = tempo.conf < 1.5 ? " (nejisté)" : "";
      console.log(
        `✓ [${i + 1}/${batch.length}] ${t.artist} – ${t.title}: ${tempo.bpm} BPM, ${key}${shaky}${en}`,
      );
    } else {
      fail++;
      console.log(`· [${i + 1}/${batch.length}] ${t.artist} – ${t.title}: tempo nejde určit`);
    }
  }
  console.log(`Hotovo za ${((Date.now() - t0) / 1000).toFixed(0)} s: ${ok} v pořádku, ${fail} bez výsledku.`);

  if (!args.includes("--no-health")) await runHealth(ffmpeg, force, limit);
  await exportAnalysis();
}

/** Kontrola zdraví souborů (track-health.ts) — dopočítá skladbám, které ji nemají / mají starou. */
async function runHealth(ffmpeg: string, force: boolean, limit: number) {
  const tracks = await listTracksWithAudio({ readyOnly: true });
  const todo: typeof tracks = [];
  for (const t of tracks) if (force || !(await isHealthFresh(t))) todo.push(t);
  const batch = todo.slice(0, Number.isFinite(limit) ? limit : todo.length);
  console.log(`\nKontrola zdraví: ${todo.length} čeká, dělám ${batch.length}.`);
  const t0 = Date.now();
  let i = 0;
  // 3 souběžně — ffmpeg dekóduje rychleji než JS počítá vzorky
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (i < batch.length) {
        const t = batch[i++]!;
        const h = await checkTrackHealth(t.uuid, { ffmpegPath: ffmpeg, force: true });
        if (!h) console.log(`· ${t.artist} – ${t.title}: kontrola nešla`);
      }
    }),
  );

  // Shrnutí přes celou knihovnu (i dřív zkontrolované).
  const all = await listTracksWithAudio({ readyOnly: true });
  const severe = all.filter((t) => worstSeverity(t.health?.issues) === "severe");
  const mild = all.filter((t) => worstSeverity(t.health?.issues) === "mild");
  const unchecked = all.filter((t) => !t.health).length;
  console.log(
    `Zdraví hotovo za ${((Date.now() - t0) / 1000).toFixed(0)} s: ${all.length - severe.length - mild.length - unchecked} v pořádku, ` +
      `${mild.length} s upozorněním, ${severe.length} vážných (rotace je nepouští), ${unchecked} nezkontrolováno.`,
  );
  for (const [label, list] of [["VÁŽNÉ", severe], ["upozornění", mild]] as const) {
    for (const t of list) {
      console.log(`  ${label === "VÁŽNÉ" ? "✗" : "⚠"} ${t.artist} – ${t.title} [${t.uuid}]`);
      for (const iss of t.health!.issues) console.log(`      ${iss.severity === "severe" ? "vážné" : "mírné"}: ${iss.detail}`);
    }
  }
}

/**
 * Uloží hotovou analýzu všech skladeb do analysis-export.json (v kořeni projektu).
 * Nahraj ho na server jako downloads/analysis-import.json — rádio ho při dalším startu skladby
 * převezme (jen u skladeb, jejichž soubor na serveru sedí názvem a velikostí).
 */
async function exportAnalysis() {
  const { writeFile } = await import("node:fs/promises");
  const all = await listTracksWithAudio({ readyOnly: true });
  const tracks: Record<string, { mixAnalysis: unknown; health: unknown }> = {};
  for (const t of all) {
    const m = t.mixAnalysis;
    if (!m || m.tempo === undefined) continue;
    tracks[t.uuid] = { mixAnalysis: m, health: t.health ?? null };
  }
  await writeFile("analysis-export.json", JSON.stringify({ exportedAt: new Date().toISOString(), tracks }));
  console.log(`Export: ${Object.keys(tracks).length} skladeb → analysis-export.json (na server jako downloads/analysis-import.json)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
