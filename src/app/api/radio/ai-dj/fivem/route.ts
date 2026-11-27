import { requireStudio } from "@/lib/studio-guard";
import { FIVEM_LIMITS, addManualEvents, getFivemSnapshot } from "@/lib/fivem-state";
import { FIVEM_TOKEN_MIN, getFivemToken } from "@/lib/fivem-report";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Studio → FiveM moderátoři: poslední hlášení ze hry (jen pro čtení) a ruční události.
 * Chráněné heslem studia přes prefix /api/radio/ai-dj v src/proxy.ts (+ CSRF kontrola Origin).
 * Token se nikdy nevrací — jen jestli je nastavený.
 */

async function state() {
  const token = getFivemToken();
  return {
    tokenConfigured: token.length >= FIVEM_TOKEN_MIN,
    tokenTooShort: token.length > 0 && token.length < FIVEM_TOKEN_MIN,
    snapshot: await getFivemSnapshot(),
  };
}

async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  return Response.json(await state(), { headers: { "Cache-Control": "no-store" } });
}

/** { events: string[] } nebo { text: "řádek\nřádek" } — jedna událost na řádek. */
async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  let body: { events?: unknown; text?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ ok: false, error: "Neplatný JSON." }, { status: 400 });
  }
  const list = Array.isArray(body.events)
    ? body.events
    : typeof body.text === "string"
      ? body.text.split(/\r?\n/)
      : [];
  const lines = list.filter((x) => typeof x === "string" && x.trim());
  if (!lines.length) return Response.json({ ok: false, error: "Napiš aspoň jednu událost." }, { status: 400 });
  if (lines.length > FIVEM_LIMITS.eventsPerRequest)
    return Response.json(
      { ok: false, error: `Nejvýš ${FIVEM_LIMITS.eventsPerRequest} událostí naráz.` },
      { status: 400 },
    );
  try {
    const { added } = await addManualEvents(lines);
    return Response.json({ ok: true, added, ...(await state()) });
  } catch {
    return Response.json({ ok: false, error: "Události se nepovedlo uložit." }, { status: 500 });
  }
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
export const POST = withStation(handlePOST);
