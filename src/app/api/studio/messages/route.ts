import { requireStudio } from "@/lib/studio-guard";
import { listMessages, updateMessages } from "@/lib/messages";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Vzkazy posluchačů pro moderátora. */
async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  return Response.json({ messages: await listMessages() });
}

/** { action: "read" | "delete" | "readAll", id? } */
async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const body = (await request.json().catch(() => ({}))) as { action?: unknown; id?: unknown };
  const action = body.action;
  if (action !== "read" && action !== "delete" && action !== "readAll") {
    return Response.json({ ok: false, error: "Neznámá akce." }, { status: 400 });
  }
  const ok = await updateMessages(action, typeof body.id === "string" ? body.id : undefined);
  return Response.json({ ok }, { status: ok ? 200 : 404 });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
export const POST = withStation(handlePOST);
