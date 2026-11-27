import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { getTrackDir, readTrackInfo, resolveAudioPath, updateTrackInfo, type LibraryTrack } from "@/lib/library";
import type { TrackHealthIssue, TrackHealthOverride, TrackHealthSeverity, TrackHealthSummary } from "@/lib/types";
import { c, radioLog } from "@/lib/radio-log";

/**
 * Kontrola zdraví skladby po importu / remasteru (a dopočet starým: `npm run analyze -- all`).
 * Jeden průchod ffmpeg přes vysílací soubor: hlasitost + true-peak (ebur128) a PCM 44,1 kHz,
 * ze kterého se spočítá klipování, ticho uprostřed a skutečná délka. Chyby dekodéru ze stderr.
 *
 * mild = jen upozornění ve studiu; severe = rotace skladbu nepouští (radio-playlist getCatalog,
 * RADIO_HEALTH_BLOCK=0 vypne). RADIO_TRACK_HEALTH=0 vypne celou kontrolu po importu.
 */

// ───────────────────────── prahy ─────────────────────────

/** Vzorek „na plné škále“ (|s| ≥ 0,995 ≈ −0,04 dBFS). */
export const CLIP_LEVEL = 0.995;
/** Podíl vzorků na plné škále, od kterého hlásíme klipování (mild). */
export const CLIP_RATIO_MILD = 0.0005;
/** Ploché vrcholy: aspoň tolik po sobě jdoucích vzorků na plné škále = jeden „ořez“. */
export const CLIP_RUN_MIN = 3;
/** Kolik ořezů (běhů) za minutu už je slyšet (mild). */
export const CLIP_RUNS_PER_MIN_MILD = 20;
/** True-peak nad touto hodnotou (dBTP) = mild (vysílací limiter to srovná, ale je to znak špatného masteru). */
export const TRUE_PEAK_MILD_DB = 0.5;

/** Okno pro detekci ticha (s) a práh ticha (RMS dBFS). */
export const SILENCE_WINDOW_SEC = 0.1;
export const SILENCE_DB = -50;
/** Konec skladby: poslední okno nad tímto prahem (jako mix-analysis computeCues). */
export const END_AUDIBLE_DB = -45;
/** Souvislé ticho uvnitř skladby: od 3 s upozornění, od 8 s je to díra ve vysílání (severe). */
export const MID_SILENCE_MILD_SEC = 3;
export const MID_SILENCE_SEVERE_SEC = 8;

/** Zkrácený soubor proti délce z katalogu (Spotify): severe pod 40 % a víc než 30 s chybí (40–88 % je jen mild — často jiná verze). */
export const TRUNC_SEVERE_RATIO = 0.4;
export const TRUNC_SEVERE_MIN_SEC = 30;
/** Mild: pod 88 % a víc než 15 s chybí (často jen jiná / zkrácená verze z YouTube). */
export const TRUNC_MILD_RATIO = 0.88;
export const TRUNC_MILD_MIN_SEC = 15;
/** Soubor kratší než délka po masteringu (playDuration) = poškozený zápis (severe). */
export const PLAY_DURATION_SHORT_SEC = 10;
/** Delší než katalog o 35 % a víc než 60 s (video s intrem / mluvením) — mild. */
export const TOO_LONG_RATIO = 1.35;
export const TOO_LONG_MIN_SEC = 60;
/** Pod touto délkou to není skladba (severe). */
export const MIN_TRACK_SEC = 30;

/** Chyby dekodéru: od 1 řádku mild, od 25 severe. */
export const DECODE_ERRORS_MILD = 1;
export const DECODE_ERRORS_SEVERE = 25;

/** Hlasitost po masteringu (cíl −16 LUFS): mimo rozsah = mild. */
export const LUFS_MIN = -21;
export const LUFS_MAX = -11;

/** Verze kontroly — při změně prahů / výpočtu zvýšit, `npm run analyze` pak přepočítá. */
export const HEALTH_VERSION = 1;

