import { brokerFetch } from "@/lib/radio-broker";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { currentStationId, isMultiStation, stationVary, withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Krátká serverová cache — rok / blokace se mění s kvízem a frontou, proto ne déle. */
const CACHE_MS = 10_000;
/** Štědrý limit na IP (běžný přehrávač volá jednou za otevření panelu). */
const PER_IP_PER_MIN = 120;

/** Cache i souběžný dotaz zvlášť pro každou stanici (každá má jinou knihovnu po žánrovém filtru). */
const caches = new Map<string, { at: number; body: string }>();
const inFlights = new Map<string, Promise<string | null>>();
const hits = new Map<string, { n: number; resetAt: number }>();

function rateLimited(ip: string): number {
  const now = Date.now();
  // Úklid prošlých oken, ať mapa neroste.
  if (hits.size > 5000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  const b = hits.get(ip);
  if (!b || b.resetAt <= now) {
    hits.set(ip, { n: 1, resetAt: now + 60_000 });
    return 0;
  }
  b.n++;
  return b.n > PER_IP_PER_MIN ? Math.ceil((b.resetAt - now) / 1000) : 0;
}

async function load(): Promise<string | null> {
  const res = await brokerFetch("/library");
  if (!res.ok) return null;
  return JSON.stringify(await res.json());
}

/** Celá knihovna pro posluchače (veřejné, jen názvy a obaly). */
async function handleGET(request: Request) {
  const retry = rateLimited(getBestEffortIp(request));
  if (retry) {
    return Response.json(
      { tracks: [], requests: false, error: "Moc požadavků, zkus to za chvíli." },
      { status: 429, headers: { "Retry-After": String(retry) } },
    );
  }
  const station = currentStationId();
  const cache = caches.get(station);
  let body = cache && Date.now() - cache.at < CACHE_MS ? cache.body : null;
  if (!body) {
    // Souběžná volání sdílí jeden dotaz na broker (té stanice).
    let flight = inFlights.get(station);
    if (!flight) {
      flight = load()
        .catch(() => null)
        .finally(() => {
          inFlights.delete(station);
        });
      inFlights.set(station, flight);
    }
    body = await flight;
    if (body) caches.set(station, { at: Date.now(), body });
  }
  if (!body) {
    return Response.json({ tracks: [], requests: false, offline: true });
  }
  return new Response(body, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=10",
      // Víc stanic: obsah závisí na stanici (cookie / hlavička), ne jen na URL.
      ...(isMultiStation() ? { Vary: stationVary() } : {}),
    },
  });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
