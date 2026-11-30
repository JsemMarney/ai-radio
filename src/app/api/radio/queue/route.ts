import { brokerJsonCached } from "@/lib/radio-broker";
import { publicCacheHeaders } from "@/lib/shared-cache";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EMPTY_QUEUE = {
  upcoming: [],
  schedule: [],
  nextUp: null,
  reserved: null,
  queueRemaining: 0,
  offline: true,
};

/** Náhled fronty je pro broadcaster drahý (desítky souběžných dotazů = sekundy) → sdílet 3 s. */
const QUEUE_TTL_MS = 3_000;

async function handleGET(request: Request) {
  const url = new URL(request.url);
  // Jen číslo — nic dalšího se do dotazu na broker nepropašuje (?limit=5&x=…).
  const n = Number.parseInt(url.searchParams.get("limit") ?? "5", 10);
  const limit = Number.isFinite(n) ? Math.min(Math.max(n, 1), 100) : 5;
  const data = await brokerJsonCached(`/queue?limit=${limit}`, QUEUE_TTL_MS);
  if (!data) return Response.json(EMPTY_QUEUE, { headers: { "Cache-Control": "no-store" } });
  return Response.json(data, { headers: publicCacheHeaders(3, 10) });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