const RATE = 44_100;

export type TrackHealthMetrics = {
  /** Dekódovaná délka (s). */
  durationSec: number;
  lufs: number | null;
  truePeakDb: number | null;
  /** Podíl vzorků na plné škále (0–1). */
  clipRatio: number;
  /** Počet ořezů (běhů ≥ CLIP_RUN_MIN vzorků na plné škále). */
  clipRuns: number;
  /** Nejdelší souvislé ticho uvnitř skladby (s) a kde začíná (s). */
  longestMidSilenceSec: number;
  midSilenceAt: number | null;
  /** Řádky s chybou dekodéru ve stderr ffmpeg. */
  decodeErrors: number;
  decodeErrorSample: string | null;
  /** ffmpeg doběhl s kódem 0. */
  exitOk: boolean;
};

export type TrackHealth = {
  v: number;
  file: string;
  size: number;
  issues: TrackHealthIssue[];
  checkedAt: string;
  metrics: TrackHealthMetrics;
};

/** Očekávané délky z info.json (katalog = Spotify, playDuration = po masteringu). */
export type HealthExpectations = {
  catalogDurationSec?: number | null;
  playDurationSec?: number | null;
};

const fmt = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Čisté vyhodnocení změřených hodnot → seznam problémů (testovatelné bez ffmpeg). */
export function evaluateTrackHealth(m: TrackHealthMetrics, exp: HealthExpectations = {}): TrackHealthIssue[] {
  const issues: TrackHealthIssue[] = [];
  const add = (kind: TrackHealthIssue["kind"], severity: TrackHealthSeverity, detail: string) =>
    issues.push({ kind, severity, detail });

  const dur = m.durationSec;
  if (dur < MIN_TRACK_SEC) {
    add("unreadable", "severe", dur > 0 ? `Dekóduje se jen ${dur.toFixed(1)} s zvuku` : "Soubor nejde dekódovat");
  }

  if (m.decodeErrors >= DECODE_ERRORS_SEVERE || (!m.exitOk && dur < MIN_TRACK_SEC)) {
    add("decode-errors", "severe", `Poškozená data (${m.decodeErrors}× chyba dekodéru${m.decodeErrorSample ? `: ${m.decodeErrorSample}` : ""})`);
  } else if (m.decodeErrors >= DECODE_ERRORS_MILD) {
    add("decode-errors", "mild", `${m.decodeErrors}× chyba dekodéru${m.decodeErrorSample ? ` (${m.decodeErrorSample})` : ""}`);
  }

  const catalog = exp.catalogDurationSec ?? 0;
  const play = exp.playDurationSec ?? 0;
  if (dur >= MIN_TRACK_SEC) {
    if (play > 0 && play - dur > PLAY_DURATION_SHORT_SEC && dur < play * 0.9) {
      add("truncated", "severe", `Soubor je kratší než po masteringu (${fmt(dur)} místo ${fmt(play)})`);
    } else if (catalog > 0) {
      const missing = catalog - dur;
      if (dur < catalog * TRUNC_SEVERE_RATIO && missing > TRUNC_SEVERE_MIN_SEC) {
        add("truncated", "severe", `Zkrácená skladba (${fmt(dur)} z ${fmt(catalog)} dle katalogu)`);
      } else if (dur < catalog * TRUNC_MILD_RATIO && missing > TRUNC_MILD_MIN_SEC) {
        add("truncated", "mild", `Kratší než v katalogu (${fmt(dur)} z ${fmt(catalog)}) — jiná verze?`);
      } else if (dur > catalog * TOO_LONG_RATIO && dur - catalog > TOO_LONG_MIN_SEC) {
        add("too-long", "mild", `Delší než v katalogu (${fmt(dur)} místo ${fmt(catalog)}) — video s intrem?`);
      }
    }
  }

  if (m.longestMidSilenceSec >= MID_SILENCE_SEVERE_SEC) {
    add("mid-silence", "severe", `Ticho uprostřed ${m.longestMidSilenceSec.toFixed(1)} s (od ${fmt(m.midSilenceAt ?? 0)})`);
  } else if (m.longestMidSilenceSec >= MID_SILENCE_MILD_SEC) {
    add("mid-silence", "mild", `Ticho uprostřed ${m.longestMidSilenceSec.toFixed(1)} s (od ${fmt(m.midSilenceAt ?? 0)})`);
  }

  const minutes = Math.max(dur / 60, 0.1);
  if (m.clipRatio >= CLIP_RATIO_MILD || m.clipRuns / minutes >= CLIP_RUNS_PER_MIN_MILD) {
    add("clipping", "mild", `Klipování: ${(m.clipRatio * 100).toFixed(2)} % vzorků na plné škále, ${m.clipRuns} ořezů`);
  }
  if (m.truePeakDb != null && m.truePeakDb > TRUE_PEAK_MILD_DB) {
    add("true-peak", "mild", `True-peak ${m.truePeakDb > 0 ? "+" : ""}${m.truePeakDb.toFixed(1)} dBTP`);
  }

  if (m.lufs != null) {
    if (m.lufs < LUFS_MIN) add("too-quiet", "mild", `Tichá: ${m.lufs.toFixed(1)} LUFS (cíl −16)`);
    else if (m.lufs > LUFS_MAX) add("too-loud", "mild", `Hlasitá: ${m.lufs.toFixed(1)} LUFS (cíl −16)`);
  }
  return issues;
}

