import { requireStudio } from "@/lib/studio-guard";
import { getMicWsUrl, isMicSameOrigin, makeMicTicket, micStationQuery } from "@/lib/mic-input";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Krátkodobá vstupenka pro WebSocket mikrofonu (chráněno přihlášením do studia). */
async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  // Dvě oddělené jednorázové vstupenky: jedna pro /mic, druhá pro /monitor.
  const ticket = encodeURIComponent(makeMicTicket("mic"));
  const monitorTicket = encodeURIComponent(makeMicTicket("monitor"));
  // Stejný origin jako web: prohlížeč si doplní ws/wss a host sám (funguje i za HTTPS proxy).
  // Víc stanic přes startér (jeden port): `&station=` řekne startéru, na který broadcaster tunelovat.
  const st = micStationQuery();
  if (isMicSameOrigin()) {
    return Response.json(
      { path: `/mic?t=${ticket}${st}`, monitorPath: `/monitor?t=${monitorTicket}${st}` },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const base = getMicWsUrl(request.headers.get("host"));
  const withTicket = (u: string, t: string) => `${u}${u.includes("?") ? "&" : "?"}t=${t}`;
  return Response.json(
    { url: withTicket(base, ticket), monitorUrl: withTicket(base.replace(/\/mic(\?|$)/, "/monitor$1"), monitorTicket) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
