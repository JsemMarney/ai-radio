import { brokerJsonCached } from "@/lib/radio-broker";
import { publicCacheHeaders } from "@/lib/shared-cache";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Stav stanice — stejný pro všechny posluchače; stejný klíč sdílí i /api/nowplaying a feed. */
const STATUS_TTL_MS = 2_000;

async function handleGET() {
  const data = await brokerJsonCached<Record<string, unknown>>("/status", STATUS_TTL_MS);
  if (!data) {
    return Response.json(
      {
        broadcasting: false,
        offline: true,
        nowPlaying: null,
        trackStartedAt: null,
        recentlyPlayed: [],
        listeners: 0,
        queueRemaining: 0,
        streamUrl: "/api/radio/stream",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  return Response.json(
    {
      ...data,
      streamUrl: "/api/radio/stream",
    },
    { headers: publicCacheHeaders(2, 5) },
  );
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