/**
 * Z hodnot RMS oken (dB) najde nejdelší ticho uvnitř skladby — ne na začátku ani na konci.
 * Vrací délku (s) a začátek (s).
 */
export function longestMidSilence(windowsDb: number[], windowSec = SILENCE_WINDOW_SEC): { sec: number; at: number | null } {
  let first = 0;
  while (first < windowsDb.length && windowsDb[first]! < SILENCE_DB) first++;
  let last = windowsDb.length - 1;
  while (last > first && windowsDb[last]! < END_AUDIBLE_DB) last--;
  let best = 0;
  let bestAt: number | null = null;
  let run = 0;
  for (let i = first; i <= last; i++) {
    if (windowsDb[i]! < SILENCE_DB) {
      run++;
      if (run > best) {
        best = run;
        bestAt = (i - run + 1) * windowSec;
      }
    } else run = 0;
  }
  return { sec: best * windowSec, at: bestAt };
}

/** Řádek stderr, který znamená chybu dekódování (ne běžné info ffmpeg). */
const DECODE_ERROR_RE =
  /(error while decoding|invalid data|header missing|corrupt|overread|damaged|concealing|skipping \d+ bytes|invalid frame|could not find|incomplete frame|non monotonically|truncat)/i;

/** Jeden průchod ffmpeg: ebur128 (LUFS, true-peak) + PCM pro klipování, ticho a délku. */
export function measureTrackFile(ffmpegPath: string, filepath: string, timeoutMs = 180_000): Promise<TrackHealthMetrics> {
  return new Promise((resolve) => {
    const proc = spawn(
      ffmpegPath,
      [
        "-hide_banner", "-nostats", "-loglevel", "info",
        "-i", filepath,
        "-vn",
        "-af", "ebur128=peak=true",
        "-ar", String(RATE), "-ac", "2",
        "-f", "s16le", "-acodec", "pcm_s16le",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );

    const clipLevel = Math.round(CLIP_LEVEL * 32767);
    const perWindow = Math.round(RATE * SILENCE_WINDOW_SEC);
    const windowsDb: number[] = [];
    let winAcc = 0;
    let winN = 0;
    let frames = 0;
    let nearFull = 0;
    let clipRuns = 0;
    let runL = 0;
    let runR = 0;
    let carry: Buffer | null = null;
    let stderrTail = "";
    let lineBuf = "";
    let decodeErrors = 0;
    let decodeErrorSample: string | null = null;
    let done = false;

    const onLine = (line: string) => {
      // Jen hlášky dekodéru / demuxeru ([mp3float @ …] …, Error while decoding …) — ne info řádky s názvem souboru.
      if (!/^\s*(\[|error)/i.test(line) || line.includes(filepath)) return;
      if (/Parsed_ebur128|Summary:|Integrated loudness|Loudness range|True peak|LRA|Threshold|Peak:/.test(line)) return;
      if (DECODE_ERROR_RE.test(line)) {
        decodeErrors++;
        if (!decodeErrorSample) decodeErrorSample = line.replace(/^\[[^\]]*\]\s*/, "").trim().slice(0, 80);
      }
    };

    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);

    proc.stdout.on("data", (chunk: Buffer) => {
      const buf: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 4);
      for (let i = 0; i < usable; i += 4) {
        const l = buf.readInt16LE(i);
        const r = buf.readInt16LE(i + 2);
        const al = l < 0 ? -l : l;
        const ar = r < 0 ? -r : r;
        if (al >= clipLevel) {
          nearFull++;
          if (++runL === CLIP_RUN_MIN) clipRuns++;
        } else runL = 0;
        if (ar >= clipLevel) {
          nearFull++;
          if (++runR === CLIP_RUN_MIN) clipRuns++;
        } else runR = 0;
        const mono = (l + r) / 65536;
        winAcc += mono * mono;
        if (++winN === perWindow) {
          windowsDb.push(10 * Math.log10(winAcc / winN + 1e-12));
          winAcc = 0;
          winN = 0;
        }
        frames++;
      }
      carry = usable < buf.length ? buf.subarray(usable) : null;
    });
    proc.stderr.on("data", (c: Buffer) => {
      const text = c.toString();
      stderrTail = (stderrTail + text).slice(-8000);
      lineBuf += text;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    });

    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (lineBuf) onLine(lineBuf);
      const summary = stderrTail.slice(stderrTail.lastIndexOf("Summary:"));
      const lm = summary.match(/I:\s*(-?[\d.]+)\s*LUFS/);
      const lufs = lm ? Number(lm[1]) : null;
      const pm = summary.match(/True peak:\s*[\r\n]+\s*Peak:\s*(-?[\d.]+|-inf)/);
      const truePeakDb = pm && pm[1] !== "-inf" ? Number(pm[1]) : null;
      const mid = longestMidSilence(windowsDb);
      resolve({
        durationSec: frames / RATE,
        lufs: lufs !== null && Number.isFinite(lufs) && lufs > -70 ? lufs : null,
        truePeakDb: truePeakDb !== null && Number.isFinite(truePeakDb) ? truePeakDb : null,
        clipRatio: frames ? nearFull / (frames * 2) : 0,
        clipRuns,
        longestMidSilenceSec: Math.round(mid.sec * 10) / 10,
        midSilenceAt: mid.at,
        decodeErrors,
        decodeErrorSample,
        exitOk: code === 0,
      });
    };
    proc.on("error", () => finish(null));
    proc.on("close", (code) => finish(code));
  });
}

