import { brokerAuthHeaders } from "@/lib/broker-auth";
import { sharedCached, stationKey } from "@/lib/shared-cache";
import { currentStationId, stationBrokerUrl, stationStreamPort } from "@/lib/stations";

let warnedRemote = false;

/**
 * Adresa broadcasteru stanice (bez parametru = aktuální stanice požadavku / procesu).
 * Výchozí stanice: RADIO_BROKER_URL (výchozí http://127.0.0.1:8788) jako dřív;
 * další stanice: RADIO_BROKER_URL_<ID> nebo http://127.0.0.1:<streamPort ze stations.json>.
 */
export function getBrokerUrl(stationId: string = currentStationId()): string {
  const url = stationBrokerUrl(stationId);
  // Bearer tajemství brokeru jde v hlavičce — přes nešifrované spojení mimo tento stroj ne.
  if (!warnedRemote && /^http:\/\//i.test(url) && !/^http:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:|\/|$)/i.test(url)) {
    warnedRemote = true;
    console.warn("[radio-broker] RADIO_BROKER_URL míří mimo localhost přes http — tajemství brokeru jde nešifrovaně. Použij https nebo tunel.");
  }
  return url;
}

/** Port broadcasteru stanice (výchozí stanice: RADIO_STREAM_PORT, výchozí 8788). */
export function getStreamPort(stationId: string = currentStationId()): number {
  return stationStreamPort(stationId);
}

export type BrokerFetchInit = RequestInit & {
  /** Timeout v ms. 0 = bez limitu (stream/SSE). Výchozí 8 s pro krátké API. */
  timeoutMs?: number;
  /** Stanice (výchozí = aktuální z kontextu požadavku). */
  station?: string;
};

export async function brokerFetch(
  path: string,
  init?: BrokerFetchInit,
): Promise<Response> {
  const { timeoutMs: timeoutOverride, station: stationOverride, ...fetchInit } = init ?? {};
  const station = stationOverride ?? currentStationId();
  const url = `${getBrokerUrl(station)}${path}`;
  const headers = new Headers(fetchInit.headers);
  for (const [key, value] of Object.entries(brokerAuthHeaders(station))) {
    headers.set(key, value);
  }

  const defaultTimeout = Number(process.env.RADIO_BROKER_TIMEOUT_MS ?? 8_000);
  const timeoutMs =
    timeoutOverride !== undefined ? timeoutOverride : defaultTimeout;

  const signal =
    fetchInit.signal ??
    (Number.isFinite(timeoutMs) && timeoutMs > 0
      ? AbortSignal.timeout(timeoutMs)
      : undefined);

  try {
    return await fetch(url, { ...fetchInit, headers, cache: "no-store", signal });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Broker unreachable";
    return new Response(JSON.stringify({ error: message }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }
}

/**
 * Veřejné čtení JSON z brokeru přes sdílenou cache webu (klíč = stanice + cesta s query).
 * null = broker nedostupný / chyba (necacheuje se). Vrácený objekt je sdílený — NEMĚNIT, jen kopírovat.
 */
export function brokerJsonCached<T = unknown>(path: string, ttlMs: number): Promise<T | null> {
  return sharedCached<T>(stationKey("broker", path), ttlMs, async () => {
    const res = await brokerFetch(path);
    return res.ok ? ((await res.json()) as T) : null;
  });
}

/** Dlouhodobé spojení — stream, SSE (bez timeoutu). */
export function brokerStream(path: string, init?: Omit<BrokerFetchInit, "timeoutMs">) {
  return brokerFetch(path, { ...init, timeoutMs: 0 });
}
