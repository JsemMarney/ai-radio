import { NextResponse } from "next/server";
import { isCrossSiteRequest } from "@/lib/studio-guard";
import {
  STATION_COOKIE,
  getStation,
  isMultiStation,
  stationCookieOptions,
} from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Přepnutí stanice: POST {id} → cookie `station` (Lax, celý web, rok). CSRF stejně jako ostatní
 * POST (proxy + tady znovu): z cizí stránky nic. Id jen z whitelistu stations.json.
 */
export async function POST(request: Request) {
  if (isCrossSiteRequest(request.method, request.headers)) {
    return NextResponse.json({ error: "Požadavek z cizí stránky byl zablokován." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  let body: { id?: unknown };
  try {
    body = (await request.json()) as { id?: unknown };
  } catch {
    return NextResponse.json({ error: "Neplatné JSON tělo." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
  const station = getStation(id);
  if (!station || !isMultiStation()) {
    return NextResponse.json({ error: "Neznámá stanice." }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const res = NextResponse.json({ ok: true, id: station.id }, { headers: { "Cache-Control": "no-store" } });
  res.cookies.set(STATION_COOKIE, station.id, stationCookieOptions());
  return res;
}
