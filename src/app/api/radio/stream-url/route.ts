import { getPublicStreamUrl, isIcecastEnabled } from "@/lib/icecast-config";
import { brokerFetch } from "@/lib/radio-broker";
import { signPath, isLinkSigningEnabled, streamSigningKey } from "@/lib/link-signing";
import { STREAM_URL } from "@/lib/types";
import { currentStationId, isDefaultStation, isMultiStation } from "@/lib/stations";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGET(request: Request) {
  const requestUrl = new URL(request.url);
  const origin = requestUrl.origin;
  const fmt = requestUrl.searchParams.get("format");
  const aac = fmt === "aac" || fmt === "lo" || fmt === "hi";
  // Jiná než výchozí stanice: `station=<id>` v odkazu (externí přehrávače, embed bez cookie).
  const station = currentStationId();
  const foreign = isMultiStation() && !isDefaultStation(station);
  const withFormat = (u: string) => {
    const withSt = foreign ? `${u}${u.includes("?") ? "&" : "?"}station=${encodeURIComponent(station)}` : u;
    return aac ? `${withSt}${withSt.includes("?") ? "&" : "?"}format=${fmt}` : withSt;
  };

  // Icecast vysílá jen MP3 — AAC jde vždy přes broker. (Icecast má jen výchozí stanice.)
  if (isIcecastEnabled() && !aac && !foreign) {
    const statusRes = await brokerFetch("/status");
    if (statusRes.ok) {
      const data = (await statusRes.json()) as { icecastLive?: boolean; streamUrl?: string };
      if (data.icecastLive && data.streamUrl) {
        return Response.json({
          url: data.streamUrl,
          expiresAt: null,
          signed: false,
          icecast: true,
        });
      }
    }
  }

  const path = STREAM_URL;

  if (isLinkSigningEnabled()) {
    const signed = signPath(path, undefined, streamSigningKey(path, station));
    return Response.json({
      // Relativní URL — stejný origin jako stránka (CSP media-src 'self').
      url: withFormat(signed.url),
      expiresAt: signed.exp,
      signed: true,
      icecast: false,
    });
  }

  return Response.json({
    url: withFormat(aac || foreign || !isIcecastEnabled() ? path : getPublicStreamUrl(origin)),
    expiresAt: null,
    signed: false,
    icecast: false,
  });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
