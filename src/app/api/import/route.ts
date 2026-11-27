import { requireStudio } from "@/lib/studio-guard";
import { NextResponse } from "next/server";
import { ensureDownloadsDir } from "@/lib/library";
import { createPlaylistJob, startPlaylistJob } from "@/lib/jobs";
import {
  fetchSpotifyAlbum,
  fetchSpotifyPlaylist,
  fetchSpotifyTrackMeta,
  IMPORT_CHUNK_SIZE,
  parseSpotifyUrl,
  PLAYLIST_IMPORT_LIMIT,
} from "@/lib/spotify";
import { withStation } from "@/lib/stations";
import { publicError } from "@/lib/api-error";

export const runtime = "nodejs";
export const maxDuration = 300;

async function handlePOST(request: Request) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  let body: { url?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Neplatné JSON tělo." }, { status: 400 });
  }

  const url = body.url?.trim();
  if (!url) {
    return NextResponse.json({ error: "Chybí Spotify odkaz." }, { status: 400 });
  }

  const parsed = parseSpotifyUrl(url);
  if (parsed.kind === "unknown") {
    return NextResponse.json(
      {
        error:
          "Vlož Spotify odkaz na track, album nebo playlist (open.spotify.com/track|album|playlist/...).",
      },
      { status: 400 },
    );
  }

  await ensureDownloadsDir();

  try {
    if (parsed.kind === "track") {
      const meta = await fetchSpotifyTrackMeta(url);
      const job = await createPlaylistJob({
        title: `${meta.artist} — ${meta.title}`,
        tracks: [meta],
        source: "track",
      });
      startPlaylistJob(job.id, [meta]);

      return NextResponse.json({
        type: "track",
        jobId: job.id,
        job,
      });
    }

    const collection =
      parsed.kind === "album"
        ? await fetchSpotifyAlbum(url, PLAYLIST_IMPORT_LIMIT)
        : await fetchSpotifyPlaylist(url, PLAYLIST_IMPORT_LIMIT);

    if (!collection.tracks.length) {
      return NextResponse.json(
        {
          error:
            parsed.kind === "album"
              ? "Album neobsahuje žádné skladby."
              : "Playlist neobsahuje žádné skladby.",
        },
        { status: 400 },
      );
    }

    // Dlouhý playlist → víc menších importů po IMPORT_CHUNK_SIZE, stahují se za sebou.
    const parts: (typeof collection.tracks)[] = [];
    for (let i = 0; i < collection.tracks.length; i += IMPORT_CHUNK_SIZE) {
      parts.push(collection.tracks.slice(i, i + IMPORT_CHUNK_SIZE));
    }
    const jobs = [];
    for (const [index, tracks] of parts.entries()) {
      const job = await createPlaylistJob({
        title: parts.length > 1 ? `${collection.name} · část ${index + 1}/${parts.length}` : collection.name,
        tracks,
        source: parsed.kind === "album" ? "album" : "playlist",
      });
      startPlaylistJob(job.id, tracks);
      jobs.push(job);
    }

    return NextResponse.json({
      type: parsed.kind === "album" ? "album" : "playlist",
      jobId: jobs[0].id,
      playlist: {
        id: collection.id,
        name: collection.name,
        truncated: collection.truncated,
        limit: PLAYLIST_IMPORT_LIMIT,
        total: collection.tracks.length,
        parts: parts.length,
      },
      job: jobs[0],
      jobs,
    });
  } catch (error) {
    return NextResponse.json({ error: publicError(error, "Import selhal.", { context: "[import]" }) }, { status: 500 });
  }
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
