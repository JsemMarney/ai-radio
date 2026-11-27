import { spawn } from "node:child_process";
import { stationClock } from "@/lib/station-time";

/**
 * Skutečná energie skladby (1–5) spočítaná ze zvuku, ne z odhadu žánru.
 *
 * Hlasitost (LUFS) je u vysílacích souborů vyrovnaná na cíl stanice, takže o energii nic neříká.
 * Proto se z jednoho levného průchodu (mono 8 kHz, úsek ~100 s od 20. s) berou:
 *  - hustota nástupů (spektrální/RMS tok po 20 ms): bicí, riffy, synkopy → víc nástupů,
 *  - jasnost (zero-crossing rate): zkreslené kytary, hi-haty, syntezátory → vyšší ZCR,
 *  - dynamika (crest = p95 − p50 hlasitosti po 100 ms): balada dýchá, nářez je „zazděný“,
 *  - tempo (bpm), jen když je jisté — slabá váha, protože se tempo slučuje do pásma 78–160.
 */
export type EnergyFeatures = {
  /** Nástupů za sekundu (po odečtení pomalého průběhu). */
  onsetRate: number;
  /** Průměrná míra průchodů nulou (0–0,5). */
  zcr: number;
  /** p95 − p50 hlasitosti (dB) — nízké = hustě komprimované. */
  crest: number;
  /** Průměrný nárůst hlasitosti mezi 20ms okny (dB) — „údernost“. */
  flux: number;
  /** Podíl basů (<150 Hz) na celkové energii (dB, 0 = všechno je bas). */
  bassDb: number;
  /** Podíl výšek (první diference ~ nad 2 kHz) na celkové energii (dB). */
  highDb: number;
  /** p90 − p10 hlasitosti po 100 ms (dB) — velký rozsah = klidné pasáže (balada). */
  range: number;
};

export const ENERGY_VERSION = 1;

const RATE = 8000;
const FRAME = 160; // 20 ms
const SKIP_SEC = 20;
const SPAN_SEC = 100;

