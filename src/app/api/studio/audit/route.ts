import { readAudit } from "@/lib/audit-log";
import { requireStudio } from "@/lib/studio-guard";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/studio/audit?limit=100 → { entries: [{ts, action, detail, ip}] } (nejnovější první).
 * Ochrana: má být v PROTECTED_PREFIXES v src/proxy.ts ("/api/studio/audit"); pro případ,
 * že tam ještě není, si studiovou session ověřuje i sama (stejná logika jako proxy).
 */
async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const n = Number.parseInt(new URL(request.url).searchParams.get("limit") ?? "100", 10);
  const entries = await readAudit(Number.isFinite(n) ? n : 100);
  return Response.json({ entries }, { headers: { "Cache-Control": "no-store" } });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
