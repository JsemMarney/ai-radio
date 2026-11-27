import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { getTrackDir as trackDirOf, readTrackInfo, updateTrackInfo } from "@/lib/library";
import { withFileLock } from "@/lib/file-lock";
import { radioLog } from "@/lib/radio-log";
import { detectEnergyFeatures, energyScore, ENERGY_VERSION } from "@/lib/energy";
import { detectTempo, keyClash, TEMPO_VERSION, type TempoInfo } from "@/lib/tempo";

/**
 * Analýza skladby pro mix — jeden průchod ffmpeg:
 *  - integrovaná hlasitost (EBU R128) → gain na cílovou hlasitost stanice,
 *  - energetický profil po 100 ms → kde skladba opravdu začíná a jak končí.
 */
export type MixAnalysis = {
  v: number;
  file: string;
  size: number;
  /** Integrovaná hlasitost v LUFS. */
  lufs: number | null;
  /** Délka slyšitelného audia (bez koncového ticha). */
  playEnd: number;
  /** Kde končí úvodní digitální ticho (skladba se pustí až odsud). */
  startAt?: number;
  /** Kdy skladba poprvé dosáhne plné síly (tiché intro před tím). */
  introAt: number;
  /** Kdy skladba naposledy hraje plnou silou (začátek outra / fade-outu). */
  outroAt: number;
  /** Kdy fade-out klesne zhruba na polovinu — ideální start další skladby. */
  mixAt: number;
  /** Tempo a dobové mřížka (undefined = ještě nezjištěno, null = nejde zjistit). */
  tempo?: TempoInfo | null;
  /** Skutečná energie 1–5 ze zvuku (undefined = ještě nespočítáno, null = nejde). Viz energy.ts. */
  energy?: number | null;
  energyV?: number;
};

// 2: + startAt (úvodní ticho)
const VERSION = 2;
const WINDOW_SEC = 0.1;
const ANALYSIS_RATE = 4000;
/** Jeden průchod ffmpeg (dekód celé skladby) — i hodinový mix trvá desítky sekund. */
const ANALYSIS_TIMEOUT_MS = 10 * 60_000;
/** Strop paměťové cache (klíč = cesta + velikost; po remasteru zůstávaly staré klíče). */
const MEMORY_CACHE_MAX = 5000;

export function getTargetLufs(): number {
  const raw = Number(process.env.RADIO_TARGET_LUFS ?? -16);
  return Number.isFinite(raw) ? Math.min(Math.max(raw, -30), -8) : -16;
}

/** Lineární gain pro dorovnání na cílovou hlasitost (omezeno ±). */
export function loudnessGain(lufs: number | null | undefined): number {
  if (lufs == null || !Number.isFinite(lufs)) return 1;
  const db = Math.min(Math.max(getTargetLufs() - lufs, -12), 9);
  return Math.pow(10, db / 20);
}

function percentile(values: number[], p: number): number {
  if (!values.length) return -60;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
}

/** Klouzavý průměr energie (v lineární doméně) → dB. */
function smooth(db: number[], radius: number): number[] {
  const lin = db.map((d) => Math.pow(10, d / 10));
  const out: number[] = [];
  for (let i = 0; i < lin.length; i++) {
    let sum = 0;
    let n = 0;
    for (let j = Math.max(0, i - radius); j <= Math.min(lin.length - 1, i + radius); j++) {
      sum += lin[j]!;
      n++;
    }
    out.push(10 * Math.log10(sum / n + 1e-12));
  }
  return out;
}

