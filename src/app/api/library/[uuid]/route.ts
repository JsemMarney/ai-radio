import { publicError } from "@/lib/api-error";
import { requireStudio } from "@/lib/studio-guard";
import { appendAudit } from "@/lib/audit-log";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { NextResponse } from "next/server";
import { deleteLibraryTrack, getDownloadsDir, getTrack, isTrackId } from "@/lib/library";
import { brokerFetch } from "@/lib/radio-broker";
import { readRadioState, writePlaylistState } from "@/lib/radio-state";
import { currentStationId, listStations, runWithStation, stationPaths, withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function detachFromRadio(uuid: string): Promise<void> {
  await brokerFetch("/queue/remove", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uuid }),
  }).catch(() => {});

  const state = await readRadioState();
  const inBag = state.playlistBag.includes(uuid);
  const isNowPlaying = state.nowPlaying?.uuid === uuid;

  if (inBag || state.lastPlayedUuid === uuid) {
    await writePlaylistState(
      state.playlistBag.filter((id) => id !== uuid),
      state.lastPlayedUuid === uuid ? null : state.lastPlayedUuid,
    );
  }

  if (isNowPlaying) {
    await brokerFetch("/skip", { method: "POST" }).catch(() => {});
  }
}

async function handleDELETE(
  request: Request,
  context: { params: Promise<{ uuid: string }> },
) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  try {
    const { uuid } = await context.params;
    const trimmed = uuid?.trim();
    if (!isTrackId(trimmed)) {
      return NextResponse.json({ error: "Neplatné uuid." }, { status: 400 });
    }

    const track = await getTrack(trimmed);
    if (!track) {
      return NextResponse.json({ error: "Skladba nenalezena." }, { status: 404 });
    }

    // Sdílená knihovna: skladbu odpojit ze všech stanic, které z téže složky hrají (fronta, stav).
    const lib = getDownloadsDir();
    for (const st of listStations()) {
      if (st.id !== currentStationId() && stationPaths(st.id).libraryDir !== lib) continue;
      await runWithStation(st.id, () => detachFromRadio(trimmed)).catch(() => {});
    }
    await deleteLibraryTrack(trimmed);
    void appendAudit({ action: "track-delete", detail: `${track.title ?? ""} (${trimmed})`, ip: getBestEffortIp(request) });

    return NextResponse.json({ ok: true });
  } catch (error) {
    const code =
      error instanceof Error && "code" in error
        ? String((error as NodeJS.ErrnoException).code)
        : "";
    const locked =
      code === "EBUSY" ||
      code === "EPERM" ||
      (error instanceof Error && /EBUSY|EPERM|locked|používá/i.test(error.message));
    const message = publicError(error, "Smazání selhalo.", { context: "[library-delete]" });

    return NextResponse.json(
      {
        error: locked
          ? "Soubor je zámčený (právě hraje ve streamu). Zkus Skip a smaž znovu."
          : message,
      },
      { status: locked ? 409 : 500 },
    );
  }
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const DELETE = withStation(handleDELETE);
