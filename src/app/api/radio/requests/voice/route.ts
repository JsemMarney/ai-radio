import { requireStudio } from "@/lib/studio-guard";
import { brokerStream } from "@/lib/radio-broker";
import { withStation } from "@/lib/stations";
import { UUID_LOOSE_RE } from "@/lib/ids";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Hlasovka k přání — přehrání ve studiu. */
async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!UUID_LOOSE_RE.test(id)) return new Response("Neplatné id.", { status: 400 });
  const res = await brokerStream(`/requests/voice?id=${id}`);
  if (!res.ok || !res.body) return new Response("Hlasovka nenalezena.", { status: 404 });
  return new Response(res.body, {
    headers: { "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=3600" },
  });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
