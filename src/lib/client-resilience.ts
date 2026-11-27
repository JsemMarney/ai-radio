/** Čisté pomocné funkce pro klienta (bez DOM) — snadno testovatelné. */

/** Exponenciální backoff s jitterem: 1 → 2 → 4 … max (výchozí 30 s). `rand` ∈ [0,1). */
export function backoffDelayMs(
  attempt: number,
  opts: { baseMs?: number; maxMs?: number; jitter?: number; rand?: () => number } = {},
): number {
  const base = opts.baseMs ?? 1000;
  const max = opts.maxMs ?? 30_000;
  const jitter = Math.min(1, Math.max(0, opts.jitter ?? 0.3));
  const rand = opts.rand ?? Math.random;
  const n = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  const exp = Math.min(max, base * 2 ** Math.min(n, 30));
  // jitter ±: výsledek v [exp*(1-jitter), exp*(1+jitter)], nikdy nad max
  const spread = exp * jitter * (rand() * 2 - 1);
  return Math.max(0, Math.min(max, Math.round(exp + spread)));
}

/** Úroveň mikrofonu (RMS 0..1) → procenta měřáku (−60 dB … 0 dB). */
export function levelToPct(rms: number): number {
  const db = rms > 0 ? 20 * Math.log10(rms) : -90;
  return Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
}

/** Zapsat novou hodnotu měřáku? Jen při změně o práh, nebo po max. intervalu pro změny. */
export function shouldUpdateLevel(prevPct: number, nextPct: number, now: number, lastAt: number, minIntervalMs = 66, threshold = 1.5): boolean {
  if (now - lastAt < minIntervalMs) return false;
  return Math.abs(nextPct - prevPct) >= threshold || (nextPct === 0 && prevPct !== 0);
}

/** Přidá cache-bust parametr, zachová stávající query (station, format, podpis). */
export function withNonce(url: string, nonce: number | string): string {
  return `${url}${url.includes("?") ? "&" : "?"}_=${nonce}`;
}
