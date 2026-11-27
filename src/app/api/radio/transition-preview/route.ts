import { requireStudio } from "@/lib/studio-guard";
import { brokerFetch } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  const denied = await requireStudio(req);
  if (denied) return denied;
  const url = new URL(req.url);
  const qs = url.searchParams.toString();
  const path = qs ? `/transition-preview?${qs}` : "/transition-preview";
  const res = await brokerFetch(path);

  if (!res.ok || !res.body) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    return Response.json(
      { error: data.error ?? "Náhled přechodu není dostupný." },
      { status: res.status },
    );
  }

  return new Response(res.body, {
    headers: {
      "Content-Type": "audio/mpeg",
      "Cache-Control": "no-store",
    },
  });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