/** Nejhorší závažnost. */
export function worstSeverity(issues: TrackHealthIssue[] | undefined | null): TrackHealthSeverity | null {
  if (!issues?.length) return null;
  return issues.some((i) => i.severity === "severe") ? "severe" : "mild";
}

/**
 * Vážný problém → rotace skladbu nepouští (RADIO_HEALTH_BLOCK=0 vypne).
 * `override: "allow"` = ve studiu ručně povoleno (vratné vyřazení, soubor se nemaže).
 */
export function isHealthBlocked(
  health: TrackHealth | null | undefined,
  override?: TrackHealthOverride | null,
): boolean {
  if (process.env.RADIO_HEALTH_BLOCK === "0" || override === "allow") return false;
  return worstSeverity(health?.issues) === "severe";
}

export function healthSummary(
  health: TrackHealth | null | undefined,
  override?: TrackHealthOverride | null,
): TrackHealthSummary | null {
  if (!health || !Array.isArray(health.issues)) return null;
  return {
    issues: health.issues,
    worst: worstSeverity(health.issues),
    checkedAt: health.checkedAt,
    override: override ?? null,
    blocked: isHealthBlocked(health, override),
  };
}

/**
 * Ruční rozhodnutí ve studiu: „allow“ pustí skladbu do rotace i přes vážný problém,
 * „block“ povolení zruší (rozhoduje zase kontrola). Zapisuje jen info.json, soubor zůstává.
 */
