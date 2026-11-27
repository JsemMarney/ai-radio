import { spawn } from "node:child_process";

/**
 * Tempo (BPM) a poloha dob ve skladbě — pro plynulé řazení a přechody „na beat“.
 * Z basové obálky (lowpass) se spočítá nárůst energie (onsety) a hřebenovým hledáním
 * se najde perioda a fáze dob. Poctivě vrací i jistotu; nejistý výsledek se nepoužije.
 */
export type TempoInfo = {
  v: number;
  /** Tempo sloučené do pásma 78–160 BPM (půl/dvojnásobek se sjednotí). */
  bpm: number;
  /** Poloha nějaké doby v souboru (s), vždy 0 ≤ beatAt < perioda. */
  beatAt: number;
  /** Jistota hřebene (≈ poměr nejlepšího a průměrného skóre); < 1,5 = nespolehlivé. */
  conf: number;
  /** Odhad první doby taktu (s), 0 ≤ barAt < 4 doby. Doby sedí vždy, takt jen při dobré jistotě. */
  barAt?: number;
  barConf?: number;
  /** Tónina (pc 0 = C … 11 = H) a jistota (korelace s profilem). */
  key?: { pc: number; minor: boolean; conf: number } | null;
};

export const TEMPO_VERSION = 2;
const RATE = 2000;
const HOP = 20; // 10 ms
const HOP_SEC = HOP / RATE;
const SKIP_SEC = 20;
const SPAN_SEC = 100;
/** Dekódování ~100 s zvuku trvá normálně pár sekund — víc znamená zaseknutý ffmpeg. */
const DECODE_TIMEOUT_MS = 120_000;

function decodeEnv(ffmpegPath: string, file: string, skip: number, span: number): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const args = ["-hide_banner", "-nostats", "-loglevel", "error"];
    if (skip > 0) args.push("-ss", String(skip));
    args.push(
      "-t", String(span), "-i", file, "-vn",
      "-af", `pan=mono|c0=0.5*c0+0.5*c1,lowpass=f=180,aresample=${RATE}`,
      "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1",
    );
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    // Zaseknutý ffmpeg nesmí analýzu blokovat navždy (a neúplná data se neberou).
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, DECODE_TIMEOUT_MS);
    const env: number[] = [];
    let acc = 0;
    let n = 0;
    let carry: Buffer | null = null;
    proc.stdout.on("data", (chunk: Buffer) => {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      for (let i = 0; i < usable; i += 2) {
        const v = buf.readInt16LE(i) / 32768;
        acc += v * v;
        if (++n === HOP) {
          env.push(Math.log1p(1000 * Math.sqrt(acc / HOP)));
          acc = 0;
          n = 0;
        }
      }
      carry = usable < buf.length ? buf.subarray(usable) : null;
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", () => {
      clearTimeout(timer);
      if (timedOut) reject(new Error("ffmpeg neodpověděl (analýza tempa)"));
      else resolve(env);
    });
  });
}

/** Nárůst obálky, zbavený pomalého průběhu (adaptivní práh). */
function onsets(env: number[]): number[] {
  const d = new Array<number>(env.length).fill(0);
  for (let i = 1; i < env.length; i++) d[i] = Math.max(0, env[i]! - env[i - 1]!);
  // odečíst klouzavý průměr (±0,5 s) a ořezat zápory
  const R = 50;
  const out = new Array<number>(env.length).fill(0);
  let sum = 0;
  for (let i = 0; i < Math.min(R, d.length); i++) sum += d[i]!;
  for (let i = 0; i < d.length; i++) {
    const add = i + R;
    const rem = i - R - 1;
    if (add < d.length) sum += d[add]!;
    if (rem >= 0) sum -= d[rem]!;
    const cnt = Math.min(d.length - 1, i + R) - Math.max(0, i - R) + 1;
    out[i] = Math.max(0, d[i]! - sum / cnt);
  }
  return out;
}

