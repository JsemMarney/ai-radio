import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Pomocníci pro POST /api/radio/fivem/report (volá ho server FiveM, ne prohlížeč):
 * token z env, časově konstantní porovnání, jednoduchý limit požadavků a čtení těla s horní mezí.
 */

/** Token FiveM serveru (FIVEM_API_TOKEN). Prázdný = hlášení vypnuté. */
export function getFivemToken(env: NodeJS.ProcessEnv = process.env): string {
  return env.FIVEM_API_TOKEN?.trim() ?? "";
}

/** Kratší token by šel uhodnout — endpoint se pak chová jako nenastavený. */
export const FIVEM_TOKEN_MIN = 16;

/**
 * „Authorization: Bearer <token>“ proti očekávanému tokenu. Obě strany se nejdřív zahashují
 * (stejná délka → timingSafeEqual nehází a neprozradí délku tokenu).
 */
export function checkBearer(header: string | null, expected: string): boolean {
  if (!expected) return false;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header ?? "");
  const given = m?.[1] ?? "";
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b) && given.length > 0;
}

/** Klouzavé okno: nejvýš `max` požadavků za `windowMs` pro jeden klíč. Jen v paměti procesu. */
/** Pevný strop počtu klíčů limiterů (spoofované IP/UA by jinak nafoukly paměť). */
export const MAX_LIMITER_KEYS = 50_000;

/** Při překročení stropu smaže nejstarší klíče (Map drží pořadí vložení). */
export function capMapSize<K, V>(map: Map<K, V>, max: number = MAX_LIMITER_KEYS): void {
  if (map.size <= max) return;
  let over = map.size - max;
  for (const k of map.keys()) {
    map.delete(k);
    if (--over <= 0) break;
  }
}

export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Započítá požadavek; vrací, jestli projde, a za kolik sekund to jde znovu. */
  take(key: string, now: number = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((list[0]! + this.windowMs - now) / 1000)) };
    }
    list.push(now);
    this.hits.delete(key); // znovu vložit = nejmladší na konci
    this.hits.set(key, list);
    capMapSize(this.hits);
    // Úklid, ať mapa neroste s každou novou IP.
    if (this.hits.size > 1000)
      for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
    return { allowed: true, retryAfterSec: 0 };
  }

  reset(): void {
    this.hits.clear();
  }
}

export const FIVEM_MAX_BODY = 16 * 1024;

/** Přečte tělo nejvýš do `max` bajtů; větší → null (zbytek se nečte). */
export async function readBodyCapped(request: Request, max: number = FIVEM_MAX_BODY): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
