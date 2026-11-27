/**
 * Test detekce intra videoklipu (audio-process: nástup hudby z obálky hlasitosti).
 * Spuštění: npx tsx scripts/test-intro-trim.ts   (nebo npm run test:intro-trim)
 * Syntetizuje WAV přes ffmpeg-static, žádná síť ani AI. Exit kód ≠ 0 při chybě.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  decideSongStart,
  getAudioProcessSettings,
  masterTrackFile,
  probeLoudnessEnvelope,
} from "../src/lib/audio-process";
import { probeDuration, resolveFfmpeg } from "../src/lib/ffmpeg";

let ffmpeg = "";
const dir = mkdtempSync(path.join(tmpdir(), "intro-trim-"));
let failed = 0;

function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

/** Úsek „hudby“: akord se sinusovým pulzem (kolísavá obálka jako rytmus), amp = hlasitost. */
function music(sec: number, amp: number): string {
  return `aevalsrc='${amp}*(sin(2*PI*220*t)+0.7*sin(2*PI*330*t)+0.5*sin(2*PI*440*t))*(0.75+0.25*sin(2*PI*2*t))/2.2':d=${sec}:s=44100`;
}
const noise = (sec: number, amp: number) =>
  `anoisesrc=a=${amp}:d=${sec}:r=44100:c=pink`;
const silence = (sec: number) => `anullsrc=r=44100:cl=mono:d=${sec}`;

function synth(name: string, parts: string[]): string {
  const out = path.join(dir, `${name}.wav`);
  const args = ["-y", "-v", "error"];
  for (const p of parts) args.push("-f", "lavfi", "-i", p);
  args.push(
    "-filter_complex",
    parts.map((_, i) => `[${i}:a]aformat=sample_rates=44100:channel_layouts=mono[a${i}]`).join(";") +
      ";" +
      parts.map((_, i) => `[a${i}]`).join("") +
      `concat=n=${parts.length}:v=0:a=1[o]`,
    "-map",
    "[o]",
    out,
  );
  execFileSync(ffmpeg, args);
  return out;
}

async function decide(
  file: string,
  catalog: number | null,
  introTrim = true,
) {
  const env = await probeLoudnessEnvelope(file, ffmpeg);
  if (!env) throw new Error(`obálka selhala: ${file}`);
  const dur = env.db.length * env.frameSec;
  return decideSongStart(env, dur, catalog, { introTrim, catalogAlign: true });
}

async function main() {
  const found = await resolveFfmpeg();
  if (!found) throw new Error("ffmpeg nenalezen");
  ffmpeg = found;
  // A) 8 s šumu (tichá scéna) + 30 s hudby + 4 s ticha; katalog 31 s (hudba + trochu výdrže).
  const a = synth("a-noise-intro", [noise(8, 0.02), music(30, 0.5), silence(4)]);
  const da = await decide(a, 31);
  check("A katalog: nástup ~8 s", Math.abs(da.trimStart - 8) <= 0.7, `trimStart=${da.trimStart.toFixed(2)} (${da.method})`);
  check("A katalog: trimEnd nezasahuje do hudby", da.trimStart + (42 - da.trimStart - da.trimEnd) <= 42.05 && 42 - da.trimEnd >= 38 - 0.2, `trimEnd=${da.trimEnd.toFixed(2)}`);

  // A2) totéž bez katalogu — velmi tichý úvod + jasný skok → konzervativní ořez.
  const a2 = synth("a2-quiet-intro", [noise(8, 0.002), music(30, 0.5), silence(4)]);
  const da2 = await decide(a2, null);
  check("A2 bez katalogu: velmi tichý úvod → ~8 s", Math.abs(da2.trimStart - 8) <= 0.7, `trimStart=${da2.trimStart.toFixed(2)} (${da2.method})`);

  // B) klidné intro 5 s nízké úrovně (tóny) + 30 s hudby; katalog 31.
  const b = synth("b-calm-intro", [music(5, 0.03), music(30, 0.5)]);
  const db = await decide(b, 31);
  check("B klidné intro: nástup ~5 s", Math.abs(db.trimStart - 5) <= 0.7, `trimStart=${db.trimStart.toFixed(2)} (${db.method})`);

  // C) normální skladba bez intra — nic se neřeže.
  const c = synth("c-normal", [music(40, 0.5)]);
  const dc1 = await decide(c, null);
  const dc2 = await decide(c, 40);
  check("C bez katalogu: neřeže", dc1.trimStart === 0 && dc1.trimEnd === 0, `${dc1.trimStart}/${dc1.trimEnd}`);
  check("C zdroj ≈ katalog: neřeže", dc2.trimStart === 0 && dc2.trimEnd === 0, `${dc2.trimStart}/${dc2.trimEnd}`);

  // D) skladba s tišším úvodem (−8 dB, 5 s) — skutečná součást písně, bez katalogu se nesmí řezat.
  const d = synth("d-soft-intro", [music(5, 0.2), music(35, 0.5)]);
  const dd = await decide(d, null);
  check("D tišší úvod písně bez katalogu: neřeže", dd.trimStart === 0, `trimStart=${dd.trimStart.toFixed(2)}`);

  // E) nejistota: intro stejně hlasité jako hudba, katalog říká +8 s → žádný jistý nástup, záloha ≤ delta+2.
  const e = synth("e-loud-intro", [music(8, 0.5), music(30, 0.5)]);
  const de = await decide(e, 30);
  check("E nejistý nástup s katalogem: záloha v mezích", de.method === "window" && de.trimStart <= 8 + 2, `trimStart=${de.trimStart} (${de.method})`);
  const de2 = await decide(e, null);
  check("E nejistý nástup bez katalogu: neřeže", de2.trimStart === 0, `trimStart=${de2.trimStart}`);

  // F) krátký soubor (< 30 s výsledek) — nikdy neřež.
  const f = synth("f-short", [noise(6, 0.002), music(20, 0.5)]);
  const df = await decide(f, null);
  check("F výsledek < 30 s: neřeže", df.trimStart === 0, `trimStart=${df.trimStart}`);

  // G) přepínač vypnut — bez katalogu neřeže, s katalogem jen záložní okno.
  const dg = await decide(a2, null, false);
  check("G introTrim=0 bez katalogu: neřeže", dg.trimStart === 0 && dg.method === "none");

  // H) end-to-end masterTrackFile: výstup ≈ katalog.
  const out = path.join(dir, "out.mp3");
  const settings = { ...getAudioProcessSettings(), normalize: false };
  const trim = await masterTrackFile(a, out, ffmpeg, settings, 31);
  const outDur = (await probeDuration(out)) ?? 0;
  check("H masterTrackFile: trimStart ~8 s", Math.abs(trim.trimStart - 8) <= 0.7, `trimStart=${trim.trimStart.toFixed(2)}`);
  check("H masterTrackFile: délka ≈ katalog (±2 s)", Math.abs(outDur - 31) <= 2, `dur=${outDur.toFixed(2)}`);
}

main()
  .catch((e) => {
    console.error(e);
    failed += 1;
  })
  .finally(() => {
    rmSync(dir, { recursive: true, force: true });
    if (failed) {
      console.error(`\n${failed} selhání`);
      process.exit(1);
    }
    console.log("\nVše OK");
  });