/** Hřebenové hledání: nejlepší (perioda, fáze) přes celý úsek. */
export function combFit(on: number[]): TempoInfo | null {
  const n = on.length;
  if (n < 1500) return null; // < 15 s
  let best = { score: -1, T: 0, phase: 0 };
  let total = 0;
  let count = 0;
  // BPM 70–180 po 0,25; perioda v obálkových krocích
  for (let bpm = 70; bpm <= 180; bpm += 0.25) {
    const T = 60 / bpm / HOP_SEC;
    const steps = Math.floor(n / T) - 1;
    if (steps < 8) continue;
    // fáze po krocích 1 hop (10 ms)
    let bestPhaseScore = -1;
    let bestPhase = 0;
    for (let phase = 0; phase < T; phase += 1) {
      let s = 0;
      for (let k = 0; k < steps; k++) {
        const x = phase + k * T;
        const i = Math.floor(x);
        const fr = x - i;
        s += on[i]! * (1 - fr) + (on[i + 1] ?? 0) * fr;
      }
      s /= steps;
      if (s > bestPhaseScore) {
        bestPhaseScore = s;
        bestPhase = phase;
      }
    }
    // „doba“ s důrazem: přidat i poloviční hodnoty (nadoby) lehce, aby tempo nepadalo na půlku
    total += bestPhaseScore;
    count++;
    if (bestPhaseScore > best.score) best = { score: bestPhaseScore, T, phase: bestPhase };
  }
  if (best.score <= 0 || !count) return null;
  const conf = best.score / (total / count);
  let bpm = 60 / (best.T * HOP_SEC);
  let T = best.T;
  // sjednotit do 78–160
  while (bpm < 78) {
    bpm *= 2;
    T /= 2;
  }
  while (bpm >= 160) {
    bpm /= 2;
    T *= 2;
  }
  // Začátek taktu: která ze 4 dob mřížky nese nejvíc basových nástupů.
  const x0 = best.phase % T;
  const per = [0, 0, 0, 0];
  const cnt = [0, 0, 0, 0];
  for (let k = 0; x0 + k * T < n - 1; k++) {
    const x = x0 + k * T;
    const i = Math.floor(x);
    const fr = x - i;
    per[k % 4]! += on[i]! * (1 - fr) + (on[i + 1] ?? 0) * fr;
    cnt[k % 4]!++;
  }
  const avg = per.map((v, j) => v / Math.max(1, cnt[j]!));
  const mean = avg.reduce((a, b) => a + b, 0) / 4;
  const bj = avg.indexOf(Math.max(...avg));
  const barConf = mean > 0 ? Math.max(...avg) / mean : 1;
  return {
    v: TEMPO_VERSION,
    bpm: Math.round(bpm * 10) / 10,
    beatAt: x0 * HOP_SEC,
    conf: Math.round(conf * 100) / 100,
    barAt: (x0 + bj * T) * HOP_SEC,
    barConf: Math.round(barConf * 100) / 100,
  };
}

export async function detectTempo(
  ffmpegPath: string,
  file: string,
  durationSec: number,
): Promise<TempoInfo | null> {
  const skip = durationSec > SKIP_SEC + 60 ? SKIP_SEC : 0;
  const env = await decodeEnv(ffmpegPath, file, skip, SPAN_SEC);
  const r = combFit(onsets(env));
  if (!r) return null;
  // beatAt je vůči začátku úseku → do souřadnic souboru a do 0 ≤ beatAt < perioda
  const period = 60 / r.bpm;
  const raw = r.beatAt + skip;
  // perioda v původním (nesloučeném) tempu je násobek/dělitel; mřížku držíme na sloučeném tempu
  const beatAt = ((raw % period) + period) % period;
  const bar = 4 * period;
  const barAt = (((r.barAt ?? 0) + skip) % bar + bar) % bar;
  const key = await detectKey(ffmpegPath, file, durationSec).catch(() => null);
  return {
    ...r,
    beatAt: Math.round(beatAt * 1000) / 1000,
    barAt: Math.round(barAt * 1000) / 1000,
    key,
  };
}

/** Rozdíl tempa po sjednocení oktáv, jako poměr (0 = shodné). */
export function tempoDiff(a: number, b: number): number {
  return Math.abs(a - b) / Math.max(a, b);
}


// ───────────────────────── tónina ─────────────────────────

const KEY_RATE = 11025;
const KEY_N = 8192;
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const xr = re[b]! * cr - im[b]! * ci;
        const xi = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - xr;
        im[b] = im[a]! - xi;
        re[a] = re[a]! + xr;
        im[a] = im[a]! + xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  const ma = a.reduce((x, y) => x + y, 0) / n;
  const mb = b.reduce((x, y) => x + y, 0) / n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    sab += (a[i]! - ma) * (b[i]! - mb);
    saa += (a[i]! - ma) ** 2;
    sbb += (b[i]! - mb) ** 2;
  }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : 0;
}