export function computeCues(windowsDb: number[]): Omit<MixAnalysis, "v" | "file" | "size" | "lufs"> {
  const n = windowsDb.length;
  const total = n * WINDOW_SEC;
  if (n < 20) {
    return { playEnd: total, startAt: 0, introAt: 0, outroAt: total, mixAt: total };
  }

  // Úvodní ticho (pod -50 dB) — u spousty MP3 je to půl až dvě sekundy „díry“.
  let firstAudible = 0;
  while (firstAudible < n - 1 && windowsDb[firstAudible]! < -50) firstAudible++;

  let lastAudible = n - 1;
  while (lastAudible > 0 && windowsDb[lastAudible]! < -45) lastAudible--;
  const playEnd = Math.min(total, (lastAudible + 1) * WINDOW_SEC);

  const s = smooth(windowsDb, 4);
  const ref = percentile(
    s.filter((d) => d > -50),
    0.8,
  );

  let intro = 0;
  while (intro < lastAudible && s[intro]! < ref - 9) intro++;

  let outro = lastAudible;
  while (outro > intro && s[outro]! < ref - 3) outro--;

  let mix = outro;
  while (mix < lastAudible && s[mix]! >= ref - 10) mix++;

  return {
    playEnd,
    startAt: Math.min(firstAudible * WINDOW_SEC, 5),
    introAt: intro * WINDOW_SEC,
    outroAt: Math.min(playEnd, (outro + 1) * WINDOW_SEC),
    mixAt: Math.min(playEnd, mix * WINDOW_SEC),
  };
}

function runAnalysis(
  ffmpegPath: string,
  filepath: string,
): Promise<{ windowsDb: number[]; lufs: number | null }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      ffmpegPath,
      [
        "-hide_banner", "-nostats", "-loglevel", "info",
        "-i", filepath,
        "-vn",
        "-af", `ebur128=peak=none,aresample=${ANALYSIS_RATE},pan=mono|c0=0.5*c0+0.5*c1`,
        "-f", "s16le", "-acodec", "pcm_s16le",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );

    const samplesPerWindow = Math.round(ANALYSIS_RATE * WINDOW_SEC);
    const windowsDb: number[] = [];
    let acc = 0;
    let count = 0;
    let carry: Buffer | null = null;
    let stderr = "";

    proc.stdout.on("data", (chunk: Buffer) => {
      const buf: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      for (let i = 0; i < usable; i += 2) {
        const v = buf.readInt16LE(i) / 32768;
        acc += v * v;
        count++;
        if (count === samplesPerWindow) {
          windowsDb.push(10 * Math.log10(acc / count + 1e-12));
          acc = 0;
          count = 0;
        }
      }
      carry = usable < buf.length ? buf.subarray(usable) : null;
    });
    proc.stderr.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-6000);
    });
    // Zaseknutý ffmpeg (vadný soubor, síťový disk) by jinak visel navždy i s promisem.
    const timer = setTimeout(() => proc.kill("SIGKILL"), ANALYSIS_TIMEOUT_MS);
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`ffmpeg analýza skončila s kódem ${code}`));
        return;
      }
      const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
      const m = summary.match(/I:\s*(-?[\d.]+)\s*LUFS/);
      const lufs = m ? Number(m[1]) : null;
      resolve({
        windowsDb,
        lufs: lufs !== null && Number.isFinite(lufs) && lufs > -70 ? lufs : null,
      });
    });
  });
}

const memoryCache = new Map<string, MixAnalysis>();

function cacheSet(key: string, analysis: MixAnalysis): void {
  memoryCache.delete(key);
  if (memoryCache.size >= MEMORY_CACHE_MAX) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, analysis);
}

/**
 * Vrátí analýzu z cache (info.json skladby / paměť), nebo ji spočítá.
 * Analýza běží během hraní předchozí skladby, takže nezdržuje vysílání.
 */
export async function getMixAnalysis(
  ffmpegPath: string,
  filepath: string,
  uuid?: string,
): Promise<MixAnalysis | null> {
  const st = await stat(filepath).catch(() => null);
  if (!st) return null;
  const file = path.basename(filepath);
  const key = `${filepath}:${st.size}`;

  const mem = memoryCache.get(key);
  if (mem) return mem;

  if (uuid) {
    // Hotová analýza v info.json (spočítal ji kdokoli — i druhá stanice nad sdílenou knihovnou).
    const pre = (await readTrackInfo(uuid))?.mixAnalysis;
    if (
      pre &&
      pre.v === VERSION &&
      pre.file === file &&
      pre.size === st.size &&
      pre.tempo !== undefined &&
      !(pre.tempo && pre.tempo.v !== TEMPO_VERSION) &&
      pre.energy !== undefined &&
      pre.energyV === ENERGY_VERSION
    ) {
      cacheSet(key, pre);
      return pre;
    }
    // Počítá jen jeden proces; druhý počká na zámek a vezme výsledek z info.json (2 vCPU, dva broadcastery).
    const res = await withFileLock(
      path.join(trackDirOf(uuid), ".analysis.lock"),
      () => analyzeUnlocked(ffmpegPath, filepath, uuid, st.size, file, key),
      { staleMs: 60_000, waitMs: 120_000, onTimeout: "run" },
    );
    return res ?? null;
  }
  return analyzeUnlocked(ffmpegPath, filepath, uuid, st.size, file, key);
}

