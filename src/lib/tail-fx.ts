/**
 * Efekty na dojezdu odcházející skladby (přechod typu „hard-end“, kdy A končí ostře).
 * Obě třídy mají vlastní stav (per-voice instance) a pracují po blocích — vzor BassSwap.
 *
 *  - FilterSweep: plynulý lowpass sweep (cutoff klesá exponenciálně), zní spolu s fade-outem.
 *  - EchoOut: ozvěna posledních úderů; vrací jen „mokrý“ signál, který mixer přidá
 *    až za obálku hlasu (fade-out skladby ozvěnu neutlumí) a nechá dozvučet po konci skladby.
 */

type Samples = ArrayLike<number>;

function smooth(t: number): number {
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return x * x * (3 - 2 * x);
}

/** Biquad lowpass (RBJ), Q = 1/√2. */
function lowpassCoefs(fc: number, rate: number): [number, number, number, number, number] {
  const w0 = (2 * Math.PI * Math.min(fc, rate * 0.45)) / rate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  const k = 1 - cos;
  return [k / 2 / a0, k / a0, k / 2 / a0, (-2 * cos) / a0, (1 - alpha) / a0];
}

export type SweepPlan = {
  /** První snímek sweepu (před ním je signál nezměněný). */
  startFrame: number;
  /** Délka sweepu ve snímcích (po ní zůstává cutoff na `toHz`). */
  frames: number;
  fromHz?: number;
  toHz?: number;
};

/** Doba (s) mezi přepočty koeficientů — 64 snímků ≈ 1,5 ms, zipper šum se nekoná. */
const COEF_STEP = 64;

export class FilterSweep {
  readonly fromHz: number;
  readonly toHz: number;
  /** [kanál][sekce] → x1,x2,y1,y2 */
  private readonly st: Float64Array[][];
  private readonly rampFrames: number;

  constructor(
    readonly plan: SweepPlan,
    private readonly rate: number,
  ) {
    this.fromHz = plan.fromHz ?? 12000;
    this.toHz = plan.toHz ?? 250;
    this.st = [0, 1].map(() => [new Float64Array(4), new Float64Array(4)]);
    // Krátký náběh mokrého signálu: filtr běží od začátku (stav je spojitý), jen se do výstupu
    // plynule přimíchává.
    this.rampFrames = Math.max(1, Math.round(rate * 0.2));
  }

  /** Cutoff (Hz) ve snímku `frame`. */
  cutoff(frame: number): number {
    const t = smooth((frame - this.plan.startFrame) / Math.max(1, this.plan.frames));
    return this.fromHz * Math.pow(this.toHz / this.fromHz, t);
  }

  private wetAt(frame: number): number {
    return smooth((frame - this.plan.startFrame) / this.rampFrames);
  }

  /** Zpracuje `n` prokládaných stereo snímků; `f0` = číslo prvního snímku bloku. */
  process(pcm: Samples, n: number, f0: number): Float32Array {
    const out = new Float32Array(n * 2);
    for (let b = 0; b < n; b += COEF_STEP) {
      const len = Math.min(COEF_STEP, n - b);
      const c = lowpassCoefs(this.cutoff(f0 + b + (len >> 1)), this.rate);
      for (let i = b; i < b + len; i++) {
        const wet = this.wetAt(f0 + i);
        for (let ch = 0; ch < 2; ch++) {
          const x = pcm[i * 2 + ch]!;
          let v = x;
          for (let s = 0; s < 2; s++) {
            const m = this.st[ch]![s]!;
            const y = c[0] * v + c[1] * m[0]! + c[2] * m[1]! - c[3] * m[2]! - c[4] * m[3]!;
            m[1] = m[0]!;
            m[0] = v;
            m[3] = m[2]!;
            m[2] = y;
            v = y;
          }
          out[i * 2 + ch] = x + (v - x) * wet;
        }
      }
    }
    return out;
  }
}

export type EchoPlan = {
  /** Od tohoto snímku se do ozvěny posílá signál (před ním je mokrý podíl nulový). */
  startFrame: number;
  /** Snímek, kdy signál skončí (konec fade-outu); posílání se do něj lineárně zavírá. */
  endFrame: number;
  delayFrames: number;
  feedback?: number;
  /** Úroveň ozvěny vůči signálu (0..1). */
  wet?: number;
};

/** Délka zpoždění ozvěny podle tempa (čtvrťová nota přeložená do 300–600 ms), jinak 375 ms. */
export function echoDelaySec(bpm: number | null | undefined): number {
  if (!bpm || !Number.isFinite(bpm) || bpm < 40 || bpm > 240) return 0.375;
  let d = 60 / bpm;
  while (d > 0.6) d /= 2;
  while (d < 0.3) d *= 2;
  return d;
}

export class EchoOut {
  private readonly bufL: Float32Array;
  private readonly bufR: Float32Array;
  private pos = 0;
  private readonly fb: number;
  private readonly wet: number;
  private readonly inFrames: number;

  constructor(
    readonly plan: EchoPlan,
    rate: number,
  ) {
    const d = Math.max(1, Math.round(plan.delayFrames));
    this.bufL = new Float32Array(d);
    this.bufR = new Float32Array(d);
    this.fb = Math.min(0.7, Math.max(0, plan.feedback ?? 0.4));
    this.wet = Math.min(1, Math.max(0, plan.wet ?? 0.35));
    this.inFrames = Math.max(1, Math.round(rate * 0.08));
  }

  /**
   * Snímek, do kterého je potřeba voice držet při životě, aby ozvěna dozněla
   * (feedback^7 ≈ −50 dB).
   */
  get holdUntil(): number {
    return this.plan.endFrame + this.bufL.length * 7;
  }

  /** Vrátí POUZE mokrý signál (Float32, prokládaný) — mixer ho přičte bez obálky skladby. */
  process(pcm: Samples, n: number, f0: number): Float32Array {
    const { startFrame, endFrame } = this.plan;
    const span = Math.max(1, endFrame - startFrame);
    const out = new Float32Array(n * 2);
    const len = this.bufL.length;
    for (let i = 0; i < n; i++) {
      const f = f0 + i;
      let send = 0;
      if (f >= startFrame && f < endFrame) {
        send = smooth((f - startFrame) / this.inFrames) * (1 - (f - startFrame) / span);
      }
      const dl = this.bufL[this.pos]!;
      const dr = this.bufR[this.pos]!;
      out[i * 2] = dl * this.wet;
      out[i * 2 + 1] = dr * this.wet;
      this.bufL[this.pos] = pcm[i * 2]! * send + dl * this.fb;
      this.bufR[this.pos] = pcm[i * 2 + 1]! * send + dr * this.fb;
      if (++this.pos >= len) this.pos = 0;
    }
    return out;
  }
}
