import { brokerFetch } from "@/lib/radio-broker";
import { createLimiter, listenerKeys } from "@/lib/listener-keys";
import { readBodyCapped } from "@/lib/fivem-report";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const limited = createLimiter(6);

/** Týdenní žebříček kvízu + otázka dne (když dnes zazněla). */
async function handleGET() {
  const res = await brokerFetch("/activities");
  if (!res.ok) return Response.json({ board: { week: "", top: [] }, question: null });
  return Response.json(await res.json(), { headers: { "Cache-Control": "no-store" } });
}

/** Odpověď na otázku dne — jedna na posluchače. */
async function handlePOST(request: Request) {
  let body: { name?: unknown; text?: unknown; client?: unknown };
  const raw = await readBodyCapped(request, 16 * 1024).catch(() => null);
  if (raw === null) return Response.json({ ok: false, error: "Moc velký požadavek." }, { status: 413 });
  try {
    const parsed: unknown = JSON.parse(raw);
    body = parsed && typeof parsed === "object" ? (parsed as typeof body) : {};
  } catch {
    return Response.json({ ok: false, error: "Neplatný JSON." }, { status: 400 });
  }
  const { net, voter } = listenerKeys(request, body.client);
  if (limited(net)) {
    return Response.json({ ok: false, error: "Moc pokusů, zkus to za chvíli." }, { status: 429 });
  }
  const res = await brokerFetch("/activities/answer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: body.name, text: body.text, voter, net }),
  });
  const data = (await res.json().catch(() => ({ ok: false, error: "Rádio je offline." }))) as {
    ok?: boolean;
    error?: string;
  };
  return Response.json(data, { status: res.ok ? 200 : res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
export const POST = withStation(handlePOST);
