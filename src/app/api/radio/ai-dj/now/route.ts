import { requireStudio } from "@/lib/studio-guard";
import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Vygenerovat AI vstup a pustit ho hned. */
async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  // Volitelně {"quiz":"year"|"artist"} — kvíz ze studia.
  const body = await request.text().catch(() => "");
  const res = await brokerFetch("/ai-dj/now", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body || "{}",
    timeoutMs: 110_000,
  });
  const data = await res.json().catch(() => ({ error: "Broker nevrátil odpověď." }));
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