async function analyzeUnlocked(
  ffmpegPath: string,
  filepath: string,
  uuid: string | undefined,
  size: number,
  file: string,
  key: string,
): Promise<MixAnalysis | null> {
  const st = { size };
  const info = uuid ? await readTrackInfo(uuid) : null;
  const stored = info?.mixAnalysis;
  if (stored && stored.v === VERSION && stored.file === file && stored.size === st.size) {
    // Starší analýza bez tempa: dopočítat jen tempo (rychlé), zbytek zůstává.
    const needTempo = stored.tempo === undefined || (stored.tempo && stored.tempo.v !== TEMPO_VERSION);
    const needEnergy = stored.energy === undefined || stored.energyV !== ENERGY_VERSION;
    if (needTempo || needEnergy) {
      const tempo = needTempo ? await detectTempo(ffmpegPath, filepath, stored.playEnd).catch(() => null) : stored.tempo;
      const energy = needEnergy ? await computeEnergy(ffmpegPath, filepath, stored.playEnd) : stored.energy;
      const upgraded: MixAnalysis = { ...stored, tempo, energy, energyV: ENERGY_VERSION };
      cacheSet(key, upgraded);
      // Jen pole mixAnalysis (zámek + čtení těsně před zápisem) — nic cizího se nepřepíše.
      if (uuid) await updateTrackInfo(uuid, { mixAnalysis: upgraded });
      return upgraded;
    }
    cacheSet(key, stored);
    return stored;
  }

  try {
    const { windowsDb, lufs } = await runAnalysis(ffmpegPath, filepath);
    const analysis: MixAnalysis = {
      v: VERSION,
      file,
      size: st.size,
      lufs,
      ...computeCues(windowsDb),
    };
    analysis.tempo = await detectTempo(ffmpegPath, filepath, analysis.playEnd).catch(() => null);
    analysis.energy = await computeEnergy(ffmpegPath, filepath, analysis.playEnd);
    analysis.energyV = ENERGY_VERSION;
    cacheSet(key, analysis);
    if (uuid) await updateTrackInfo(uuid, { mixAnalysis: analysis });
    return analysis;
  } catch (err) {
    radioLog.warn(
      `Analýza mixu selhala: ${path.basename(file)}`,
      `${(err instanceof Error ? err.message : String(err)).slice(0, 140)} · skladba hraje bez analýzy`,
    );
    return null;
  }
}

export type TransitionPlan = {
  /** Kolik sekund před koncem A začne B. */
  overlapSec: number;
  /** Délka fade-outu A (končí s koncem A). */
  fadeOutSec: number;
  /** Fade-in B. */
  fadeInSec: number;
  kind: "natural-fade" | "hard-end" | "blend" | "fixed";
};

/**
 * Naplánuje přechod A → B podle toho, jak A končí a B začíná
 * (jako zkušený DJ, ne pevných N sekund).
 */