function decode(ffmpegPath: string, file: string, skip: number, span: number): Promise<EnergyFeatures | null> {
  return new Promise((resolve, reject) => {
    const args = ["-hide_banner", "-nostats", "-loglevel", "error"];
    if (skip > 0) args.push("-ss", String(skip));
    args.push(
      "-t", String(span), "-i", file, "-vn",
      "-af", `pan=mono|c0=0.5*c0+0.5*c1,aresample=${RATE}`,
      "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1",
    );
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    // Zaseknutý ffmpeg nesmí analýzu blokovat navždy (a neúplná data se neberou).
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, 120_000);
    const db: number[] = [];
    let zcrSum = 0;
    let zcrN = 0;
    let acc = 0;
    let n = 0;
    let zc = 0;
    let last = 0;
    let lp = 0;
    let totE = 0;
    let lowE = 0;
    let highE = 0;
    let carry: Buffer | null = null;
    proc.stdout.on("data", (chunk: Buffer) => {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      for (let i = 0; i < usable; i += 2) {
        const v = buf.readInt16LE(i) / 32768;
        acc += v * v;
        lp = 0.111 * v + 0.889 * lp;
        totE += v * v;
        lowE += lp * lp;
        highE += (v - last) * (v - last);
        if ((v >= 0) !== (last >= 0)) zc++;
        last = v;
        if (++n === FRAME) {
          const d = 10 * Math.log10(acc / FRAME + 1e-10);
          db.push(d);
          if (d > -50) {
            zcrSum += zc / FRAME;
            zcrN++;
          }
          acc = 0;
          n = 0;
          zc = 0;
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
      if (timedOut) reject(new Error("ffmpeg neodpověděl (analýza energie)"));
      else resolve(featuresFromDb(db, zcrN ? zcrSum / zcrN : 0, [totE, lowE, highE]));
    });
  });
}

/** Z 20ms hlasitostí (dB) spočítá ostatní příznaky. Exportováno kvůli testům. */
export function featuresFromDb(db: number[], zcr: number, bands: [number, number, number] = [1, 1, 1]): EnergyFeatures | null {
  if (db.length < 500) return null; // < 10 s
  const audible = db.filter((d) => d > -50);
  if (audible.length < 400) return null;
  // nárůst: kladný rozdíl proti klouzavému průměru předchozích ~100 ms
  let flux = 0;
  let onsets = 0;
  let cooldown = 0;
  const W = 5;
  for (let i = W; i < db.length; i++) {
    if (db[i]! < -50) continue;
    let base = 0;
    for (let j = i - W; j < i; j++) base += Math.max(db[j]!, -60);
    base /= W;
    const rise = db[i]! - base;
    if (rise > 0) flux += rise;
    if (cooldown > 0) cooldown--;
    else if (rise > 3) {
      onsets++;
      cooldown = 4; // 80 ms odstup
    }
  }
  const seconds = (db.length * FRAME) / RATE;
  // crest z 100ms oken (5 × 20 ms, energeticky průměrované)
  const lin = db.map((d) => Math.pow(10, d / 10));
  const w100: number[] = [];
  for (let i = 0; i + 5 <= lin.length; i += 5) {
    let s = 0;
    for (let j = 0; j < 5; j++) s += lin[i + j]!;
    const d = 10 * Math.log10(s / 5 + 1e-10);
    if (d > -50) w100.push(d);
  }
  w100.sort((a, b) => a - b);
  const q = (p: number) => w100[Math.min(w100.length - 1, Math.floor(w100.length * p))]!;
  return {
    onsetRate: onsets / seconds,
    zcr,
    crest: q(0.95) - q(0.5),
    flux: flux / db.length,
    bassDb: 10 * Math.log10((bands[1] + 1e-12) / (bands[0] + 1e-12)),
    highDb: 10 * Math.log10((bands[2] + 1e-12) / (bands[0] + 1e-12)),
    range: q(0.9) - q(0.1),
  };
}

export async function detectEnergyFeatures(
  ffmpegPath: string,
  file: string,
  durationSec: number,
): Promise<EnergyFeatures | null> {
  const skip = durationSec > SKIP_SEC + 60 ? SKIP_SEC : 0;
  return decode(ffmpegPath, file, skip, SPAN_SEC);
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** Lineární mapování [lo, hi] → [0, 1]. */
const lin = (x: number, lo: number, hi: number) => clamp01((x - lo) / (hi - lo));

/**
 * Příznaky → energie 1–5 (desetinné, 1 des. místo).
 * Tempo se záměrně nepoužívá: analýza ho slévá do pásma 78–160 (techno 160 → 80), takže u energie
 * vycházelo opačně než čekáme. Meze a váhy jsou vykalibrované na lokální knihovně (~60 skladeb)
 * — největší vypovídací hodnotu má podíl basů a jasnost, pak údernost.
 */
export function energyScore(f: EnergyFeatures): number {
  const parts: [number, number][] = [
    [lin(f.bassDb, E_LIM.bass[0], E_LIM.bass[1]), 0.45],
    [lin(f.zcr, E_LIM.zcr[0], E_LIM.zcr[1]), 0.3],
    [lin(f.flux, E_LIM.flux[0], E_LIM.flux[1]), 0.2],
    [lin(f.onsetRate, E_LIM.onset[0], E_LIM.onset[1]), 0.05],
  ];
  const s = parts.reduce((a, [v, w]) => a + v * w, 0);
  // knihovna se kolem 3 hromadí úzko → roztáhnout, ať klidné/ostré skladby opravdu vyčnívají
  const e = 3 + (1 + 4 * s - 3) * 1.35;
  return Math.round(Math.min(5, Math.max(1, e)) * 10) / 10;
}

/** Kalibrační meze (nízká hodnota příznaku = energie 1, vysoká = 5). */
export const E_LIM = {
  bass: [-5.5, -1.8] as [number, number],
  zcr: [0.1, 0.21] as [number, number],
  flux: [0.4, 1.05] as [number, number],
  onset: [0.5, 3] as [number, number],
};

// ───────────────────────── Energetická křivka dne ─────────────────────────

/**
 * Cílová energie (1–5) podle hodiny stanice: ráno klidněji, přes den pozvolna nahoru,
 * odpoledne a večer víc, v noci zase klid. Index = hodina 0–23 (mezi hodinami se interpoluje).
 */
export const DEFAULT_ENERGY_CURVE: readonly number[] = [
  2.3, 2.1, 1.9, 1.8, 1.8, 1.9, // 0–5   noc
  2.2, 2.5, 2.7, 2.9, 3.0, 3.1, // 6–11  ráno a dopoledne (klidněji)
  3.2, 3.3, 3.4, 3.6, 3.8, 3.9, // 12–17 odpoledne (nahoru)
  4.0, 4.0, 3.9, 3.6, 3.2, 2.7, // 18–23 večer (nejvíc), pak dolů
];

/** Pátek a sobota večer (18:00–2:00) přidá, neděle celý den ubere. */
const PARTY_BONUS = 0.5;
const SUNDAY_CALM = 0.3;

/**
 * Křivka z env: RADIO_ENERGY_CURVE=0 vypne, 24 čísel (oddělených čárkou / mezerou) = vlastní
 * křivka po hodinách, jinak výchozí. Vadná hodnota = výchozí křivka.
 */
export function energyCurve(): readonly number[] | null {
  const raw = process.env.RADIO_ENERGY_CURVE?.trim();
  if (raw === "0" || raw === "off") return null;
  if (raw && raw !== "1") {
    const nums = raw.split(/[\s,;]+/).filter(Boolean).map(Number);
    if (nums.length === 24 && nums.every((n) => Number.isFinite(n))) {
      return nums.map((n) => Math.min(5, Math.max(1, n)));
    }
  }
  return DEFAULT_ENERGY_CURVE;
}

/**
 * Síla křivky 0–0,9 (RADIO_ENERGY_CURVE_STRENGTH, výchozí 0,7): skladba daleko od cíle má
 * nejméně (1 − síla) šance, tj. při 0,7 asi třetinovou. Okna podle hodiny (bez křivky) jsou
 * přísnější (až 1:25), křivka jen posouvá průměr. Slabší než ~0,5 se při rozestupu skladeb
 * (60 % knihovny) v malé knihovně skoro neprojeví.
 */
export function energyCurveStrength(): number {
  const raw = Number(process.env.RADIO_ENERGY_CURVE_STRENGTH ?? 0.7);
  if (!Number.isFinite(raw)) return 0.7;
  return Math.min(0.9, Math.max(0, raw));
}

/** Cílová energie v daný okamžik (čas stanice). null = křivka vypnutá. */
export function energyTargetAt(at: Date, curve: readonly number[] | null = energyCurve()): number | null {
  if (!curve) return null;
  const c = stationClock(at);
  const h = c.hour;
  const next = curve[(h + 1) % 24]!;
  let t = curve[h]! + (next - curve[h]!) * (c.minute / 60);
  // noc po večeru patří k předchozímu dni (so 01:00 = pátek večer)
  const early = h < 2;
  const day = early ? (c.weekday + 6) % 7 : c.weekday;
  if ((day === 5 || day === 6) && (h >= 18 || early)) t += PARTY_BONUS;
  else if (day === 0 && h >= 5) t -= SUNDAY_CALM;
  return Math.round(Math.min(5, Math.max(1, t)) * 100) / 100;
}

/** Šířka okolí cíle (body energie) — čím větší, tím volnější výběr. */
const CURVE_SIGMA = 1.1;

/**
 * Měkká váha podle křivky: skladba v cíli 1, daleko od cíle nejméně (1 − síla).
 * Nikdy nevynuluje — křivka jen posouvá průměr, pestrost zůstává.
 */
export function energyCurveWeight(energy: number | null, target: number | null, strength = energyCurveStrength()): number {
  if (energy == null || target == null || strength <= 0) return 1;
  const z = (energy - target) / CURVE_SIGMA;
  const floor = 1 - strength;
  return floor + (1 - floor) * Math.exp(-0.5 * z * z);
}
