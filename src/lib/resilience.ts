/**
 * Čisté pomocné funkce odolnosti vysílání (bez I/O, bez stavu procesu) — testy: scripts/test-resilience.ts.
 */

/** Exponenciální backoff: další prodleva po neúspěchu (zdvojení, minimum `minMs`, strop `maxMs`). */
export function nextBackoffMs(prevMs: number, minMs: number, maxMs: number): number {
  if (!Number.isFinite(prevMs) || prevMs < minMs) return minMs;
  return Math.min(maxMs, prevMs * 2);
}

export const ENCODER_RESTART_MIN_MS = 500;
export const ENCODER_RESTART_MAX_MS = 10_000;
/** Enkodér, který běžel aspoň tak dlouho, se po pádu nahodí hned (jako dřív, 0,5 s). */
export const ENCODER_STABLE_MS = 30_000;

/**
 * Prodleva před novým spuštěním spadlého enkodéru: po stabilním běhu 0,5 s,
 * při opakovaných rychlých pádech 0,5 → 1 → 2 → 4 → 8 → 10 s.
 */
export function encoderRestartDelayMs(prevDelayMs: number, ranMs: number): number {
  if (ranMs >= ENCODER_STABLE_MS) return ENCODER_RESTART_MIN_MS;
  return nextBackoffMs(prevDelayMs, ENCODER_RESTART_MIN_MS, ENCODER_RESTART_MAX_MS);
}

/** Prodleva dalšího pokusu o připojení k Icecastu (5 s × pokus, strop 60 s) — bez limitu pokusů. */
export function icecastReconnectDelayMs(failCount: number): number {
  return Math.min(60_000, 5_000 * Math.max(1, failCount));
}

/** Logovat neúspěch připojení k Icecastu jen občas (1. pokus a pak každý 10.). */
export function shouldLogIcecastFail(failCount: number): boolean {
  return failCount === 1 || (failCount > 0 && failCount % 10 === 0);
}

/**
 * Lock vysílání drží jiný živý proces a obnovuje ho (není starý) → nepatří nám.
 * Mrtvý nebo starý cizí zápis (např. proces, který lock převzal a hned spadl) se smí přepsat.
 */
export function isForeignLockValid(
  info: { pid: number; at: number } | null,
  myPid: number,
  now: number,
  staleMs: number,
  pidAlive: boolean,
): boolean {
  if (!info || info.pid === myPid) return false;
  return pidAlive && now - info.at <= staleMs;
}

/** Počítadlo chyb v posuvném okně: `hit()` vrátí true, když jich za `windowMs` bylo aspoň `limit`. */
export class ErrorBurst {
  private hits: number[] = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  hit(now: number): boolean {
    this.hits.push(now);
    const from = now - this.windowMs;
    while (this.hits.length && this.hits[0]! < from) this.hits.shift();
    return this.hits.length >= this.limit;
  }

  get count(): number {
    return this.hits.length;
  }
}

/** Promise s horním limitem času (po vypršení vrátí `undefined`, časovač nedrží proces naživu). */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    p,
    new Promise<undefined>((resolve) => {
      const t = setTimeout(() => resolve(undefined), ms);
      t.unref?.();
    }),
  ]);
}
