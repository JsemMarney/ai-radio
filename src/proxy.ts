import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getIcecastListenUrl, isIcecastEnabled } from "@/lib/icecast-config";
import { getMicWsUrl, isMicSameOrigin } from "@/lib/mic-input";
import {
  STUDIO_COOKIE,
  getStudioPassword,
  getStudioPasswordProblem,
  verifySession,
  warnStudioPasswordProblem,
} from "@/lib/studio-auth";
import {
  isCrossSiteRequest,
  isProtectedPath,
  isStudioAreaPath,
  isStudioIpAllowed,
  normalizePath,
} from "@/lib/studio-guard";
import { LISTENER_KEY_HEADER } from "@/lib/listener-keys";
import {
  STATION_COOKIE,
  STATION_HEADER,
  isMultiStation,
  isValidStationId,
  resolveStationId,
  stationCookieOptions,
  stationFromPath,
} from "@/lib/stations";

// Seznam chráněných cest (PROTECTED_PREFIXES) a jejich normalizace je v src/lib/studio-guard.ts —
// sdílí ho proxy, route handlery (requireStudio) i scripts/test-studio-auth.ts.

/** Hlavičky, které smí nastavit jen náš server (web → broadcaster) — od klienta je zahodíme. */
const INTERNAL_HEADERS = [LISTENER_KEY_HEADER, "x-nonce"];

