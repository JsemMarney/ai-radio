import { brokerFetch } from "@/lib/radio-broker";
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

async function handleGET(request: Request) {
  const url = new URL(request.url);
  // Jen číslo — nic dalšího se do dotazu na broker nepropašuje (?limit=5&x=…).
  const n = Number.parseInt(url.searchParams.get("limit") ?? "5", 10);
  const limit = Number.isFinite(n) ? Math.min(Math.max(n, 1), 100) : 5;
  const res = await brokerFetch(`/queue?limit=${limit}`);

  if (!res.ok) {
    return Response.json(EMPTY_QUEUE);
  }

  try {
    const data = await res.json();
    return Response.json(data);
  } catch {
    return Response.json(EMPTY_QUEUE);
  }
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
