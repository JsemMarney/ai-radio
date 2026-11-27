import { requireStudio } from "@/lib/studio-guard";
import { appendAudit } from "@/lib/audit-log";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const res = await brokerFetch("/skip", { method: "POST" });
  const data = await res.json().catch(() => ({ error: "Broker nevrátil odpověď." }));
  void appendAudit({ action: "skip", detail: `HTTP ${res.status}`, ip: getBestEffortIp(request) });
  return Response.json(data, { status: res.status });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
