import { createHash } from "node:crypto";
import { capMapSize } from "@/lib/fivem-report";
import { getBestEffortIp } from "@/lib/login-rate-limit";

/**
 * Otisky posluchače pro hlasování / kvíz (do vysílače nejde IP samotná):
 * net = síť (IP), voter = zařízení na té síti (náhodné id z prohlížeče) —
 * celá rodina na jedné Wi-Fi může hrát, každý zvlášť.
 */
export function listenerKeys(request: Request, client: unknown): { net: string; voter: string } {
  const ip = getBestEffortIp(request);
  const net = createHash("sha256").update(`quiz:${ip}`).digest("hex").slice(0, 32);
  const id = typeof client === "string" ? client.slice(0, 64) : "";
  const voter = createHash("sha256").update(`${net}:${id}`).digest("hex").slice(0, 32);
  return { net, voter };
}

/** Hlavička, kterou webová vrstva posílá broadcasteru u /stream* (otisk posluchače pro denní počet unikátních). */
export const LISTENER_KEY_HEADER = "x-listener-key";

/**
 * Otisk posluchače pro počítání unikátních za den: SHA-256 z IP + User-Agent (do broadcasteru
 * jde jen otisk, ne IP). Broadcaster ho ještě přesolí denní náhodnou solí a drží jen v paměti.
 */
export function streamListenerKey(ip: string, userAgent: string | null | undefined): string {
  return createHash("sha256").update(`stream:${ip}|${(userAgent ?? "").slice(0, 200)}`).digest("hex").slice(0, 32);
}

/** Hrubá brzda proti zahlcení (na síť, za minutu). */
export function createLimiter(maxPerMinute: number): (key: string) => boolean {
  const hits = new Map<string, number[]>();
  return (key) => {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
    recent.push(now);
    // Spammer by jinak nafukoval pole (a filtr výš by byl čím dál dražší); nejnovější
    // záznamy stačí — blokace trvá, dokud posílá.
    if (recent.length > maxPerMinute * 2 + 1) recent.splice(0, recent.length - (maxPerMinute * 2 + 1));
    hits.delete(key);
    hits.set(key, recent);
    capMapSize(hits);
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k);
    }
    return recent.length > maxPerMinute;
  };
}
