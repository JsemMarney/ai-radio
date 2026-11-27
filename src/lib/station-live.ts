import { brokerFetch } from "@/lib/radio-broker";
import { listStations } from "@/lib/stations";

/**
 * Živý přehled stanic (přepínač stanic, karta Stanice ve studiu): co hraje, kolik lidí poslouchá,
 * jestli stanice vysílá. Každý broadcaster se ptá s timeoutem 1,5 s; výsledek se drží v paměti
 * webu STATIONS_LIVE_TTL_MS (souběžné požadavky sdílí jeden dotaz), ať přepínač broadcastery
 * nezatěžuje. Selhání broadcasteru = stanice jen bez živých dat (`onAir: false`, `reachable: false`).
 */
export type StationLive = {
  /** Broadcaster odpověděl. */
  reachable: boolean;
  /** Vysílá (engine běží a nic se nenačítá). */
  onAir: boolean;
  listeners: number;
  nowPlaying: { artist: string; title: string } | null;
  /** Délka fronty rotace (jen studio). */
  queueRemaining: number;
};

export const STATIONS_LIVE_TTL_MS = 8_000;
export const STATIONS_LIVE_TIMEOUT_MS = 1_500;

const OFFLINE: StationLive = { reachable: false, onAir: false, listeners: 0, nowPlaying: null, queueRemaining: 0 };

function text(v: unknown, max: number): string {
  return typeof v === "string" ? v.replace(/[\r\n\t]+/g, " ").trim().slice(0, max) : "";
}

/** Čistá funkce: odpověď GET /status broadcasteru → veřejné živé údaje (nic navíc ven nepustí). */
export function summarizeStatus(data: unknown): StationLive {
  if (!data || typeof data !== "object") return OFFLINE;
  const d = data as Record<string, unknown>;
  const np = d.nowPlaying && typeof d.nowPlaying === "object" ? (d.nowPlaying as Record<string, unknown>) : null;
  const title = np ? text(np.title, 160) : "";
  const artist = np ? text(np.artist, 160) : "";
  const listeners = typeof d.listeners === "number" && Number.isFinite(d.listeners) ? Math.max(0, Math.floor(d.listeners)) : 0;
  const queue = typeof d.queueRemaining === "number" && Number.isFinite(d.queueRemaining) ? Math.max(0, Math.floor(d.queueRemaining)) : 0;
  return {
    reachable: true,
    onAir: d.broadcasting === true && d.booting !== true && d.offline !== true,
    listeners,
    nowPlaying: title ? { artist, title } : null,
    queueRemaining: queue,
  };
}

async function fetchOne(id: string): Promise<StationLive> {
  try {
    const res = await brokerFetch("/status", { station: id, timeoutMs: STATIONS_LIVE_TIMEOUT_MS });
    if (!res.ok) return OFFLINE;
    return summarizeStatus(await res.json());
  } catch {
    return OFFLINE;
  }
}

let cache: { at: number; data: Record<string, StationLive> } | null = null;
let inflight: Promise<Record<string, StationLive>> | null = null;

/** Živé údaje všech stanic (id → údaje). Z paměti, je-li mladší než STATIONS_LIVE_TTL_MS. */
export async function getStationsLive(now = Date.now()): Promise<Record<string, StationLive>> {
  if (cache && now - cache.at < STATIONS_LIVE_TTL_MS) return cache.data;
  inflight ??= (async () => {
    const ids = listStations().map((s) => s.id);
    const results = await Promise.all(ids.map((id) => fetchOne(id)));
    const data = Object.fromEntries(ids.map((id, i) => [id, results[i]!]));
    cache = { at: Date.now(), data };
    return data;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}