export async function setHealthOverride(uuid: string, allow: boolean): Promise<boolean> {
  return (await updateTrackInfo(uuid, { healthOverride: allow ? "allow" : null })) !== null;
}

/** Soubor, který se vysílá (broadcast, jinak audio). */
async function healthFile(track: LibraryTrack): Promise<string | null> {
  const dir = getTrackDir(track.uuid);
  const broadcast = path.join(dir, track.broadcastFile ?? "track.broadcast.mp3");
  if (await stat(broadcast).then(() => true, () => false)) return broadcast;
  return resolveAudioPath(track.uuid);
}

/** Má skladba aktuální kontrolu (stejná verze, soubor i velikost)? */
export async function isHealthFresh(track: LibraryTrack): Promise<boolean> {
  const h = track.health;
  if (!h || h.v !== HEALTH_VERSION) return false;
  const file = await healthFile(track);
  if (!file) return false;
  const st = await stat(file).catch(() => null);
  return Boolean(st && h.file === path.basename(file) && h.size === st.size);
}

/**
 * Zkontroluje skladbu a výsledek uloží do info.json (pole `health`). Nikdy nevyhodí —
 * při chybě vrátí null a import / remaster pokračuje.
 */
export async function checkTrackHealth(
  uuid: string,
  options: { ffmpegPath?: string; force?: boolean } = {},
): Promise<TrackHealth | null> {
  try {
    const info = await readTrackInfo(uuid);
    if (!info || info.status !== "ready") return null;
    if (!options.force && (await isHealthFresh(info))) return info.health ?? null;
    const ffmpeg = options.ffmpegPath ?? (await (await import("@/lib/ffmpeg")).resolveFfmpeg());
    if (!ffmpeg) return null;
    const file = await healthFile(info);
    if (!file) return null;
    const st = await stat(file).catch(() => null);
    if (!st) return null;

    const metrics = await measureTrackFile(ffmpeg, file);
    const health: TrackHealth = {
      v: HEALTH_VERSION,
      file: path.basename(file),
      size: st.size,
      issues: evaluateTrackHealth(metrics, {
        catalogDurationSec: info.catalogDuration ?? info.duration ?? null,
        playDurationSec: info.playDuration ?? null,
      }),
      checkedAt: new Date().toISOString(),
      metrics,
    };
    // Znovu načíst — mezitím mohla analýza mixu zapsat mixAnalysis.
    // Nové měření = nový verdikt: ruční povolení ze studia se zruší (při vážném problému skladba zase vypadne z rotace).
    await updateTrackInfo(uuid, { health, healthOverride: null });
    const worst = worstSeverity(health.issues);
    if (worst) {
      const text = health.issues.map((i) => i.detail).join("; ");
      const severe = worst === "severe";
      radioLog(
        severe ? c.boldRed("✖") : c.yellow("⚠"),
        (severe ? c.boldRed : c.yellow)(`Kontrola zdraví: ${info.artist} — ${info.title}`),
        `${severe ? "VÁŽNÝ problém, rotace ji nepustí" : "upozornění, hraje dál"} · ${text.slice(0, 200)}`,
      );
    }
    return health;
  } catch (err) {
    radioLog.warn("Kontrola zdraví skladby selhala", (err instanceof Error ? err.message : String(err)).slice(0, 140));
    return null;
  }
}
