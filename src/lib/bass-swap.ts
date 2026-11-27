/**
 * Bass-swap pro přechod skladeb: během překryvu hraje basy jen jedna skladba.
 * Odcházející skladba o basy v půlce přechodu přijde, příchozí je dostane — dva kopáky
 * se tak nelepí na sebe a přechod nebucí. Zbytek spektra (středy, výšky) se jen prolíná.
 *
 * Dělič je Linkwitz–Riley na ~150 Hz: při plných basech je výstup stejně hlasitý jako vstup
 * (jen s plynulým fázovým posunem), při nulových zbývá čistý zbytek spektra.
 */

export type BassPlan = {
  /** "out" = skladba basy ztratí po swapFrame, "in" = basy dostane po swapFrame. */
  dir: "in" | "out";
  swapFrame: number;
  rampFrames: number;
};

type Bq = { b0: number; b1: number; b2: number; a1: number; a2: number };

function filterCoefs(fc: number, rate: number, high: boolean): Bq {
  const w0 = (2 * Math.PI * fc) / rate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  const k = high ? 1 + cos : 1 - cos;
  return {
    b0: k / 2 / a0,
    b1: (high ? -k : k) / a0,
    b2: k / 2 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  };
}

class Section {
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  constructor(private readonly c: Bq) {}
  run(x: number): number {
    const c = this.c;
    const y = c.b0 * x + c.b1 * this.x1 + c.b2 * this.x2 - c.a1 * this.y1 - c.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

/** Plynulá křivka 0→1 (smoothstep). */
function smooth(t: number): number {
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return x * x * (3 - 2 * x);
}

export class BassSwap {
  // Linkwitz–Riley 4. řádu: lowpass + highpass dají dohromady plochou amplitudu (allpass).
  private readonly lows: Section[][];
  private readonly highs: Section[][];

  constructor(
    readonly plan: BassPlan,
    rate: number,
    cutoffHz = 150,
  ) {
    const lo = filterCoefs(cutoffHz, rate, false);
    const hi = filterCoefs(cutoffHz, rate, true);
    this.lows = [0, 1].map(() => [new Section(lo), new Section(lo)]);
    this.highs = [0, 1].map(() => [new Section(hi), new Section(hi)]);
  }

  /** Zesílení basů ve snímku `frame` (0..1). */
  gain(frame: number): number {
    const p = this.plan;
    const t = smooth((frame - p.swapFrame) / Math.max(1, p.rampFrames));
    return p.dir === "in" ? t : 1 - t;
  }

  /** Filtr se nezahazuje: zahodit ho uprostřed skladby by skokem změnilo fázi basů (cvaknutí). */
  finished(_frame: number): boolean {
    return false;
  }

  /**
   * Upraví `n` stereo snímků (prokládaně) na místě a vrátí je jako Float32.
   * `f0` = číslo prvního snímku bloku.
   */
  process(pcm: Int16Array, n: number, f0: number): Float32Array {
    const out = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const l = pcm[i * 2]!;
      const r = pcm[i * 2 + 1]!;
      const lowL = this.lows[0]![1]!.run(this.lows[0]![0]!.run(l));
      const lowR = this.lows[1]![1]!.run(this.lows[1]![0]!.run(r));
      const highL = this.highs[0]![1]!.run(this.highs[0]![0]!.run(l));
      const highR = this.highs[1]![1]!.run(this.highs[1]![0]!.run(r));
      const g = this.gain(f0 + i);
      out[i * 2] = highL + lowL * g;
      out[i * 2 + 1] = highR + lowR * g;
    }
    return out;
  }
}
