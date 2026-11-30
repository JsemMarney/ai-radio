import { subscribeStationEvents } from "@/lib/sse-hub";
import { acquireSseSlot, clientIp } from "@/lib/stream-guard";
import { currentStationId, withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-store",
  Connection: "keep-alive",
} as const;

/**
 * SSE stavu stanice. Všichni posluchači stanice sdílí jedno spojení webu na broker (sse-hub.ts):
 * hned dostanou poslední stav, pak každou změnu; heartbeat, offline a obnova spojení řeší hub.
 */
async function handleGET(request: Request) {
  const slot = acquireSseSlot(clientIp(request));
  if (!slot.ok) {
    return new Response("Příliš mnoho otevřených spojení.", {
      status: 429,
      headers: { "Retry-After": "30", "Cache-Control": "no-store" },
    });
  }
  return new Response(subscribeStationEvents(currentStationId(), request.signal, slot.release), { headers: SSE_HEADERS });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