export function planTransition(
  a: Pick<MixAnalysis, "playEnd" | "outroAt" | "mixAt"> | null,
  b: Pick<MixAnalysis, "introAt"> | null,
  durA: number,
  maxCrossfadeSec: number,
): TransitionPlan {
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  const limit = Math.max(0.5, Math.min(12, durA * 0.3));

  if (!a) {
    const x = clamp(maxCrossfadeSec, 0.5, limit);
    return { overlapSec: x, fadeOutSec: x, fadeInSec: x * 0.5, kind: "fixed" };
  }

  const end = Math.min(durA, a.playEnd);
  const fadeLen = Math.max(0, end - a.outroAt);
  const quietIntro = b ? clamp(b.introAt, 0, 8) : 0;
  const hasQuietIntro = quietIntro >= 1.5;
  // Rádiový přechod: A vždy plynule dojíždí a B pod ní nabíhá — nikdy tvrdý střih.
  const target = clamp(maxCrossfadeSec, 3, Math.max(3, limit));
  // B s tichým začátkem nabíhá sama; jinak ji vytáhnout pomalu, ať nevskočí do konce A.
  const fadeIn = (overlap: number) => (hasQuietIntro ? Math.min(1, overlap * 0.3) : Math.max(2, overlap * 0.6));

  if (fadeLen >= 3) {
    // A si sama doznívá → B nastoupí, když fade klesne zhruba na půl.
    const overlap = clamp(Math.max(end - a.mixAt, target * 0.75), 3, Math.max(3, limit));
    return {
      overlapSec: overlap,
      fadeOutSec: overlap,
      fadeInSec: fadeIn(overlap),
      kind: "natural-fade",
    };
  }

  if (fadeLen < 1.2) {
    // Tvrdý konec — stáhnout A přes posledních pár sekund a B pustit pod ni.
    const overlap = clamp(Math.min(target, 5), 3, Math.max(3, limit));
    return {
      overlapSec: overlap,
      fadeOutSec: overlap,
      fadeInSec: fadeIn(overlap),
      kind: "hard-end",
    };
  }

  const overlap = clamp(Math.max(fadeLen, target, hasQuietIntro ? quietIntro : 0), 3, Math.max(3, limit));
  return {
    overlapSec: overlap,
    fadeOutSec: overlap,
    fadeInSec: fadeIn(overlap),
    kind: "blend",
  };
}

export type BeatMix = {
  /** Kdy (s v souboru A) začne B. */
  startSec: number;
  overlapSec: number;
  fadeInSec: number;
  bpm: number;
};

/**
 * Přechod „na beat“: B se pustí tak, aby její doby padly přesně na doby A,
 * a přechod trvá celé takty. Vrací null, když tempa nesedí nebo si nejsme jistí
 * (pak platí běžný přechod). RADIO_BEATMIX=0 vypne.
 */
export function planBeatMix(
  a: Pick<MixAnalysis, "tempo"> | null,
  b: Pick<MixAnalysis, "tempo"> | null,
  aDurSec: number,
  leadSec: number,
  baseOverlapSec: number,
): BeatMix | null {
  if (process.env.RADIO_BEATMIX === "0") return null;
  const ta = a?.tempo;
  const tb = b?.tempo;
  if (!ta || !tb || ta.conf < 1.5 || tb.conf < 1.5) return null;
  let diff = Math.abs(ta.bpm - tb.bpm) / Math.max(ta.bpm, tb.bpm);
  // Přechod přes oktávu (tempo ≈ 2:1, např. 75 a 150 BPM): rychlejší skladba má dvakrát hustší doby.
  // Společná mřížka jsou TAKTY A (viz níže) — mřížka po dobách by nerozlišila, jestli pomalá doba
  // padne na „dobu“ nebo „a“ rychlé skladby, proto oktáva vyžaduje jistý takt obou skladeb.
  // Tolerance: ≤3 % od přesného dvojnásobku. RADIO_BEATMIX_OCTAVE=0 vypne.
  let octave = false;
  let octaveDev = 0;
  if (diff > 0.03) {
    if (process.env.RADIO_BEATMIX_OCTAVE === "0") return null;
    const hi = Math.max(ta.bpm, tb.bpm);
    const lo = Math.min(ta.bpm, tb.bpm);
    octaveDev = Math.abs(hi / lo / 2 - 1);
    if (octaveDev > 0.03) return null;
    octave = true;
    diff = octaveDev;
  }
  const T = 60 / ta.bpm;
  const MAX = 12;
  let beats = Math.max(8, Math.round(baseOverlapSec / T / 4) * 4);
  while (beats > 8 && beats * T > MAX) beats -= 4;
  // Rozdíl tempa se za přechod nasčítá: nejvýš čtvrt doby posunu (u oktávy čtvrt doby té
  // rychlejší skladby; počítáno v dobách A, takže je-li A pomalejší, je limit poloviční).
  const driftLimit = octave && ta.bpm < tb.bpm ? 0.125 : 0.25;
  if (beats * diff > driftLimit || beats * T > MAX) return null;
  // Mřížka: celé takty, když si obě skladby jsou svým taktem jisté; jinak aspoň doby.
  const bars = (ta.barConf ?? 0) >= 1.15 && (tb.barConf ?? 0) >= 1.15 && ta.barAt != null && tb.barAt != null;
  if (octave && !bars) return null;
  // Takt A (4 doby A) je mřížka i přes oktávu: B se položí svou první dobou taktu na dobu 1 taktu A
  // (rychlejší skladba má pak každou druhou dobu na dobách pomalejší, takt na takt nebo na polovinu).
  const P = bars ? 4 * T : T;
  const offA = bars ? ta.barAt! : ta.beatAt;
  const offB = bars ? tb.barAt! : tb.beatAt;
  const phi = (((offA + leadSec - offB) % P) + P) % P;
  const ideal = aDurSec - beats * T;
  const start = phi + Math.round((ideal - phi) / P) * P;
  const overlap = aDurSec - start;
  if (start < 8 || overlap < 2.5 || overlap > MAX + P) return null;
  // Tvrdý nesoulad tónin: dlouhý překryv by ladil falešně.
  if (keyClash(ta, tb)) return null;
  return {
    startSec: start,
    overlapSec: overlap,
    fadeInSec: Math.max(1.5, Math.min(overlap * 0.5, 4 * T)),
    bpm: Math.round(ta.bpm),
  };
}

