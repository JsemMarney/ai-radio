import { publicError } from "@/lib/api-error";
import { requireStudio } from "@/lib/studio-guard";
import { createPlaylistJob, getJob, startPlaylistJob } from "@/lib/jobs";
import { ensureDownloadsDir } from "@/lib/library";
import { fetchSpotifyTrackMeta } from "@/lib/spotify";
import { getSuggestion, listSuggestions, updateSuggestion } from "@/lib/suggestions";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Návrhy, jejichž stažení se právě zakládá (ochrana proti dvojkliku / souběžným požadavkům). */
const startingDownloads = new Set<string>();

/** Návrhy posluchačů pro moderátora. */
async function handleGET(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const list = await listSuggestions();
  // Hotové stahování zmizí z návrhů; selhané se vrátí mezi nové (dá se zkopírovat a zkusit doma).
  // GET je jen čtecí: stav se přepočítá v odpovědi, do úložiště se nezapisuje.
  for (const s of list.filter((x) => x.status === "downloading" && x.jobId)) {
    const job = await getJob(s.jobId!);
    if (!job || job.status === "done" || job.status === "failed") {
      const ok = job?.status === "done" && job.failed === 0;
      s.status = ok ? "dismissed" : "new";
    }
  }
  return Response.json({ suggestions: list.filter((s) => s.status !== "dismissed") });
}

/** { id, action: "download" | "dismiss" } — stáhnout do knihovny nebo zahodit. */
async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const body = (await request.json().catch(() => ({}))) as { id?: unknown; action?: unknown };
  const id = typeof body.id === "string" ? body.id : "";
  const suggestion = id ? await getSuggestion(id) : null;
  if (!suggestion) return Response.json({ ok: false, error: "Návrh nenalezen." }, { status: 404 });

  if (body.action === "dismiss") {
    await updateSuggestion(id, { status: "dismissed" });
    return Response.json({ ok: true });
  }
  if (body.action === "download") {
    // Už se stahuje (běžící job) nebo právě startuje jiný požadavek → 409 místo druhého stažení.
    if (startingDownloads.has(id)) {
      return Response.json({ ok: false, error: "Stahování už běží." }, { status: 409 });
    }
    if (suggestion.status === "downloading" && suggestion.jobId) {
      const running = await getJob(suggestion.jobId);
      if (running && (running.status === "queued" || running.status === "running")) {
        return Response.json({ ok: false, error: "Stahování už běží." }, { status: 409 });
      }
    }
    startingDownloads.add(id);
    try {
      await ensureDownloadsDir();
      const meta = await fetchSpotifyTrackMeta(suggestion.spotifyId);
      const job = await createPlaylistJob({ title: `${meta.artist} — ${meta.title}`, tracks: [meta], source: "track" });
      startPlaylistJob(job.id, [meta]);
      await updateSuggestion(id, { status: "downloading", jobId: job.id });
      return Response.json({ ok: true, jobId: job.id });
    } catch (err) {
      return Response.json(
        { ok: false, error: publicError(err, "Stažení se nepodařilo spustit.", { context: "[suggestions]" }) },
        { status: 500 },
      );
    } finally {
      startingDownloads.delete(id);
    }
  }
  return Response.json({ ok: false, error: "Neznámá akce." }, { status: 400 });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
export const POST = withStation(handlePOST);
