import { requireStudio } from "@/lib/studio-guard";
import { appendAudit } from "@/lib/audit-log";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { isTrackId, listTracks, updateTrackInfo } from "@/lib/library";
import { invalidateTrackCache } from "@/lib/radio-playlist";
import { stationMembership } from "@/lib/station-library";
import { getStation, isValidStationId, listStations, withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_TRACKS = 1000;

/**
 * Ruční přiřazení skladeb ke stanicím (sdílená knihovna) — zapisuje jen pole `stations` v info.json.
 *
 *   { uuids: [...], op: "set",    stations: ["miss", "barz"] }  — přesně tyhle stanice ([] = nikde)
 *   { uuids: [...], op: "auto" }                                — zpět na automatiku podle žánru
 *   { uuids: [...], op: "add",    station: "barz" }             — přidat stanici (k tomu, kde hraje teď)
 *   { uuids: [...], op: "remove", station: "barz" }             — odebrat stanici
 *
 * add / remove vychází z toho, kde skladba hraje TEĎ (i automaticky), a výsledek uloží ručně.
 */
async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const uuids = Array.isArray(body?.uuids) ? [...new Set(body.uuids.filter(isTrackId))] : [];
  const op = body?.op;
  if (!uuids.length || uuids.length > MAX_TRACKS) {
    return Response.json({ error: `Vyber 1–${MAX_TRACKS} skladeb.` }, { status: 400 });
  }
  if (op !== "set" && op !== "auto" && op !== "add" && op !== "remove") {
    return Response.json({ error: "Neznámá akce (set / auto / add / remove)." }, { status: 400 });
  }
  let target: string[] | null = null;
  let station: string | null = null;
  if (op === "set") {
    if (!Array.isArray(body?.stations) || body.stations.some((s) => !isValidStationId(s))) {
      return Response.json({ error: "Neplatný seznam stanic." }, { status: 400 });
    }
    // Pořadí jako ve stations.json, bez duplicit.
    const wanted = new Set(body.stations as string[]);
    target = listStations().map((s) => s.id).filter((id) => wanted.has(id));
  }
  if (op === "add" || op === "remove") {
    if (!isValidStationId(body?.station)) {
      return Response.json({ error: "Neplatná stanice." }, { status: 400 });
    }
    station = getStation(body.station)!.id;
  }

  const all = await listTracks();
  const membership = await stationMembership(all);
  const byId = new Map(all.map((t) => [t.uuid, t]));
  const order = listStations().map((s) => s.id);
  let changed = 0;
  let missing = 0;
  for (const uuid of uuids) {
    const track = byId.get(uuid);
    if (!track) {
      missing++;
      continue;
    }
    let next: string[] | null;
    if (op === "auto") next = null;
    else if (op === "set") next = target;
    else {
      const now = new Set(membership.stationsOf(track));
      if (op === "add") now.add(station!);
      else now.delete(station!);
      next = order.filter((id) => now.has(id));
    }
    const res = await updateTrackInfo(uuid, (cur) => {
      const before = Array.isArray(cur.stations) ? JSON.stringify(cur.stations) : null;
      const after = next ? JSON.stringify(next) : null;
      if (before === after) return null;
      // undefined = pole z info.json odebrat (automatika).
      return { stations: next ?? undefined };
    });
    if (res) changed++;
    else missing++;
  }
  invalidateTrackCache();
  void appendAudit({
    action: "track-stations",
    detail: `${op}${station ? ` ${station}` : ""}${target ? ` [${target.join(",")}]` : ""} · ${uuids.length} skladeb`,
    ip: getBestEffortIp(request),
  });

  const fresh = await listTracks();
  const after = await stationMembership(fresh);
  const set = new Set(uuids);
  return Response.json({
    ok: true,
    changed,
    missing,
    tracks: fresh
      .filter((t) => set.has(t.uuid))
      .map((t) => ({ uuid: t.uuid, stations: after.manual(t), onStations: after.stationsOf(t) })),
  });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