/** Analýza skladby přehrávané `rate`× rychleji (atempo): všechny časy a tempo přepočítat. */
export function scaleAnalysis(a: MixAnalysis, rate: number): MixAnalysis {
  const t = (x: number) => x / rate;
  const tempo = a.tempo
    ? {
        ...a.tempo,
        bpm: Math.round(a.tempo.bpm * rate * 10) / 10,
        beatAt: t(a.tempo.beatAt),
        barAt: a.tempo.barAt != null ? t(a.tempo.barAt) : undefined,
      }
    : a.tempo;
  return {
    ...a,
    playEnd: t(a.playEnd),
    startAt: a.startAt != null ? t(a.startAt) : a.startAt,
    introAt: t(a.introAt),
    outroAt: t(a.outroAt),
    mixAt: t(a.mixAt),
    tempo,
  };
}

/**
 * Hned po importu / remasteru: hlasitost, body mixu, tempo a tónina nové skladby.
 * Nikdy neshodí import — chyba se jen zaloguje a analýza se doplní při prvním hraní.
 */
export async function analyzeAfterImport(uuid: string): Promise<void> {
  try {
    const { getTrackDir } = await import("@/lib/library");
    const { resolveFfmpeg } = await import("@/lib/ffmpeg");
    const info = await readTrackInfo(uuid);
    const ffmpeg = await resolveFfmpeg();
    if (!info || !ffmpeg) return;
    const file = path.join(getTrackDir(uuid), info.broadcastFile ?? "track.broadcast.mp3");
    await getMixAnalysis(ffmpeg, file, uuid);
  } catch (err) {
    console.warn("[mix] Analýza po importu selhala:", err instanceof Error ? err.message : err);
  }
  // Kontrola zdraví souboru (klipování, ticho uprostřed, zkrácení, hlasitost) — nikdy nevyhodí.
  if (process.env.RADIO_TRACK_HEALTH !== "0") {
    try {
      const { checkTrackHealth } = await import("@/lib/track-health");
      await checkTrackHealth(uuid, { force: true });
    } catch (err) {
      console.warn("[health] Kontrola po importu selhala:", err instanceof Error ? err.message : err);
    }
  }
}

/** Energie 1–5 ze zvuku; chyba/krátká skladba → null (rotace pak použije odhad žánru). */
export async function computeEnergy(ffmpegPath: string, filepath: string, playEnd: number): Promise<number | null> {
  try {
    const f = await detectEnergyFeatures(ffmpegPath, filepath, playEnd);
    return f ? energyScore(f) : null;
  } catch {
    return null;
  }
}
