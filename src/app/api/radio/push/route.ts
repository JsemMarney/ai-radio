import { brokerFetch } from "@/lib/radio-broker";
import { createLimiter, listenerKeys } from "@/lib/listener-keys";
import { readBodyCapped } from "@/lib/fivem-report";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

const limited = createLimiter(10);

/** Veřejný klíč pro přihlášení k upozorněním (VAPID). */
async function handleGET() {
  const res = await brokerFetch("/push");
  const data = await res.json().catch(() => ({ error: "Rádio je offline." }));
  return Response.json(data, { status: res.status, headers: NO_STORE });
}

/** Přihlásit / odhlásit upozornění na kvíz: {endpoint, off?}. */
async function handlePOST(request: Request) {
  let body: { endpoint?: unknown; off?: unknown };
  const raw = await readBodyCapped(request, 16 * 1024).catch(() => null);
  if (raw === null) return Response.json({ ok: false, error: "Moc velký požadavek." }, { status: 413 });
  try {
    const parsed: unknown = JSON.parse(raw);
    body = parsed && typeof parsed === "object" ? (parsed as typeof body) : {};
  } catch {
    return Response.json({ ok: false, error: "Neplatný JSON." }, { status: 400 });
  }
  const { net } = listenerKeys(request, "");
  if (limited(net)) {
    return Response.json({ ok: false, error: "Moc pokusů, zkus to za chvíli." }, { status: 429 });
  }
  const res = await brokerFetch("/push", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      endpoint: body.endpoint,
      off: body.off === true,
    }),
  });
  const data = await res.json().catch(() => ({ ok: false, error: "Rádio je offline." }));
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
export const POST = withStation(handlePOST);