function decodeMono(ffmpegPath: string, file: string, skip: number, span: number): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const args = ["-hide_banner", "-nostats", "-loglevel", "error"];
    if (skip > 0) args.push("-ss", String(skip));
    args.push("-t", String(span), "-i", file, "-vn", "-ac", "1", "-ar", String(KEY_RATE), "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1");
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, DECODE_TIMEOUT_MS);
    const chunks: Buffer[] = [];
    proc.stdout.on("data", (c: Buffer) => chunks.push(c));
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", () => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error("ffmpeg neodpověděl (analýza tóniny)"));
        return;
      }
      const buf = Buffer.concat(chunks);
      const n = Math.floor(buf.length / 2);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2) / 32768;
      resolve(out);
    });
  });
}

/** Tónina z chromagramu (Krumhanslovy profily). Nejistá tónina má nízké conf. */
export async function detectKey(
  ffmpegPath: string,
  file: string,
  durationSec: number,
): Promise<{ pc: number; minor: boolean; conf: number } | null> {
  const skip = durationSec > 100 ? 20 : 0;
  const x = await decodeMono(ffmpegPath, file, skip, 90);
  if (x.length < KEY_N * 4) return null;
  const win = new Float64Array(KEY_N);
  for (let i = 0; i < KEY_N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (KEY_N - 1));
  const bin = new Int8Array(KEY_N / 2);
  for (let k = 1; k < KEY_N / 2; k++) {
    const f = (k * KEY_RATE) / KEY_N;
    bin[k] = f >= 80 && f <= 2000 ? ((Math.round(12 * Math.log2(f / 440) + 9) % 12) + 12) % 12 : -1;
  }
  const chroma = new Array<number>(12).fill(0);
  const re = new Float64Array(KEY_N);
  const im = new Float64Array(KEY_N);
  for (let s = 0; s + KEY_N <= x.length; s += KEY_N / 2) {
    for (let i = 0; i < KEY_N; i++) {
      re[i] = x[s + i]! * win[i]!;
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 1; k < KEY_N / 2; k++) {
      const pc = bin[k]!;
      if (pc >= 0) chroma[pc]! += re[k]! * re[k]! + im[k]! * im[k]!;
    }
  }
  let best = { r: -2, pc: 0, minor: false };
  for (let t = 0; t < 12; t++) {
    const rot = (prof: number[]) => prof.map((_, i) => prof[(i - t + 12) % 12]!);
    const rM = pearson(chroma, rot(MAJOR));
    const rm = pearson(chroma, rot(MINOR));
    if (rM > best.r) best = { r: rM, pc: t, minor: false };
    if (rm > best.r) best = { r: rm, pc: t, minor: true };
  }
  return { pc: best.pc, minor: best.minor, conf: Math.round(best.r * 100) / 100 };
}

/** Vzdálenost tónin na kvintovém kruhu (shodná/relativní = 0, sousední = 1 … nejhorší 6). */
function fifthsPos(k: { pc: number; minor: boolean }): number {
  const major = k.minor ? (k.pc + 3) % 12 : k.pc;
  return (major * 7) % 12;
}

/** Tvrdý nesoulad tónin (≥ 3 kroky na kvintovém kruhu) a obě tóniny jsou dost jisté. */
export function keyClash(a: TempoInfo | null | undefined, b: TempoInfo | null | undefined): boolean {
  const ka = a?.key;
  const kb = b?.key;
  if (!ka || !kb || ka.conf < 0.7 || kb.conf < 0.7) return false;
  const d = Math.abs(fifthsPos(ka) - fifthsPos(kb));
  return Math.min(d, 12 - d) >= 3;
}

/** Soulad tónin: 0 = stejná/relativní, 1 = sousední, jinak víc. null = neznámo. */
export function keyDistance(a: TempoInfo | null | undefined, b: TempoInfo | null | undefined): number | null {
  const ka = a?.key;
  const kb = b?.key;
  if (!ka || !kb || ka.conf < 0.7 || kb.conf < 0.7) return null;
  const d = Math.abs(fifthsPos(ka) - fifthsPos(kb));
  return Math.min(d, 12 - d);
}
