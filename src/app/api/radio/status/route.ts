import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGET() {
  const res = await brokerFetch("/status");
  if (!res.ok) {
    return Response.json({
      broadcasting: false,
      offline: true,
      nowPlaying: null,
      trackStartedAt: null,
      recentlyPlayed: [],
      listeners: 0,
      queueRemaining: 0,
      streamUrl: "/api/radio/stream",
    });
  }

  const data = await res.json();
  return Response.json({
    ...data,
    streamUrl: "/api/radio/stream",
  });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
