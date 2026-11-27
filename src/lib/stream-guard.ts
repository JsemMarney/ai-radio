/**
 * Ochrana streamu: limit souběžných poslechů na jednu IP, nových spojení za minutu a celkem.
 * Brání tomu, aby jeden klient (bot, restreamer) otevřel stovky spojení
 * a vyžral linku serveru. Limity jde změnit přes env:
 *   RADIO_STREAM_MAX_PER_IP (výchozí 4), RADIO_STREAM_MAX (výchozí 500),
 *   RADIO_STREAM_NEW_PER_MIN (výchozí 20 nových spojení za minutu na IP).
 * Když IP neznáme (bez TRUST_PROXY), limit na IP se neuplatňuje — platí jen globální strop,
 * aby jeden člověk neblokoval celé rádio.
 */

import { getClientIp } from "@/lib/login-rate-limit";

const perIp = new Map<string, number>();
const recentOpens = new Map<string, number[]>();
let total = 0;
const MAX_TRACKED_IPS = 50_000;

function limit(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** IP posluchače — hlavičky jen za vlastní proxy (TRUST_PROXY), jinak null (neznámá). */
export function clientIp(request: Request): string | null {
  return getClientIp(request);
}

/** Strop `?burst=` v sekundách (nejvýš 8 s, neplatné → undefined). */
export function clampBurst(raw: string | null): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 8) : undefined;
}

/** Zabere místo pro spojení. Vrací uvolňovací funkci, nebo důvod odmítnutí. */
export function acquireStreamSlot(
  ip: string | null,
): { ok: true; release: () => void } | { ok: false; reason: string } {
  if (total >= limit("RADIO_STREAM_MAX", 500)) {
    return { ok: false, reason: "Rádio je teď plné — zkus to za chvíli." };
  }
  if (ip) {
    const now = Date.now();
    const mine = perIp.get(ip) ?? 0;
    if (mine >= limit("RADIO_STREAM_MAX_PER_IP", 4)) {
      return { ok: false, reason: "Z tvé adresy už hraje moc přehrávačů najednou." };
    }
    const opens = (recentOpens.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (opens.length >= limit("RADIO_STREAM_NEW_PER_MIN", 20)) {
      recentOpens.set(ip, opens);
      return { ok: false, reason: "Příliš mnoho nových připojení — zkus to za chvíli." };
    }
    opens.push(now);
    recentOpens.delete(ip); // nové pořadí = nejmladší na konci
    recentOpens.set(ip, opens);
    if (recentOpens.size > MAX_TRACKED_IPS) {
      for (const [k, v] of recentOpens) {
        if (!v.some((t) => now - t < 60_000)) recentOpens.delete(k);
        if (recentOpens.size <= MAX_TRACKED_IPS * 0.9) break;
      }
    }
    perIp.set(ip, mine + 1);
  }
  total++;
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      total = Math.max(0, total - 1);
      if (!ip) return;
      const n = (perIp.get(ip) ?? 1) - 1;
      if (n > 0) perIp.set(ip, n);
      else perIp.delete(ip);
    },
  };
}

export function streamGuardStats(): { total: number; ips: number } {
  return { total, ips: perIp.size };
}

// ───────── SSE (/api/radio/events): strop souběžných spojení ─────────

const sseIp = new Map<string, number>();
let sseTotal = 0;

/** Místo pro SSE spojení. Env: RADIO_SSE_MAX_PER_IP (4), RADIO_SSE_MAX (800). Bez známé IP jen globální strop. */
export function acquireSseSlot(
  ip: string | null,
): { ok: true; release: () => void } | { ok: false } {
  if (sseTotal >= limit("RADIO_SSE_MAX", 800)) return { ok: false };
  if (ip && (sseIp.get(ip) ?? 0) >= limit("RADIO_SSE_MAX_PER_IP", 4)) return { ok: false };
  if (ip) sseIp.set(ip, (sseIp.get(ip) ?? 0) + 1);
  sseTotal++;
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      sseTotal = Math.max(0, sseTotal - 1);
      if (!ip) return;
      const n = (sseIp.get(ip) ?? 1) - 1;
      if (n > 0) sseIp.set(ip, n);
      else sseIp.delete(ip);
    },
  };
}
