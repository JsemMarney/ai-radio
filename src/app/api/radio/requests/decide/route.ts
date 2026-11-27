import { requireStudio } from "@/lib/studio-guard";
import { appendAudit } from "@/lib/audit-log";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";

async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const body = await request.json().catch(() => ({}));
  const res = await brokerFetch("/requests/decide", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: "Broker nevrátil odpověď." }));
  void appendAudit({
    action: "request-decide",
    detail: JSON.stringify(body).slice(0, 200),
    ip: getBestEffortIp(request),
  });
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
