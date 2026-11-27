import { getStationConfig } from "@/lib/station-config";
import { withStation } from "@/lib/stations";

export const dynamic = "force-dynamic";

async function handleGET() {
  return Response.json(getStationConfig());
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
