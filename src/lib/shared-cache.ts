/**
 * Sdílená krátká cache webu pro VEŘEJNÉ čtecí endpointy (stejná odpověď pro všechny posluchače
 * jedné stanice). Souběžné dotazy na stejný klíč sdílí jeden výpočet (single-flight), výsledek
 * platí `ttlMs`. Klíč VŽDY obsahuje stanici — `stationKey()` ji doplní z kontextu požadavku.
 *
 * Nikdy sem nedávat odpovědi závislé na uživateli (cookie, IP, podpis odkazu, studio).
 * Stav je na globalThis: v Next má každá route vlastní kopii modulu, invalidace z POST /request
 * musí zasáhnout i cache GET /requests.
 */
import { currentStationId, stationVary } from "@/lib/stations";

type Entry = { at: number; ttl: number; value: unknown };
type Store = {
  entries: Map<string, Entry>;
  flights: Map<string, Promise<unknown>>;
  /** Počet skutečných výpočtů (dotazů na broker / disk) podle klíče — měření a testy. */
  loads: Map<string, number>;
};

const KEY = Symbol.for("ai-radio.shared-cache");
const g = globalThis as unknown as Record<symbol, Store | undefined>;
const store: Store = (g[KEY] ??= { entries: new Map(), flights: new Map(), loads: new Map() });

/** Strop položek (hledání v přáních má libovolný text) — nejstarší vložená jde ven první. */
export const SHARED_CACHE_MAX_ENTRIES = 300;

let clock: () => number = () => Date.now();
/** Jen testy: vlastní hodiny (null = Date.now). */
export function __setSharedCacheClock(fn: (() => number) | null): void {
  clock = fn ?? (() => Date.now());
}

/** `<stanice>:<části>` — stanice z kontextu požadavku (withStation), nikdy z textu klienta. */
export function stationKey(...parts: (string | number)[]): string {
  return [currentStationId(), ...parts].join(":");
}

/**
 * Hodnota z cache, nebo jeden společný výpočet. `load` vrací null = selhání (necacheuje se,
 * další dotaz zkusí znovu); výjimka se chová stejně jako null.
 */
export async function sharedCached<T>(key: string, ttlMs: number, load: () => Promise<T | null>): Promise<T | null> {
  const hit = store.entries.get(key);
  if (hit && clock() - hit.at < hit.ttl) return hit.value as T;
  let flight = store.flights.get(key) as Promise<T | null> | undefined;
  if (!flight) {
    store.loads.set(key, (store.loads.get(key) ?? 0) + 1);
    if (process.env.DEBUG_CACHE === "1") console.log(`[cache] výpočet ${key}`);
    flight = load()
      .catch(() => null)
      .then((value) => {
        if (value !== null) {
          store.entries.delete(key); // znovu vložit = nejmladší v pořadí Map
          store.entries.set(key, { at: clock(), ttl: ttlMs, value });
          while (store.entries.size > SHARED_CACHE_MAX_ENTRIES) {
            store.entries.delete(store.entries.keys().next().value as string);
          }
        }
        return value;
      })
      .finally(() => store.flights.delete(key));
    store.flights.set(key, flight);
  }
  return flight;
}

/** Zahodí položky, jejichž klíč začíná `prefix` (po zápisu, který data mění). */
export function invalidateShared(prefix: string): void {
  for (const k of store.entries.keys()) if (k.startsWith(prefix)) store.entries.delete(k);
}

/** Počet výpočtů pro klíč (testy, měření). */
export function sharedCacheLoads(key: string): number {
  return store.loads.get(key) ?? 0;
}

/** Jen testy: vyprázdnit vše. */
export function __resetSharedCache(): void {
  store.entries.clear();
  store.flights.clear();
  store.loads.clear();
}

/**
 * Hlavičky veřejné odpovědi závislé na stanici: `Cache-Control` (prohlížeč i sdílená cache)
 * + `Vary` podle stationVary() (při víc stanicích Cookie, X-Station). `swr` = smí podržet starou.
 */
export function publicCacheHeaders(maxAge: number, swr: number, varyBase = ""): Record<string, string> {
  const vary = stationVary(varyBase);
  return {
    "Cache-Control": `public, max-age=${maxAge}, s-maxage=${maxAge}, stale-while-revalidate=${swr}`,
    ...(vary ? { Vary: vary } : {}),
  };
}
