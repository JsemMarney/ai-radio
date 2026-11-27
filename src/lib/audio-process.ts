import { execFile, spawn } from "node:child_process";
import { chmod, copyFile, mkdtemp, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";
import { BROADCAST_FILENAME } from "@/lib/library";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { probeDuration, mp3EncodeArgs } from "@/lib/ffmpeg";
import {
  computePairFade,
  computeTailFade,
  pairCrossfadeStartSec,
} from "@/lib/fade-math";

const execFileAsync = promisify(execFile);

let lowPrio: { base: string; path: Promise<string> } | null = null;

/**
 * ffmpeg s nízkou prioritou pro remaster / analýzy (nesmí rušit živé vysílání).
 * Linux/macOS: wrapper skript přes `nice -n 10` (exec → stejné PID, kill funguje). Windows /
 * bez `nice` / nefunkční wrapper → obyčejný ffmpeg. RADIO_ANALYSIS_NICE=0 vypne.
 */
export function lowPriorityFfmpeg(ffmpeg: string): Promise<string> {
  if (lowPrio?.base === ffmpeg) return lowPrio.path;
  const resolved = (async (): Promise<string> => {
    if (process.platform === "win32" || process.env.RADIO_ANALYSIS_NICE === "0") return ffmpeg;
    const nice = ["/usr/bin/nice", "/bin/nice"].find((p) => existsSync(p));
    if (!nice) return ffmpeg;
    try {
      const dir = await mkdtemp(path.join(os.tmpdir(), "ai-radio-nice-"));
      const script = path.join(dir, "ffmpeg-nice");
      const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
      await writeFile(script, `#!/bin/sh\nexec ${q(nice)} -n 10 ${q(ffmpeg)} "$@"\n`, { mode: 0o755 });
      await chmod(script, 0o755);
      // Ověřit, že jde spustit (tmp může být noexec) — jinak zpět na obyčejný ffmpeg.
      await execFileAsync(script, ["-hide_banner", "-version"], { timeout: 10_000 });
      return script;
    } catch {
      return ffmpeg;
    }
  })();
  lowPrio = { base: ffmpeg, path: resolved };
  return resolved;
}

export type AudioTrim = {
  trimStart: number;
  trimEnd: number;
  playDuration: number;
};

/** Presety křivky crossfade (ffmpeg acrossfade c1/c2). */
export type CrossfadeCurvePreset =
  | "equalpower"
  | "linear"
  | "tri"
  | "exp"
  | "log"
  | "qsin";

export type AudioProcessSettings = {
  silenceThresholdDb: number;
  silenceMinSec: number;
  crossfadeCurve: CrossfadeCurvePreset;
  normalize: boolean;
  trimSilence: boolean;
  /** Usek na přesnou délku skladby dle Spotify (bez YT intro/outro). */
  catalogAlign: boolean;
  /** Chytřejší ořez intra videoklipu (nástup hudby z obálky hlasitosti); RADIO_INTRO_TRIM=0 vypne. */
  introTrim: boolean;
};

function normalizeCrossfadePreset(raw: string): CrossfadeCurvePreset {
  const key = raw.trim().toLowerCase();
  if (key === "ep" || key === "constantpower" || key === "equal-power") {
    return "equalpower";
  }
  if (key === "linear") return "linear";
  const valid = new Set<CrossfadeCurvePreset>([
    "equalpower",
    "linear",
    "tri",
    "exp",
    "log",
    "qsin",
  ]);
  if (valid.has(key as CrossfadeCurvePreset)) {
    return key as CrossfadeCurvePreset;
  }
  return "equalpower";
}

/** Equal Power = hsin/hsin — konstantní hlasitost uprostřed přechodu. */
export function resolveCrossfadeCurves(
  settings = getAudioProcessSettings(),
): { c1: string; c2: string } {
  switch (settings.crossfadeCurve) {
    case "linear":
    case "tri":
      return { c1: "tri", c2: "tri" };
    case "exp":
      return { c1: "exp", c2: "log" };
    case "log":
      return { c1: "log", c2: "log" };
    case "qsin":
      return { c1: "qsin", c2: "qsin" };
    case "equalpower":
    default:
      return { c1: "hsin", c2: "hsin" };
  }
}

export function getAudioProcessSettings(): AudioProcessSettings {
  const threshold = Number(process.env.RADIO_SILENCE_THRESHOLD ?? -42);
  const minSec = Number(process.env.RADIO_SILENCE_MIN_SEC ?? 0.25);
  const curve = normalizeCrossfadePreset(
    process.env.RADIO_CROSSFADE_CURVE ?? "equalpower",
  );

  return {
    silenceThresholdDb: Number.isFinite(threshold) ? threshold : -42,
    silenceMinSec: Number.isFinite(minSec) && minSec > 0 ? minSec : 0.25,
    crossfadeCurve: curve,
    normalize: process.env.RADIO_AUDIO_NORMALIZE !== "0",
    trimSilence: process.env.RADIO_SILENCE_TRIM !== "0",
    catalogAlign: process.env.RADIO_CATALOG_ALIGN !== "0",
    introTrim: process.env.RADIO_INTRO_TRIM !== "0",
  };
}

export async function probeSilenceBoundaries(
  filepath: string,
  ffmpeg: string,
  settings = getAudioProcessSettings(),
): Promise<AudioTrim> {
  const duration = (await probeDuration(filepath)) ?? 0;
  if (duration <= 0) {
    return { trimStart: 0, trimEnd: 0, playDuration: 0 };
  }

  const noise = `${settings.silenceThresholdDb}dB`;
  const minD = settings.silenceMinSec;

  let stderr = "";
  try {
    const result = await execFileAsync(
      await lowPriorityFfmpeg(ffmpeg),
      [
        "-hide_banner",
        "-threads",
        "1",
        "-i",
        filepath,
        "-af",
        `silencedetect=noise=${noise}:d=${minD}`,
        "-f",
        "null",
        "-",
      ],
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
    );
    stderr = String(result.stderr ?? "");
  } catch (error: unknown) {
    stderr =
      error && typeof error === "object" && "stderr" in error
        ? String((error as { stderr: Buffer }).stderr)
        : "";
  }

  return parseSilenceDetect(stderr, duration, minD);
}

function parseSilenceDetect(
  stderr: string,
  duration: number,
  minGap: number,
): AudioTrim {
  const starts: number[] = [];
  const ends: number[] = [];

  for (const line of stderr.split("\n")) {
    const startMatch = line.match(/silence_start:\s*([\d.]+)/);
    const endMatch = line.match(/silence_end:\s*([\d.]+)/);
    if (startMatch) starts.push(parseFloat(startMatch[1]));
    if (endMatch) ends.push(parseFloat(endMatch[1]));
  }

  let trimStart = 0;
  if (starts.length && starts[0] <= 0.05 && ends.length) {
    trimStart = ends[0];
  }

  let trimEnd = 0;
  const lastStart = starts.at(-1);
  const lastEnd = ends.at(-1);
  if (lastStart !== undefined && lastStart > trimStart + minGap) {
    const tailAfterLastSilence =
      lastEnd !== undefined ? duration - lastEnd : duration - lastStart;
    // Finální ticho / padding — skladba končí na silence_start, ne na kontejneru.
    if (duration - lastStart > 0.5 || tailAfterLastSilence > 0.25) {
      trimEnd = duration - lastStart;
    }
  }

  const playDuration = Math.max(0, duration - trimStart - trimEnd);
  return { trimStart, trimEnd, playDuration };
}

/** Obálka hlasitosti (dB na snímek) — jeden průchod ffmpeg, PCM přes pipe, výpočet v Node. */
export type LoudnessEnvelope = {
  frameSec: number;
  /** RMS v dBFS na snímek (spodní mez −90). */
  db: number[];
};

const ENVELOPE_FRAME_SEC = 0.1;
const ENVELOPE_RATE = 8000;
const ENVELOPE_MAX_SEC = 1200;

export async function probeLoudnessEnvelope(
  filepath: string,
  ffmpeg: string,
): Promise<LoudnessEnvelope | null> {
  const frameLen = Math.round(ENVELOPE_FRAME_SEC * ENVELOPE_RATE);
  const db: number[] = [];
  let sumSq = 0;
  let inFrame = 0;
  let carry: Buffer | null = null;

  const pushSample = (s: number) => {
    sumSq += s * s;
    inFrame += 1;
    if (inFrame >= frameLen) {
      const ms = sumSq / frameLen / (32768 * 32768);
      db.push(ms > 1e-9 ? Math.max(-90, 10 * Math.log10(ms)) : -90);
      sumSq = 0;
      inFrame = 0;
    }
  };

  const niceFfmpeg = await lowPriorityFfmpeg(ffmpeg);
  const ok = await new Promise<boolean>((resolve) => {
    const child = spawn(
      niceFfmpeg,
      [
        "-v",
        "error",
        "-threads",
        "1",
        "-i",
        filepath,
        "-t",
        String(ENVELOPE_MAX_SEC),
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(ENVELOPE_RATE),
        "-f",
        "s16le",
        "-",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.stdout.on("data", (chunk: Buffer) => {
      const buf: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
      const even = buf.length - (buf.length % 2);
      for (let i = 0; i < even; i += 2) pushSample(buf.readInt16LE(i));
      carry = even < buf.length ? buf.subarray(even) : null;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });

  if (!ok || db.length < 10) return null;
  return { frameSec: ENVELOPE_FRAME_SEC, db };
}

function medianOf(values: number[]): number {
  if (values.length === 0) return -90;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function percentileOf(values: number[], p: number): number {
  if (values.length === 0) return -90;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
}

/** Střední hlasitost (dB, výkonový průměr) okna [startSec, startSec+lenSec); null mimo obálku. */
function windowMeanDb(
  env: LoudnessEnvelope,
  startSec: number,
  lenSec: number,
): number | null {
  const a = Math.round(startSec / env.frameSec);
  const b = Math.round((startSec + lenSec) / env.frameSec);
  if (a < 0 || b > env.db.length || b <= a) return null;
  let sum = 0;
  for (let i = a; i < b; i += 1) sum += 10 ** (env.db[i]! / 10);
  return 10 * Math.log10(Math.max(sum / (b - a), 1e-9));
}

export type IntroOnset = {
  /** Kde ořezat (s) — nízký bod těsně před nástupem. */
  trimStart: number;
  /** Přesný nástup hudby (s). */
  onset: number;
  /** Skok hlasitosti před → po (dB). */
  jumpDb: number;
  beforeDb: number;
  afterDb: number;
};

export type IntroDetectOptions = {
  /** Nejpozdější možný trimStart (s). */
  maxStart: number;
  /** Min. skok hlasitosti (dB). */
  minJumpDb: number;
  /** Úvod musí být o tolik dB pod referenční hlasitostí skladby. */
  minBelowRefDb: number;
  /** Min. délka úvodu (s); nástupy dřív se ignorují. */
  minIntroSec: number;
};

/**
 * Hledá největší trvalý vzestup hlasitosti (median před/po) v [minIntroSec, maxStart].
 * Vrací null, pokud si není dost jistý — pak se nemá řezat.
 */
export function detectIntroOnset(
  env: LoudnessEnvelope,
  opts: IntroDetectOptions,
): IntroOnset | null {
  const fs = env.frameSec;
  const n = env.db.length;
  const ref = percentileOf(env.db, 0.8);
  const win = Math.round(3 / fs);
  const sustain = Math.round(8 / fs);
  const first = Math.max(1, Math.round(opts.minIntroSec / fs));
  const last = Math.min(Math.round(opts.maxStart / fs) + win, n - win - 1);
  if (last <= first) return null;

  type Cand = { i: number; jump: number; before: number; after: number };
  const cands: Cand[] = [];
  for (let i = first; i <= last; i += 2) {
    const before = medianOf(env.db.slice(Math.max(0, i - win), i));
    const after = medianOf(env.db.slice(i, i + win));
    const afterLong = medianOf(env.db.slice(i, Math.min(n, i + sustain)));
    const jump = after - before;
    if (jump < opts.minJumpDb) continue;
    if (afterLong < ref - 9) continue; // po nástupu musí být hudební úroveň
    if (before > ref - opts.minBelowRefDb) continue;
    cands.push({ i, jump, before, after });
  }
  if (cands.length === 0) return null;

  const bestJump = Math.max(...cands.map((c) => c.jump));
  // Nejranější kandidát s téměř maximálním skokem (intro je vždy před hlavní skladbou).
  const pick = cands.find(
    (c) => c.jump >= bestJump - 3 && c.jump >= bestJump * 0.75,
  )!;

  const thr = (pick.before + pick.after) / 2;
  let onsetI = -1;
  const from = Math.max(0, pick.i - Math.round(2 / fs));
  const to = Math.min(n - 6, pick.i + Math.round(3 / fs));
  for (let i = from; i <= to; i += 1) {
    let allAbove = true;
    for (let k = 0; k < 5; k += 1) {
      if (env.db[i + k]! < thr) {
        allAbove = false;
        break;
      }
    }
    if (allAbove) {
      onsetI = i;
      break;
    }
  }
  if (onsetI < 0) return null;

  // Řez v klidu těsně před nástupem: poslední snímek do +3 dB od minima (neřezat doprostřed taktu / slova).
  const lo = Math.max(0, onsetI - Math.round(0.8 / fs));
  let minDb = Infinity;
  for (let i = lo; i <= onsetI; i += 1) minDb = Math.min(minDb, env.db[i]!);
  let cutI = onsetI;
  for (let i = onsetI; i >= lo; i -= 1) {
    if (env.db[i]! <= minDb + 3) {
      cutI = i;
      break;
    }
  }
  const trimStart = Math.max(0, cutI * fs);
  if (trimStart > opts.maxStart) return null;
  return {
    trimStart,
    onset: onsetI * fs,
    jumpDb: pick.jump,
    beforeDb: pick.before,
    afterDb: pick.after,
  };
}

export type SongStartDecision = {
  trimStart: number;
  trimEnd: number;
  method: "onset" | "window" | "conservative-onset" | "none";
  onset?: IntroOnset;
};

/** Okno délky katalogu podle podobnosti hlasitosti (záloha, když nástup není jistý). */
export function windowByLoudness(
  env: LoudnessEnvelope,
  probedDuration: number,
  catalogDuration: number,
): { trimStart: number; trimEnd: number } {
  if (probedDuration <= catalogDuration + 1) {
    return {
      trimStart: 0,
      trimEnd: Math.max(0, probedDuration - catalogDuration),
    };
  }
  const maxStart = probedDuration - catalogDuration;
  const refT = Math.min(
    maxStart * 0.35 + catalogDuration * 0.4,
    probedDuration - 6,
  );
  const refVals = [0, 3, 6]
    .map((o) => windowMeanDb(env, refT + o, 1))
    .filter((v): v is number => v !== null);
  const refMean =
    refVals.length > 0
      ? refVals.reduce((a, b) => a + b, 0) / refVals.length
      : -17;

  let bestStart = 0;
  let bestScore = -Infinity;
  for (let start = 0; start <= maxStart; start += 2) {
    const head = windowMeanDb(env, start, 1);
    const mid = windowMeanDb(env, start + catalogDuration * 0.45, 1);
    const tail = windowMeanDb(env, start + catalogDuration - 3, 1);
    if (head === null || mid === null || tail === null) continue;
    const match =
      -Math.abs(head - refMean) -
      Math.abs(mid - refMean) -
      Math.abs(tail - refMean);
    const body = -(Math.abs(head - mid) + Math.abs(mid - tail));
    const score = match + body * 0.35;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  return {
    trimStart: bestStart,
    trimEnd: Math.max(0, probedDuration - bestStart - catalogDuration),
  };
}

/** Horní meze ořezu začátku bez katalogu (s a podíl délky); výsledek vždy ≥ MIN_RESULT_SEC. */
const NOCATALOG_MAX_START_SEC = 45;
const NOCATALOG_MAX_START_FRAC = 0.25;
const MIN_RESULT_SEC = 30;
const CATALOG_MAX_DELTA_SEC = 75;

function conservativeOpts(
  probedDuration: number,
  minJumpDb: number,
): IntroDetectOptions {
  return {
    maxStart: Math.min(
      NOCATALOG_MAX_START_SEC,
      probedDuration * NOCATALOG_MAX_START_FRAC,
      probedDuration - MIN_RESULT_SEC,
    ),
    minJumpDb,
    minBelowRefDb: minJumpDb,
    minIntroSec: 3,
  };
}

/**
 * Rozhodne, kde začíná skladba. Čistá funkce nad obálkou (testovatelná bez ffmpeg).
 * Při nejistotě: s katalogem záložní okno podle hlasitosti (staré chování), bez katalogu neřeže.
 */
export function decideSongStart(
  env: LoudnessEnvelope,
  probedDuration: number,
  catalogDuration: number | null | undefined,
  opts: { introTrim: boolean; catalogAlign: boolean },
): SongStartDecision {
  const hasCatalog = !!catalogDuration && catalogDuration > 20;
  const delta = hasCatalog ? probedDuration - catalogDuration! : 0;

  if (hasCatalog && opts.catalogAlign && delta > 1) {
    if (opts.introTrim && delta <= CATALOG_MAX_DELTA_SEC) {
      const onset = detectIntroOnset(env, {
        maxStart: Math.min(delta + 1.5, probedDuration - MIN_RESULT_SEC),
        minJumpDb: 12,
        minBelowRefDb: 8,
        minIntroSec: 1.5,
      });
      if (onset && probedDuration - onset.trimStart >= MIN_RESULT_SEC) {
        let trimEnd = Math.max(
          0,
          probedDuration - onset.trimStart - catalogDuration!,
        );
        // Nikdy neuříznout hudbu: když by řezaný konec byl ještě hlasitý, konec nechat.
        if (trimEnd > 0.5) {
          const cutAt = probedDuration - trimEnd;
          const ref = percentileOf(env.db, 0.8);
          const tailDb = windowMeanDb(env, cutAt, Math.min(2, trimEnd));
          if (tailDb !== null && tailDb > ref - 6) trimEnd = 0;
        }
        return { trimStart: onset.trimStart, trimEnd, method: "onset", onset };
      }
    }
    const w = windowByLoudness(env, probedDuration, catalogDuration!);
    return { ...w, method: "window" };
  }

  // Zdroj ≈ katalog nebo bez katalogu: jen konzervativní detekce dlouhého ne-hudebního intra.
  // Zdroj ≈ katalog: žádné ořezávání konce (jako dřív).
  const align = { trimStart: 0, trimEnd: 0 };
  if (opts.introTrim) {
    const onset = detectIntroOnset(
      env,
      conservativeOpts(probedDuration, hasCatalog ? 20 : 15),
    );
    if (onset) {
      return {
        trimStart: onset.trimStart,
        trimEnd: align.trimEnd,
        method: "conservative-onset",
        onset,
      };
    }
  }
  return { ...align, method: "none" };
}

/** Najde okno délky Spotify — jen samotná skladba, bez YT balastu na začátku/konci. */
export async function probeBestSongWindow(
  filepath: string,
  ffmpeg: string,
  probedDuration: number,
  catalogDuration: number,
  settings = getAudioProcessSettings(),
): Promise<{ trimStart: number; trimEnd: number }> {
  if (probedDuration <= catalogDuration + 1) {
    return {
      trimStart: 0,
      trimEnd: Math.max(0, probedDuration - catalogDuration),
    };
  }
  const env = await probeLoudnessEnvelope(filepath, ffmpeg);
  if (!env) return { trimStart: 0, trimEnd: 0 };
  const d = decideSongStart(env, probedDuration, catalogDuration, {
    introTrim: settings.introTrim,
    catalogAlign: true,
  });
  return { trimStart: d.trimStart, trimEnd: d.trimEnd };
}

/** Délka slyšitelného audia (bez koncového ticha / MP3 paddingu). */
export async function probePlayableDuration(
  filepath: string,
  ffmpeg: string,
  settings = getAudioProcessSettings(),
): Promise<number> {
  const container = (await probeDuration(filepath)) ?? 0;
  if (container <= 0) return 0;

  const { trimStart, trimEnd, playDuration } = await probeSilenceBoundaries(
    filepath,
    ffmpeg,
    settings,
  );
  const end = container - trimEnd;
  if (end > trimStart + 0.5) return end;
  if (playDuration > 0.5) return trimStart + playDuration;
  return container;
}

export function buildEnhanceFilter(settings = getAudioProcessSettings()): string {
  const parts: string[] = [
    "highpass=f=35",
    "lowpass=f=18000",
    "deesser=i=0.25",
  ];

  if (settings.trimSilence) {
    const th = `${settings.silenceThresholdDb}dB`;
    const d = settings.silenceMinSec;
    // Pouze úvodní ticho — stop_periods=1 občas zničí celou skladbu (~1 s výstup).
    parts.push(
      `silenceremove=start_periods=1:start_duration=${d}:start_threshold=${th}:stop_periods=0:detection=peak`,
    );
  }

  if (settings.normalize) {
    parts.push(
      "acompressor=threshold=-22dB:ratio=2.5:attack=8:release=120:makeup=1.5",
      "loudnorm=I=-16:TP=-1.5:LRA=8",
      "alimiter=limit=-0.5dB:attack=3:release=80",
    );
  }

  return parts.join(",");
}

export function getCutFadeSec(): number {
  const raw = Number(process.env.RADIO_CUT_FADE_SEC ?? 0.12);
  return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 1) : 0.12;
}

/** Hlasitost odcházející skladby při crossfade (0–1). Nižší = víc ducking. */
export function getDuckVolume(): number {
  const db = Number(process.env.RADIO_DUCKING_DB ?? 2.5);
  const clamped = Number.isFinite(db) ? Math.min(Math.max(db, 0), 12) : 2.5;
  return Math.pow(10, -clamped / 20);
}

export type JingleConfig = {
  path: string | null;
  everyNTracks: number;
};

export function getJingleConfig(): JingleConfig {
  const raw = process.env.RADIO_JINGLE_PATH?.trim();
  const every = Number(process.env.RADIO_JINGLE_EVERY ?? 4);
  let resolved: string | null = null;
  if (raw) {
    if (existsSync(raw)) resolved = path.resolve(raw);
    else {
      const fromCwd = path.join(process.cwd(), raw);
      if (existsSync(fromCwd)) resolved = fromCwd;
    }
  }
  return {
    path: resolved,
    everyNTracks: Number.isFinite(every) && every > 0 ? Math.floor(every) : 4,
  };
}

export type MidsongConfig = {
  paths: string[];
  minTracks: number;
  maxTracks: number;
  chance: number;
  fadeSec: number;
};

export function randomMidsongInterval(config: MidsongConfig): number {
  const min = Math.max(1, config.minTracks);
  const max = Math.max(min, config.maxTracks);
  return min + Math.floor(Math.random() * (max - min + 1));
}

function resolveMediaPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (existsSync(trimmed)) return path.resolve(trimmed);
  const fromCwd = path.join(process.cwd(), trimmed);
  if (existsSync(fromCwd)) return fromCwd;
  return null;
}

/** Krátké stinger mezihry (MIDSONGS) mezi skladbami — fade out/in. */
export function getMidsongConfig(): MidsongConfig {
  const fadeRaw = Number(
    process.env.RADIO_MIDSONG_FADE_SEC ?? process.env.RADIO_CROSSFADE_SEC ?? 4,
  );
  const minRaw = Number(process.env.RADIO_MIDSONG_MIN_TRACKS ?? 3);
  const maxRaw = Number(process.env.RADIO_MIDSONG_MAX_TRACKS ?? 6);
  const legacyEvery = Number(process.env.RADIO_MIDSONG_EVERY ?? 0);
  const chance = Number(process.env.RADIO_MIDSONG_CHANCE ?? 1);

  const paths: string[] = [];
  const raw = process.env.RADIO_MIDSONG_PATH?.trim();
  if (raw) {
    for (const part of raw.split(",")) {
      const resolved = resolveMediaPath(part);
      if (resolved) paths.push(resolved);
    }
  }

  if (!paths.length) {
    const dir = path.join(process.cwd(), "public");
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (/^MIDSONGS-.+\.(wav|mp3|m4a|flac)$/i.test(name)) {
          paths.push(path.join(dir, name));
        }
      }
    }
  }

  let minTracks =
    Number.isFinite(minRaw) && minRaw > 0 ? Math.floor(minRaw) : 3;
  let maxTracks =
    Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 6;
  if (Number.isFinite(legacyEvery) && legacyEvery > 0) {
    minTracks = Math.floor(legacyEvery);
    maxTracks = Math.floor(legacyEvery);
  }
  if (maxTracks < minTracks) maxTracks = minTracks;

  return {
    paths,
    minTracks,
    maxTracks,
    chance:
      Number.isFinite(chance) && chance >= 0
        ? Math.min(chance, 1)
        : 1,
    fadeSec:
      Number.isFinite(fadeRaw) && fadeRaw > 0 ? Math.min(fadeRaw, 12) : 4,
  };
}

export function pickMidsongPath(config: MidsongConfig): string | null {
  if (!config.paths.length) return null;
  const idx = Math.floor(Math.random() * config.paths.length);
  return config.paths[idx] ?? null;
}

const LIVE_LIMITER = "alimiter=limit=0.95:attack=5:release=50:level=0";

export function buildTailLinearFadeFilter(dur: number, fadeSec: number): string {
  const fade = computeTailFade(dur, fadeSec);
  if (fade <= 0.05) {
    return `[0:a]${DECODE_STEREO}[aout]`;
  }
  const st = Math.max(0, dur - fade).toFixed(3);
  const d = fade.toFixed(3);
  return `[0:a]${DECODE_STEREO},afade=t=out:st=${st}:d=${d}:curve=hsin[aout]`;
}

export function buildHeadLinearFadeFilter(fadeSec: number): string {
  const fade = Math.max(0.05, Math.min(fadeSec, 8));
  const d = fade.toFixed(3);
  return `[0:a]${DECODE_STEREO},afade=t=in:st=0:d=${d}:curve=hsin[aout]`;
}

export type MidsongPreviewTiming = {
  fade: number;
  leadSec: number;
  tailAStart: number;
  headBSec: number;
  duration: number;
  resumeOffsetSec: number;
};

/** Načasování live testu: konec A → midsong → začátek B. */
export function getMidsongPreviewTiming(
  durA: number,
  durB: number,
  midsongDur: number,
  fadeSec: number,
): MidsongPreviewTiming {
  const fade = computeTailFade(Math.min(durA, 120), fadeSec);
  const leadSec = Math.min(14, Math.max(5, fade + 4));
  const tailAStart = Math.max(0, durA - leadSec);
  const headBSec = Math.min(18, Math.max(8, fade + 6));
  const duration = leadSec + midsongDur + headBSec;
  return {
    fade,
    leadSec,
    tailAStart,
    headBSec,
    duration,
    resumeOffsetSec: Math.min(headBSec, durB),
  };
}

export function buildMidsongPreviewFilterGraph(
  timing: MidsongPreviewTiming,
  durA: number,
  midsongDur: number,
): string {
  const segmentA = Math.max(0.1, durA - timing.tailAStart);
  const fade = computeTailFade(segmentA, timing.fade);
  const fadeOutSt = Math.max(0, segmentA - fade).toFixed(3);
  const fd = fade.toFixed(3);
  const fdIn = Math.max(0.05, fade).toFixed(3);
  const start = timing.tailAStart.toFixed(3);
  const head = timing.headBSec.toFixed(3);
  const mid = midsongDur.toFixed(3);

  return [
    `[0:a]${DECODE_STEREO},atrim=start=${start},asetpts=PTS-STARTPTS,afade=t=out:st=${fadeOutSt}:d=${fd}:curve=tri[a0]`,
    `[1:a]${DECODE_STEREO},atrim=0:${mid},asetpts=PTS-STARTPTS[m0]`,
    `[2:a]${DECODE_STEREO},atrim=0:${head},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${fdIn}:curve=tri[b0]`,
    `[a0][m0][b0]concat=n=3:v=0:a=1[aout]`,
  ].join(";");
}

const DECODE_STEREO =
  "aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo";

export { computePairFade, computeTailFade, pairCrossfadeStartSec };

export type TransitionPreviewTiming = {
  fade: number;
  leadSec: number;
  startA: number;
  effectiveDurA: number;
  tailBSec: number;
  duration: number;
  resumeOffsetSec: number;
};

/** Načasování ukázky přechodu (live test / náhled). */
export function getTransitionPreviewTiming(
  durA: number,
  durB: number,
  fadeSec: number,
): TransitionPreviewTiming {
  const fade = computePairFade(durA, durB, fadeSec);
  const leadSec = Math.min(12, Math.max(4, fade + 3));
  const startA = Math.max(0, durA - fade - leadSec);
  const effectiveDurA = durA - startA;
  const tailBSec = Math.min(20, Math.max(8, fade + 5));
  const duration = Math.min(effectiveDurA + tailBSec, leadSec + fade + tailBSec);
  return {
    fade,
    leadSec,
    startA,
    effectiveDurA,
    tailBSec,
    duration,
    resumeOffsetSec: fade + tailBSec,
  };
}

/** @deprecated — použij buildPairCrossfadeFilterGraph + resolveCrossfadeCurves. */
export function buildCrossfadeFilterGraph(
  fadeSec: number,
  settings = getAudioProcessSettings(),
): string {
  const d = fadeSec.toFixed(3);
  const { c1, c2 } = resolveCrossfadeCurves(settings);

  return `[0:a][1:a]acrossfade=d=${d}:c1=${c1}:c2=${c2}[aout]`;
}

/**
 * Celý průběh A → B: acrossfade na konci A a začátku B (bez concat/atrim hacků).
 * Výstup ≈ durA + durB − fade.
 */
export function buildPairCrossfadeFilterGraph(
  durA: number,
  durB: number,
  fadeSec: number,
  settings = getAudioProcessSettings(),
): string {
  const fade = computePairFade(durA, durB, fadeSec);
  const d = fade.toFixed(3);
  const { c1, c2 } = resolveCrossfadeCurves(settings);

  if (fade <= 0.05) {
    return `[0:a]${DECODE_STEREO}[aout]`;
  }

  return [
    `[0:a]${DECODE_STEREO}[aa]`,
    `[1:a]${DECODE_STEREO}[bb]`,
    `[aa][bb]acrossfade=d=${d}:c1=${c1}:c2=${c2}[xf]`,
    `[xf]${LIVE_LIMITER}[aout]`,
  ].join(";");
}

/** Jeden ffmpeg průběh: skladba A → stinger → skladba B (bez mezer mezi segmenty). */
export function buildMidsongPairFilterGraph(
  durA: number,
  durB: number,
  midsongDur: number,
  fadeSec: number,
): string {
  const fadeOut = computeTailFade(durA, fadeSec);
  const fadeIn = Math.max(0.05, Math.min(fadeSec, durB * 0.35, durB - 0.25));
  const midFade = Math.min(1.2, midsongDur * 0.25, fadeSec);
  const stOut = Math.max(0, durA - fadeOut).toFixed(3);
  const fdOut = fadeOut.toFixed(3);
  const midOutSt = Math.max(0, midsongDur - midFade).toFixed(3);
  const midFd = midFade.toFixed(3);
  const fdIn = fadeIn.toFixed(3);

  return [
    `[0:a]${DECODE_STEREO},afade=t=out:st=${stOut}:d=${fdOut}:curve=hsin[a0]`,
    `[1:a]${DECODE_STEREO},afade=t=in:st=0:d=${midFd}:curve=hsin,afade=t=out:st=${midOutSt}:d=${midFd}:curve=hsin[m0]`,
    `[2:a]${DECODE_STEREO},afade=t=in:st=0:d=${fdIn}:curve=hsin[b0]`,
    `[a0][m0][b0]concat=n=3:v=0:a=1[cat]`,
    `[cat]${LIVE_LIMITER}[aout]`,
  ].join(";");
}

/**
 * Live přechod od startA: konec A → midsong → celá skladba B.
 * (První část A už byla přehrána raw streamem.)
 */
export function buildMidsongLiveTransitionFilterGraph(
  startA: number,
  durA: number,
  midsongDur: number,
  fadeSec: number,
): string {
  const segmentA = Math.max(0.1, durA - startA);
  const fadeOut = computeTailFade(segmentA, fadeSec);
  const fadeOutSt = Math.max(0, segmentA - fadeOut).toFixed(3);
  const fdOut = fadeOut.toFixed(3);
  const midFade = Math.min(1.2, midsongDur * 0.25, fadeSec);
  const midFd = midFade.toFixed(3);
  const midOutSt = Math.max(0, midsongDur - midFade).toFixed(3);
  const fdIn = Math.max(0.05, Math.min(fadeSec, fadeSec)).toFixed(3);
  const start = Math.max(0, startA).toFixed(3);

  return [
    `[0:a]${DECODE_STEREO},atrim=start=${start},asetpts=PTS-STARTPTS,afade=t=out:st=${fadeOutSt}:d=${fdOut}:curve=hsin[a0]`,
    `[1:a]${DECODE_STEREO},afade=t=in:st=0:d=${midFd}:curve=hsin,afade=t=out:st=${midOutSt}:d=${midFd}:curve=hsin[m0]`,
    `[2:a]${DECODE_STEREO},afade=t=in:st=0:d=${fdIn}:curve=hsin[b0]`,
    `[a0][m0][b0]concat=n=3:v=0:a=1[cat]`,
    `[cat]${LIVE_LIMITER}[aout]`,
  ].join(";");
}

/** Crossfade od startA — první část A už hraje z raw streamu. */
export function buildCrossfadeFromFilterGraph(
  startA: number,
  durA: number,
  durB: number,
  fadeSec: number,
  settings = getAudioProcessSettings(),
): string {
  const tailA = Math.max(0.1, durA - startA);
  const fade = computePairFade(tailA, durB, fadeSec);
  const d = fade.toFixed(3);
  const { c1, c2 } = resolveCrossfadeCurves(settings);
  const start = Math.max(0, startA).toFixed(3);

  if (fade <= 0.05) {
    return `[1:a]${DECODE_STEREO}[aout]`;
  }

  return [
    `[0:a]${DECODE_STEREO},atrim=start=${start},asetpts=PTS-STARTPTS[aa]`,
    `[1:a]${DECODE_STEREO}[bb]`,
    `[aa][bb]acrossfade=d=${d}:c1=${c1}:c2=${c2}[xf]`,
    `[xf]${LIVE_LIMITER}[aout]`,
  ].join(";");
}

/**
 * Náhled / test přechodu — konec skladby A (od startA) plynule do B.
 */
export function buildTransitionPreviewFilterGraph(
  startA: number,
  durA: number,
  durB: number,
  fadeSec: number,
  settings = getAudioProcessSettings(),
): string {
  const effectiveLen = Math.max(0, durA - startA);
  const fade = computePairFade(effectiveLen, durB, fadeSec);
  const d = fade.toFixed(3);
  const { c1, c2 } = resolveCrossfadeCurves(settings);
  const start = Math.max(0, startA).toFixed(3);

  return [
    `[0:a]${DECODE_STEREO},atrim=${start},asetpts=PTS-STARTPTS[aa]`,
    `[1:a]${DECODE_STEREO}[bb]`,
    `[aa][bb]acrossfade=d=${d}:c1=${c1}:c2=${c2}[aout]`,
  ].join(";");
}

/** @deprecated — plný enhance chain; pro crossfade už stačí pre-render. */
export function buildCrossfadeFilterGraphLegacy(
  fadeSec: number,
  settings = getAudioProcessSettings(),
): string {
  const d = fadeSec.toFixed(3);
  const c2 = settings.crossfadeCurve;
  const enhance = buildEnhanceFilter({ ...settings, trimSilence: false });
  const duck = getDuckVolume().toFixed(4);

  return (
    `[0:a]${enhance},volume=${duck}[a0];` +
    `[1:a]${enhance}[a1];` +
    `[a0][a1]acrossfade=d=${d}:c1=exp:c2=${c2}[aout]`
  );
}

export function buildStreamFilter(): string | null {
  return null;
}

export function buildCutTransitionFilter(
  fadeOutSec: number,
  durationSec: number,
): string | null {
  if (fadeOutSec <= 0) return null;
  const outStart = Math.max(0, durationSec - fadeOutSec);
  return `afade=t=out:st=${outStart.toFixed(3)}:d=${fadeOutSec.toFixed(3)}`;
}

export function buildFadeInFilter(fadeInSec: number): string | null {
  if (fadeInSec <= 0) return null;
  return `afade=t=in:st=0:d=${fadeInSec.toFixed(3)}`;
}

export async function masterTrackFile(
  inputPath: string,
  outputPath: string,
  ffmpeg: string,
  settings = getAudioProcessSettings(),
  catalogDuration?: number | null,
): Promise<AudioTrim> {
  const before = (await probeDuration(inputPath)) ?? 0;
  const boundaries = settings.trimSilence
    ? await probeSilenceBoundaries(inputPath, ffmpeg, settings)
    : { trimStart: 0, trimEnd: 0, playDuration: before };

  let trimStart = Math.max(0, boundaries.trimStart);
  let trimEnd = Math.max(0, boundaries.trimEnd);

  const wantCatalog = !!(
    settings.catalogAlign &&
    catalogDuration &&
    catalogDuration > 20
  );
  if (before > 20 && (wantCatalog || settings.introTrim)) {
    const env = await probeLoudnessEnvelope(inputPath, ffmpeg);
    if (env) {
      const decision = decideSongStart(
        env,
        before,
        catalogDuration,
        { introTrim: settings.introTrim, catalogAlign: settings.catalogAlign },
      );
      trimStart = Math.max(trimStart, decision.trimStart);
      trimEnd = Math.max(trimEnd, decision.trimEnd);
    }
  }

  const tempPath = `${outputPath}.tmp.mp3`;
  const playDuration = Math.max(0, before - trimStart - trimEnd);

  const args = ["-y", "-threads", "1"];
  if (trimStart > 0.01) args.push("-ss", String(trimStart));
  args.push(
    "-i",
    inputPath,
    ...(playDuration > 0.5 ? ["-t", String(playDuration)] : []),
    "-vn",
    "-af",
    // Krátký fade-in jen po ořezu začátku (řez uvnitř zdroje by jinak lupl).
    (trimStart > 0.01 ? "afade=t=in:st=0:d=0.05," : "") +
      buildEnhanceFilter(settings),
    ...mp3EncodeArgs(undefined, tempPath),
  );

  try {
    await execFileAsync(await lowPriorityFfmpeg(ffmpeg), args, { timeout: 600_000 });
  } catch (error) {
    // Spadlý / zabitý (timeout) ffmpeg nechá rozepsaný .tmp — neuklizený by ležel napořád.
    await unlink(tempPath).catch(() => {});
    throw error;
  }

  const after = (await probeDuration(tempPath)) ?? 0;
  const expected = playDuration > 0 ? playDuration : before;
  if (expected > 15 && after < expected * 0.5) {
    await unlink(tempPath).catch(() => {});
    throw new Error(
      `Remaster výstup příliš krátký (${after.toFixed(1)} s, očekáváno ~${expected.toFixed(0)} s)`,
    );
  }

  await rename(tempPath, outputPath);

  return {
    trimStart,
    // Skutečně použitý ořez konce (max z ticha a rozhodnutí o začátku skladby), ne jen ze silencedetect.
    trimEnd,
    playDuration: after > 0 ? after : expected,
  };
}

/** Pre-render: mastered MP3 + kopie jako broadcast soubor. */
export async function renderBroadcastFile(
  inputPath: string,
  trackDir: string,
  ffmpeg: string,
  settings = getAudioProcessSettings(),
  catalogDuration?: number | null,
): Promise<{ masterPath: string; broadcastPath: string; trim: AudioTrim }> {
  const masterPath = `${trackDir}/track.mp3`;
  const broadcastPath = `${trackDir}/${BROADCAST_FILENAME}`;

  const trim = await masterTrackFile(
    inputPath,
    masterPath,
    ffmpeg,
    settings,
    catalogDuration,
  );
  // Engine / PcmDeck může broadcast soubor číst souběžně → kopie do tmp a atomický rename.
  const tmpBroadcast = `${broadcastPath}.tmp`;
  try {
    await copyFile(masterPath, tmpBroadcast);
    await rename(tmpBroadcast, broadcastPath);
  } catch (err) {
    await unlink(tmpBroadcast).catch(() => {});
    throw err;
  }

  return { masterPath, broadcastPath, trim };
}

