import { applyFivemReport, parseFivemReport } from "@/lib/fivem-state";
import {
  FIVEM_MAX_BODY,
  FIVEM_TOKEN_MIN,
  SlidingWindowLimiter,
  checkBearer,
  getFivemToken,
  readBodyCapped,
} from "@/lib/fivem-report";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Hlášení ze hry (FiveM resource miss-radio): počasí, herní čas, počet hráčů a události z města.
 * Veřejná cesta (není ve studiových PROTECTED_PREFIXES v src/proxy.ts) — token si hlídá sama:
 * „Authorization: Bearer <FIVEM_API_TOKEN>“. Volá ji server FiveM, ne prohlížeč (žádné cookies ani CORS).
 */

const WINDOW_MS = 60_000;
/** 30 požadavků za minutu na IP a 30 pro všechny dohromady (resource posílá ~1–2 za minutu). */
const perIp = new SlidingWindowLimiter(30, WINDOW_MS);
const global = new SlidingWindowLimiter(30, WINDOW_MS);

const NO_STORE = { "Cache-Control": "no-store" };

function fail(status: number, error: string, headers: Record<string, string> = {}) {
  return Response.json({ ok: false, error }, { status, headers: { ...NO_STORE, ...headers } });
}

async function handlePOST(request: Request) {
  const token = getFivemToken();
  if (!token || token.length < FIVEM_TOKEN_MIN) return fail(503, "FiveM není nakonfigurované.");

  // Neověřené požadavky (i s chybným tokenem) jen per-IP limit — brzda hádání tokenu;
  // globální limit až po ověření, ať cizí spam nevyřadí legitimní hlášení ze hry.
  const ip = getBestEffortIp(request);
  const p = perIp.take(ip);
  if (!p.allowed) return fail(429, "Moc hlášení — zpomal.", { "Retry-After": String(p.retryAfterSec) });

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > FIVEM_MAX_BODY) return fail(413, "Tělo je větší než 16 KB.");

  if (!checkBearer(request.headers.get("authorization"), token))
    return fail(401, "Neplatný token.", { "WWW-Authenticate": "Bearer" });
  const g = global.take("*");
  if (!g.allowed) return fail(429, "Moc hlášení — zpomal.", { "Retry-After": String(g.retryAfterSec) });

  const raw = await readBodyCapped(request).catch(() => null);
  if (raw === null) return fail(413, "Tělo je větší než 16 KB.");

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail(400, "Neplatný JSON.");
  }
  const parsed = parseFivemReport(json);
  if (!parsed.ok) return fail(400, parsed.error);

  try {
    await applyFivemReport(parsed.report);
  } catch {
    return fail(500, "Hlášení se nepovedlo uložit.");
  }
  return Response.json({ ok: true }, { headers: NO_STORE });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
