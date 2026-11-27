import { requireStudio } from "@/lib/studio-guard";
import { appendAudit } from "@/lib/audit-log";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Studio: odpovědi na otázku dne, tipy v kvízu a žebříček (chráněno přihlášením do studia). Query: limit, offset. */
async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const src = new URL(request.url).searchParams;
  const qs = new URLSearchParams();
  for (const k of ["limit", "offset"]) {
    const v = src.get(k);
    if (v !== null && /^\d{1,6}$/.test(v)) qs.set(k, v);
  }
  const res = await brokerFetch(`/activities/moderation${qs.size ? `?${qs}` : ""}`);
  const data = await res.json().catch(() => ({ error: "Rádio je offline." }));
  return Response.json(data, { status: res.status, headers: { "Cache-Control": "no-store" } });
}

/** Studio: {target: "answer" | "quiz" | "player", id, hidden} nebo {action: "hideAllFlagged"}. */
async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const body = await request.text().catch(() => "");
  const res = await brokerFetch("/activities/moderate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body || "{}",
  });
  const data = await res.json().catch(() => ({ ok: false, error: "Rádio je offline." }));
  if (res.ok && (data as { count?: unknown }).count !== undefined) {
    void appendAudit({
      action: "activities-hide-flagged",
      detail: `skryto ${(data as { count?: unknown }).count}`,
      ip: getBestEffortIp(request),
    });
  }
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
export const POST = withStation(handlePOST);
