import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getDataDir, isTrackId } from "@/lib/library";
import { ensureBroadcastFile } from "@/lib/remaster";

const execFileAsync = promisify(execFile);

/** Unikátní přípona tmp souboru (pid + náhodná) — souběžné generování se nepřepíše. */
const tmpSuffix = () => `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

/** Varianty podkresu, které se nepovedlo vygenerovat — krátká negativní cache (id → do kdy neopakovat). */
const BED_FAIL_TTL_MS = 5 * 60_000;
const bedFailedUntil = new Map<string, number>();

/**
 * Podkres pod mluvené slovo. Zdroje:
 *  - "builtin"        — vestavěný klidný pad (vygeneruje se jednou přes ffmpeg),
 *  - "file:<název>"   — vlastní soubor v public/beds/,
 *  - "track:<uuid>"   — skladba z knihovny (hraje potichu).
 */
export type BedOption = { id: string; label: string };

const BED_EXT = /\.(mp3|wav|m4a|ogg|flac)$/i;

function bedsDir(): string {
  return path.join(process.cwd(), "public", "beds");
}

export function listBedOptions(): BedOption[] {
  const options: BedOption[] = [{ id: "builtin", label: "Klidný podkres (vestavěný)" }];
  const dir = bedsDir();
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) {
      if (BED_EXT.test(name)) {
        options.push({ id: `file:${name}`, label: name.replace(BED_EXT, "") });
      }
    }
  }
  return options;
}

/** Vestavěný pad: akord A dur s pomalým vlněním, filtr + ozvěna, 64 s ve smyčce. */
async function ensureBuiltinBed(ffmpegPath: string): Promise<string | null> {
  const dir = path.join(getDataDir(), "_bed");
  const out = path.join(dir, "pad-v1.mp3");
  if (existsSync(out)) return out;
  await mkdir(dir, { recursive: true });

  const voices = [
    [110, 0.07, 0.05, 0],
    [220, 0.06, 0.1, 1],
    [277.18, 0.05, 0.13, 2],
    [329.63, 0.05, 0.07, 3],
    [440, 0.025, 0.05, 4],
  ]
    .map(
      ([freq, amp, lfo, phase]) =>
        `${amp}*sin(2*PI*${freq}*t)*(0.6+0.4*sin(2*PI*${lfo}*t+${phase}))`,
    )
    .join("+");

  const tmp = `${out}.${tmpSuffix()}.tmp.mp3`;
  try {
    await execFileAsync(
      ffmpegPath,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi",
        "-i", `aevalsrc='${voices}|${voices}':s=44100:d=64`,
        "-af", "lowpass=f=1600,aecho=0.8:0.6:180|370:0.25|0.15,afade=t=in:d=3,afade=t=out:st=61:d=3,loudnorm=I=-20",
        "-ac", "2",
        "-b:a", "192k",
        tmp,
      ],
      { timeout: 120_000 },
    );
    await rename(tmp, out);
    return out;
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    console.warn("[bed] Vestavěný podkres se nepodařilo vygenerovat:", err);
    return null;
  }
}

/**
 * Podkresy pod delší vstup AI moderátora (radio-engine: hlas → jingle → skladba).
 * Malé „písničky“ do pozadí: akordový postup (4 akordy), jemné brnkání (arpeggio),
 * měkký pad, lehký kopák a hi-hat. Level pod hlasem řeší engine (RADIO_VOICE_BED_DB).
 * chords: tři tóny akordu [Hz]; první je i basa (o oktávu níž).
 */
const VOICE_BEDS: {
  id: string;
  bpm: number;
  chords: number[][];
  lowpass: number;
  echo: string;
  kick: boolean;
}[] = [
  {
    // D dur I–V–vi–IV — veselý pop
    id: "warm-d",
    bpm: 92,
    chords: [[146.83, 185, 220], [110, 138.59, 164.81], [123.47, 146.83, 185], [196, 246.94, 293.66]],
    lowpass: 3200,
    echo: "aecho=0.8:0.6:230|460:0.22|0.12",
    kick: true,
  },
  {
    // A moll — noční lo-fi
    id: "night-am",
    bpm: 76,
    chords: [[220, 261.63, 329.63], [174.61, 220, 261.63], [196, 261.63, 329.63], [196, 246.94, 293.66]],
    lowpass: 2400,
    echo: "aecho=0.8:0.7:300|600:0.3|0.2",
    kick: true,
  },
  {
    // F maj7 — světlý, vzdušný
    id: "light-fmaj7",
    bpm: 100,
    chords: [[174.61, 261.63, 329.63], [220, 261.63, 392], [220, 261.63, 349.23], [196, 261.63, 329.63]],
    lowpass: 4200,
    echo: "aecho=0.8:0.6:180|360:0.22|0.12",
    kick: false,
  },
  {
    // G add9 — klidný, otevřený
    id: "open-gadd9",
    bpm: 86,
    chords: [[196, 246.94, 293.66], [220, 293.66, 369.99], [196, 246.94, 329.63], [196, 261.63, 329.63]],
    lowpass: 3600,
    echo: "aecho=0.8:0.6:210|420:0.25|0.15",
    kick: false,
  },
];

/** Délka podkresu pod hlas (s) — delší vstup (předávka) dohraje už jen s hlasem. */
const VOICE_BED_SEC = 96;

export const VOICE_BED_IDS = VOICE_BEDS.map((b) => b.id);

/** Vnořený výběr hodnoty podle indexu: if(eq(i,0),a,if(eq(i,1),b,...)). */
function pick(idx: string, vals: (number | string)[]): string {
  let out = String(vals[vals.length - 1]);
  for (let k = vals.length - 2; k >= 0; k--) out = `if(eq(${idx},${k}),${vals[k]},${out})`;
  return out;
}

/** Vygeneruje jeden podkres pod hlas do `dir` (už hotový se jen vrátí). Null = nepovedlo se. */
export async function generateVoiceBed(
  ffmpegPath: string,
  id: string,
  dir: string,
): Promise<string | null> {
  const bed = VOICE_BEDS.find((b) => b.id === id);
  if (!bed) return null;
  const out = path.join(dir, `voice-${bed.id}-v2.mp3`);
  if (existsSync(out)) return out;
  if ((bedFailedUntil.get(bed.id) ?? 0) > Date.now()) return null;
  await mkdir(dir, { recursive: true });
  const beat = 60 / bed.bpm;
  const eighth = beat / 2;
  const bar = beat * 4;
  // Akord se mění každý takt; brnkání po osminách: 0,1,2,1,2,1,0,1.
  const chord = `floor(mod(t/${bar.toFixed(4)},4))`;
  const arpStep = `floor(mod(t/${eighth.toFixed(4)},8))`;
  const toneIdx = pick(arpStep, [0, 1, 2, 1, 2, 1, 0, 1]);
  const tone = (detune: number) =>
    pick(
      chord,
      bed.chords.map((c) => pick(toneIdx, c.map((hz) => (hz * 2 * detune).toFixed(3)))),
    );
  const bass = (detune: number) =>
    pick(chord, bed.chords.map((c) => ((c[0]! / 2) * detune).toFixed(3)));
  const pad = (detune: number, k: number) =>
    pick(chord, bed.chords.map((c) => (c[k]! * detune).toFixed(3)));
  const tl8 = `mod(t,${eighth.toFixed(4)})`;
  const tlb = `mod(t,${beat.toFixed(4)})`;
  const expr = (detune: number) => {
    const pluck = `0.20*sin(2*PI*(${tone(detune)})*t)*exp(-7*${tl8})*(1-exp(-300*${tl8}))`;
    const bassN = `0.16*sin(2*PI*(${bass(detune)})*t)*(0.75+0.25*sin(2*PI*${(1 / bar).toFixed(4)}*t))`;
    const padN = [0, 1, 2]
      .map((k) => `0.035*sin(2*PI*(${pad(detune, k)})*t)`)
      .join("+");
    const kick = bed.kick
      ? `+0.22*sin(2*PI*(48+60*exp(-30*${tlb}))*${tlb})*exp(-9*${tlb})`
      : "";
    const hat = `+0.05*(random(${detune === 1 ? 1 : 2})-0.5)*exp(-45*mod(t+${eighth.toFixed(4)},${beat.toFixed(4)}))`;
    return `${pluck}+${bassN}+${padN}${kick}${hat}`;
  };
  const tmp = `${out}.${tmpSuffix()}.tmp.mp3`;
  try {
    await execFileAsync(
      ffmpegPath,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi",
        "-i", `aevalsrc='${expr(1)}|${expr(1.002)}':s=44100:d=${VOICE_BED_SEC}`,
        "-af", `lowpass=f=${bed.lowpass},${bed.echo},afade=t=in:d=2,afade=t=out:st=${VOICE_BED_SEC - 3}:d=3,loudnorm=I=-20`,
        "-ac", "2",
        "-b:a", "192k",
        tmp,
      ],
      { timeout: 180_000 },
    );
    await rename(tmp, out);
    return out;
  } catch (err) {
    bedFailedUntil.set(bed.id, Date.now() + BED_FAIL_TTL_MS);
    await rm(tmp, { force: true }).catch(() => {});
    console.warn(`[bed] Podkres pod hlas ${bed.id} se nepodařilo vygenerovat:`, err);
    return null;
  }
}

let lastVoiceBed: string | null = null;

/**
 * Podkres pod vstup AI moderátora: náhodně z vestavěných variant, ale nikdy
 * stejný jako minule. Chybějící se vygeneruje (downloads/_bed/). Null = žádný nejde.
 */
export async function pickVoiceBedPath(ffmpegPath: string): Promise<string | null> {
  const dir = path.join(getDataDir(), "_bed");
  const ids = VOICE_BED_IDS.filter((id) => id !== lastVoiceBed);
  // Náhodné pořadí; když jeden nejde vygenerovat, zkusí se další.
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
  }
  if (lastVoiceBed) ids.push(lastVoiceBed);
  for (const id of ids) {
    const file = await generateVoiceBed(ffmpegPath, id, dir);
    if (file) {
      lastVoiceBed = id;
      return file;
    }
  }
  return null;
}

/** Najde soubor podkresu. Neznámé / neplatné volby spadnou na vestavěný pad. */
export async function resolveBedPath(choice: string, ffmpegPath: string): Promise<string | null> {
  if (choice.startsWith("file:")) {
    const name = path.basename(choice.slice(5));
    const file = path.join(bedsDir(), name);
    if (BED_EXT.test(name) && existsSync(file)) return file;
  } else if (choice.startsWith("track:")) {
    const uuid = choice.slice(6);
    if (isTrackId(uuid)) {
      const file = await ensureBroadcastFile(uuid).catch(() => null);
      if (file) return file;
    }
  }
  const envPath = process.env.RADIO_BED_PATH?.trim();
  if (choice === "builtin" && envPath) {
    const file = path.isAbsolute(envPath) ? envPath : path.join(process.cwd(), envPath);
    if (existsSync(file)) return file;
  }
  return ensureBuiltinBed(ffmpegPath);
}
