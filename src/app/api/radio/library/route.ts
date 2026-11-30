import { createHash } from "node:crypto";
import { brokerFetch } from "@/lib/radio-broker";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { publicCacheHeaders, sharedCached, stationKey } from "@/lib/shared-cache";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Krátká serverová cache — rok / blokace se mění s kvízem a frontou, proto ne déle. */
const CACHE_MS = 10_000;
/** Štědrý limit na IP (běžný přehrávač volá jednou za otevření panelu). */
const PER_IP_PER_MIN = 120;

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

/** Tělo + ETag (hash obsahu) — prohlížeč se pak ptá If-None-Match a dostane 304 bez těla. */
async function load(): Promise<{ body: string; etag: string } | null> {
  const res = await brokerFetch("/library");
  if (!res.ok) return null;
  const body = JSON.stringify(await res.json());
  return { body, etag: `"lib-${createHash("sha1").update(body).digest("base64url").slice(0, 22)}"` };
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
  // Cache i souběžný dotaz zvlášť pro každou stanici (klíč nese stanici; jiná knihovna po žánrovém filtru).
  const cached = await sharedCached(stationKey("library"), CACHE_MS, load);
  if (!cached) {
    return Response.json({ tracks: [], requests: false, offline: true }, { headers: { "Cache-Control": "no-store" } });
  }
  // Víc stanic: obsah závisí na stanici (cookie / hlavička), ne jen na URL → Vary (publicCacheHeaders).
  const headers = { ...publicCacheHeaders(10, 30), ETag: cached.etag };
  if (ifNoneMatch(request.headers.get("if-none-match"), cached.etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(cached.body, { headers: { ...headers, "Content-Type": "application/json" } });
}

function ifNoneMatch(header: string | null, etag: string): boolean {
  return !!header && header.split(/\s*,\s*/).some((t) => t === etag || t === `W/${etag}` || t === "*");
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