const NOINDEX = "noindex, nofollow, noarchive";

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function buildCsp(nonce: string, host: string | null, embeddable = false): string {
  const dev = process.env.NODE_ENV !== "production";
  const media = ["'self'", "blob:"];
  if (isIcecastEnabled()) {
    const icecast = originOf(getIcecastListenUrl());
    if (icecast) media.push(icecast);
  }
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    // Styly nejsou spustitelný kód; Next/React je vkládá i inline.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self'",
    `media-src ${media.join(" ")}`,
    // WebSocket mikrofonu ve studiu míří na port broadcasteru.
    `connect-src 'self' ${
      isMicSameOrigin() && host
        ? `ws://${host} wss://${host}`
        : (originOf(getMicWsUrl(host).replace(/^ws/, "http"))?.replace(/^http/, "ws") ?? "")
    }${dev ? " ws: wss:" : ""}`,
    // Service worker (PWA) — 'strict-dynamic' by ho jinak zablokoval.
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // Lokálně smí stránku zobrazit jen naše /dev/devices (náhled na různá zařízení).
    // Výjimka: /embed (mini přehrávač) smí být vložený kdekoli.
    embeddable ? "frame-ancestors *" : dev ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
  ].join("; ");
}

/** `pathname` = vnitřní cesta (bez předpony stanice) — ochrana studia a API se řídí jí, ne adresou v prohlížeči. */
async function authorize(request: NextRequest, pathname: string): Promise<NextResponse | null> {
  const isApi = normalizePath(pathname).startsWith("/api/");

  // Volitelný IP allowlist (STUDIO_ALLOWED_IPS) — mimo něj se studio tváří, že neexistuje.
  if (isStudioAreaPath(pathname) && !isStudioIpAllowed(request)) {
    return isApi
      ? NextResponse.json({ error: "Nenalezeno." }, { status: 404 })
      : new NextResponse("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
  }

  if (!isProtectedPath(pathname)) return null;

  const password = getStudioPassword();
  const problem = getStudioPasswordProblem();
  if (problem) warnStudioPasswordProblem();

  if (process.env.NODE_ENV === "production" && problem) {
    // Konkrétní důvod jen do logu serveru — ven nic o konfiguraci.
    if (isApi) {
      return NextResponse.json({ error: "Studio je dočasně nedostupné." }, { status: 503 });
    }
    const loginUrl = new URL("/studio/login", request.url);
    loginUrl.searchParams.set("error", "config");
    return NextResponse.redirect(loginUrl);
  }
  if (!password) return null; // vývoj bez hesla

  const token = request.cookies.get(STUDIO_COOKIE)?.value;
  if (await verifySession(token, password)) return null;

  if (isApi) {
    return NextResponse.json({ error: "Neautorizováno." }, { status: 401 });
  }
  const loginUrl = new URL("/studio/login", request.url);
  loginUrl.searchParams.set("next", request.nextUrl.pathname);
  return NextResponse.redirect(loginUrl);
}

/** Aplikace nemá server actions — požadavky s Next-Action posílají jen skenery a plní log chybami. */
function isServerActionProbe(request: NextRequest): boolean {
  return request.headers.has("next-action");
}

export async function proxy(request: NextRequest) {
  if (isServerActionProbe(request)) {
    return new NextResponse(null, { status: 404 });
  }
  // Víc stanic: `/barz/player`, `/barz/api/radio/stream`, `/barz/studio` → vnitřně `/player`, … se stanicí barz.
  // Všechny kontroly níž (studio, CSRF, noindex) běží nad vnitřní cestou, takže předpona nic neobejde.
  const routed = isMultiStation() ? stationFromPath(request.nextUrl.pathname) : null;
  const pathname = routed ? routed.rest : request.nextUrl.pathname;
  // `/barz` → `/barz/player` (kořen stanice je její přehrávač; bez toho by přesměrování ztratilo předponu).
  if (routed && routed.rest === "/") {
    return NextResponse.redirect(new URL(`/${routed.id}/player`, request.url));
  }
  const normalized = normalizePath(pathname);
  const isApi = normalized.startsWith("/api/");
  const noindex = isApi || isStudioAreaPath(pathname) || normalized.startsWith("/dev/");

  if (isApi && isCrossSiteRequest(request.method, request.headers)) {
    return NextResponse.json(
      { error: "Požadavek z cizí stránky byl zablokován." },
      { status: 403, headers: { "X-Robots-Tag": NOINDEX } },
    );
  }

  const denied = await authorize(request, pathname);
  if (denied) {
    denied.headers.set("X-Robots-Tag", NOINDEX);
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }

  const requestHeaders = new Headers(request.headers);
  for (const h of INTERNAL_HEADERS) requestHeaders.delete(h);

  // Víc stanic: stanice požadavku (?station= > x-station > cookie > výchozí) jde dál v hlavičce
  // x-station — layout a stránky ji čtou i v požadavku, který cookie teprve nastavuje.
  const multi = isMultiStation();
  const station = multi ? (routed?.id ?? resolveStationId(request)) : null;
  const pass = () => {
    if (!routed) return NextResponse.next({ request: { headers: requestHeaders } });
    const url = request.nextUrl.clone();
    url.pathname = routed.rest;
    url.searchParams.set("station", routed.id); // adresa stanice vyhrává nad případným ?station=
    return NextResponse.rewrite(url, { request: { headers: requestHeaders } });
  };
  if (station) requestHeaders.set(STATION_HEADER, station);
  else requestHeaders.delete(STATION_HEADER);

  if (isApi) {
    const response = pass();
    response.headers.set("X-Robots-Tag", NOINDEX);
    if (multi) response.headers.append("Vary", "Cookie");
    return response;
  }

  // Stránky: CSP s nonce — Next ho sám doplní ke svým skriptům.
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const embeddable = pathname === "/embed" || pathname.startsWith("/embed/");
  const csp = buildCsp(nonce, request.headers.get("host"), embeddable);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const response = pass();
  response.headers.set("Content-Security-Policy", csp);
  if (noindex) response.headers.set("X-Robots-Tag", NOINDEX);
  if (multi && station) {
    // Stránka závisí na cookie stanice → sdílené cache ji nesmí míchat.
    response.headers.append("Vary", "Cookie");
    // /player?station=barz → zapamatovat si stanici (přepínač, odkazy na konkrétní rádio).
    const q = routed?.id ?? request.nextUrl.searchParams.get("station")?.trim().toLowerCase();
    if (q && isValidStationId(q) && q === station && request.cookies.get(STATION_COOKIE)?.value !== q) {
      response.cookies.set(STATION_COOKIE, q, stationCookieOptions());
    }
  }
  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|brand/|.*\\.(?:svg|png|jpg|mp3|wav)$).*)",
    // API a studio VŽDY přes proxy — i s příponou (/api/audio/x.mp3, /studio/x.png),
    // jinak by výjimka pro statické soubory výše obešla přihlášení i CSRF kontrolu.
    "/api/:path*",
    "/studio/:path*",
    // Totéž s předponou stanice (/barz/api/x.mp3, /barz/studio/x.png) — jinak by přípona obešla kontroly.
    "/:station/api/:path*",
    "/:station/studio/:path*",
  ],
};
