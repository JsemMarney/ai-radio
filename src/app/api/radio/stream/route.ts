import { brokerStream } from "@/lib/radio-broker";
import { streamSigningKey, verifySignedPath } from "@/lib/link-signing";
import { acquireStreamSlot, clampBurst, clientIp } from "@/lib/stream-guard";
import { fallbackFingerprint } from "@/lib/login-rate-limit";
import { LISTENER_KEY_HEADER, streamListenerKey } from "@/lib/listener-keys";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STREAM_PATH = "/api/radio/stream";

const ICY_HEADERS = [
  "icy-metaint",
  "icy-name",
  "icy-genre",
  "icy-br",
  "icy-pub",
] as const;

async function handleGET(request: Request) {
  const url = new URL(request.url);
  if (
    !verifySignedPath(
      streamSigningKey(STREAM_PATH),
      url.searchParams.get("exp"),
      url.searchParams.get("sig"),
    )
  ) {
    return new Response("Neplatný nebo expirovaný stream odkaz.", {
      status: 403,
    });
  }

  const slot = acquireStreamSlot(clientIp(request));
  if (!slot.ok) {
    return new Response(slot.reason, {
      status: 429,
      headers: { "Retry-After": "30", "Cache-Control": "no-store" },
    });
  }

  const listenerKey = streamListenerKey(clientIp(request) ?? fallbackFingerprint(request.headers), request.headers.get("user-agent"));
  const fmt = url.searchParams.get("format");
  const burst = clampBurst(url.searchParams.get("burst"));
  const query = burst ? `?burst=${burst.toFixed(1)}` : "";
  const res = await brokerStream(
    `${fmt === "lo" ? "/stream.lo.aac" : fmt === "hi" ? "/stream.hi.aac" : fmt === "aac" ? "/stream.aac" : "/stream"}${query}`,
    // Přehrávače s ICY (ETS2 / YMN One CarPlay, VLC…) si řeknou o titulky skladeb.
    // signal: odchod posluchače zavře i spojení na broadcaster (nezůstane viset).
    // x-listener-key: anonymní otisk posluchače (jen pro počítání unikátních posluchačů za den v broadcasteru).
    request.headers.get("icy-metadata") === "1"
      ? { headers: { "Icy-MetaData": "1", [LISTENER_KEY_HEADER]: listenerKey }, signal: request.signal }
      : { headers: { [LISTENER_KEY_HEADER]: listenerKey }, signal: request.signal },
  ).catch(() => null);
  if (!res || !res.ok || !res.body) {
    slot.release();
    return new Response("Rádio stream není dostupný. Spusť broadcaster.", {
      status: 503,
    });
  }

  const headers = new Headers({
    "Content-Type": res.headers.get("content-type") ?? "audio/mpeg",
    "Cache-Control": "no-cache, no-store, must-revalidate, private",
    Pragma: "no-cache",
    "Accept-Ranges": "none",
    Connection: "keep-alive",
  });

  for (const key of ICY_HEADERS) {
    const value = res.headers.get(key);
    if (value) headers.set(key, value);
  }

  // Když broadcaster spojení ukončí (restart, vypnutí), nenechat chybu propadnout
  // jako unhandledRejection — posluchač se prostě znovu připojí.
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  // Místo se uvolní, až posluchač odejde (pipe skončí nebo se zruší).
  res.body
    .pipeTo(writable)
    .catch(() => {})
    .finally(slot.release);
  request.signal?.addEventListener("abort", slot.release, { once: true });

  return new Response(readable, { headers });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
