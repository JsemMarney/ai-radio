import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { renderBroadcastFile } from "@/lib/audio-process";
import { probeDuration, resolveFfmpeg } from "@/lib/ffmpeg";
import { analyzeAfterImport } from "@/lib/mix-analysis";
import {
  BROADCAST_FILENAME,
  findBroadcastInDir,
  getDataDir,
  getTrackDir,
  listTracks,
  readTrackInfo,
  resolveAudioPath,
  updateTrackInfo,
} from "@/lib/library";
import { withFileLock } from "@/lib/file-lock";
import { invalidateTrackCache } from "@/lib/radio-playlist";
import { fetchSpotifyTrackMeta } from "@/lib/spotify";
import { currentStationId } from "@/lib/stations";
import { UUID_RE } from "./ids";

const execFileAsync = promisify(execFile);

export type RemasterJob = {
  id: string;
  status: "running" | "done" | "failed";
  total: number;
  completed: number;
  failed: number;
  current: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};


function jobPath(id: string): string {
  return path.join(getDataDir(), "jobs", `remaster-${id}.json`);
}

/** Joby v paměti (id → stav) — zdroj pravdy za běhu; disk je jen atomicky zapisovaná kopie pro polling / restart. */
const jobsMem = new Map<string, RemasterJob>();
/** Běžící remaster podle stanice — druhý start místo druhého běhu vrátí ten stávající. */
const activeByStation = new Map<string, RemasterJob>();

async function saveJob(job: RemasterJob): Promise<void> {
  jobsMem.set(job.id, job);
  const file = jobPath(job.id);
  await mkdir(path.dirname(file), { recursive: true });
  // Unikátní tmp + rename: čtenář (polling) nikdy neuvidí rozepsaný / prázdný JSON.
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(job, null, 2), "utf8");
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, file);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw err;
        await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
      }
    }
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** Uložení stavu je best-effort — selhání zápisu nesmí shodit celý remaster (stav zůstává v paměti). */
async function saveJobSafe(job: RemasterJob): Promise<void> {
  try {
    await saveJob(job);
  } catch (err) {
    console.error("[remaster] uložení stavu jobu selhalo:", err);
  }
}

export async function getRemasterJob(id: string): Promise<RemasterJob | null> {
  // id přichází z URL — jen UUID, jinak by "../" četlo libovolný .json mimo jobs/.
  if (!UUID_RE.test(id)) return null;
  const mem = jobsMem.get(id);
  if (mem) return { ...mem };
  try {
    const raw = await readFile(jobPath(id), "utf8");
    return JSON.parse(raw) as RemasterJob;
  } catch {
    return null;
  }
}

async function resolveRemasterSource(
  uuid: string,
  info: { duration?: number | null },
): Promise<string | null> {
  const trackDir = getTrackDir(uuid);
  const meta = info.duration ?? 0;
  const minOk = meta > 0 ? Math.min(30, meta * 0.25) : 15;

  const sourcePath = path.join(trackDir, "source.mp3");
  if (existsSync(sourcePath)) {
    const dur = (await probeDuration(sourcePath)) ?? 0;
    if (dur >= minOk) return sourcePath;
  }

  const audio = await resolveAudioPath(uuid);
  if (!audio) return null;

  const probed = (await probeDuration(audio)) ?? 0;
  if (meta > 0 && probed > 0 && probed < minOk) {
    return existsSync(sourcePath) ? sourcePath : null;
  }

  return audio;
}

/** Zámek renderu skladby — dva procesy (stanice / web) nad sdílenou knihovnou nesmí renderovat naráz. */
function renderLockPath(uuid: string): string {
  return path.join(getTrackDir(uuid), ".render.lock");
}

const RENDER_LOCK = { staleMs: 90_000, waitMs: 240_000, onTimeout: "skip" as const };

export async function remasterTrack(
  uuid: string,
  ffmpeg: string,
  force = false,
): Promise<boolean> {
  if (!existsSync(getTrackDir(uuid))) return false;
  const res = await withFileLock(renderLockPath(uuid), () => remasterTrackUnlocked(uuid, ffmpeg, force), RENDER_LOCK);
  return res ?? false;
}

async function remasterTrackUnlocked(
  uuid: string,
  ffmpeg: string,
  force = false,
): Promise<boolean> {
  const info = await readTrackInfo(uuid);
  if (!info || info.status !== "ready") return false;

  const trackDir = getTrackDir(uuid);
  const broadcast = path.join(trackDir, BROADCAST_FILENAME);
  if (!force && existsSync(broadcast) && info.processedAt) {
    const meta = info.duration ?? 0;
    const probed = (await probeDuration(broadcast)) ?? 0;
    const minOk = meta > 0 ? Math.min(30, meta * 0.25) : 15;
    if (probed >= minOk) return true;
  }

  const source = await resolveRemasterSource(uuid, info);
  if (!source) return false;

  let catalogDuration = info.catalogDuration ?? null;
  if (!catalogDuration && info.spotifyId) {
    try {
      const meta = await fetchSpotifyTrackMeta(info.spotifyId);
      catalogDuration = meta.duration;
    } catch {
      catalogDuration = info.duration;
    }
  }

  const { masterPath, broadcastPath, trim } = await renderBroadcastFile(
    source,
    trackDir,
    ffmpeg,
    undefined,
    catalogDuration,
  );

  // Jen pole renderu (zámek + čtení těsně před zápisem): ruční přiřazení stanic, zdraví apod. zůstanou.
  await updateTrackInfo(uuid, {
    audioFile: path.basename(masterPath),
    broadcastFile: path.basename(broadcastPath),
    catalogDuration: catalogDuration ?? info.catalogDuration ?? info.duration,
    duration: catalogDuration ?? info.duration,
    trimStart: trim.trimStart,
    trimEnd: trim.trimEnd,
    playDuration: trim.playDuration,
    processedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await analyzeAfterImport(uuid);

  return true;
}

export async function startRemasterJob(force = false): Promise<RemasterJob> {
  const station = currentStationId();
  const running = activeByStation.get(station);
  if (running) return { ...running };

  // Guard se nastaví synchronně (před prvním await) — dva souběžné starty nespustí dva běhy.
  const job: RemasterJob = {
    id: randomUUID(),
    status: "running",
    total: 0,
    completed: 0,
    failed: 0,
    current: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  activeByStation.set(station, job);
  jobsMem.set(job.id, job);

  let tracks: Awaited<ReturnType<typeof listTracks>>;
  try {
    tracks = await listTracks({ readyOnly: true });
  } catch (err) {
    job.status = "failed";
    job.error = err instanceof Error ? err.message : "Načtení knihovny selhalo.";
    job.finishedAt = new Date().toISOString();
    activeByStation.delete(station);
    await saveJobSafe(job);
    return { ...job };
  }
  job.total = tracks.length;
  await saveJobSafe(job);

  void runRemasterJob(job, tracks, force, station);
  return { ...job };
}

async function runRemasterJob(
  job: RemasterJob,
  tracks: Awaited<ReturnType<typeof listTracks>>,
  force: boolean,
  station: string,
): Promise<void> {
  try {
    const ffmpeg = await resolveFfmpeg();
    if (!ffmpeg) {
      job.status = "failed";
      job.error = "ffmpeg nenalezen";
      job.finishedAt = new Date().toISOString();
      await saveJobSafe(job);
      return;
    }

    for (const track of tracks) {
      job.current = `${track.artist} — ${track.title}`;
      await saveJobSafe(job);

      try {
        const ok = await remasterTrack(track.uuid, ffmpeg, force);
        if (ok) job.completed += 1;
        else job.failed += 1;
      } catch {
        job.failed += 1;
      }
      await saveJobSafe(job);
    }

    job.status = job.failed === job.total ? "failed" : "done";
    job.current = null;
    job.finishedAt = new Date().toISOString();
    await saveJobSafe(job);
    invalidateTrackCache();
  } catch (err) {
    job.status = "failed";
    job.current = null;
    job.error = err instanceof Error ? err.message : "Remaster selhal.";
    job.finishedAt = new Date().toISOString();
    await saveJobSafe(job);
  } finally {
    activeByStation.delete(station);
    pruneJobsMem();
  }
}

/** Dokončené joby starší než hodina z paměti pryč (na disku zůstávají a getRemasterJob je načte). */
function pruneJobsMem(): void {
  const cutoff = Date.now() - 3600_000;
  for (const [id, j] of jobsMem) {
    if (j.finishedAt && Date.parse(j.finishedAt) < cutoff) jobsMem.delete(id);
  }
}

/**
 * Cache úspěšné kontroly broadcast souboru (cesta + velikost + mtime) — ffprobe se nespouští při každé
 * přípravě skladby. Změna velikosti / mtime (poškozený, přepsaný, zkrácený soubor) cache zneplatní.
 */
const probeOkCache = new Map<string, { size: number; mtimeMs: number; probed: number }>();
const PROBE_CACHE_MAX = 5000;

async function probeDurationCached(file: string): Promise<number | null> {
  let st: { size: number; mtimeMs: number } | null = null;
  try {
    const x = await stat(file);
    st = { size: x.size, mtimeMs: x.mtimeMs };
  } catch {
    return null;
  }
  const hit = probeOkCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && st.size > 0) return hit.probed;
  const probed = await probeDuration(file);
  if (probed && probed > 0 && st.size > 0) {
    if (probeOkCache.size >= PROBE_CACHE_MAX) probeOkCache.clear();
    probeOkCache.set(file, { ...st, probed });
  }
  return probed;
}

/** Běžící ensureBroadcastFile podle uuid — dva souběžné remastery by psaly do stejného .tmp. */
const ensureInFlight = new Map<string, Promise<string | null>>();

export function ensureBroadcastFile(uuid: string): Promise<string | null> {
  const running = ensureInFlight.get(uuid);
  if (running) return running;
  const p = ensureBroadcastFileUncached(uuid).finally(() => {
    ensureInFlight.delete(uuid);
  });
  ensureInFlight.set(uuid, p);
  return p;
}

async function ensureBroadcastFileUncached(uuid: string): Promise<string | null> {
  const trackDir = getTrackDir(uuid);
  const info = await readTrackInfo(uuid);
  const existing = await findBroadcastInDir(trackDir);

  const metaDuration = info?.duration ?? 0;
  if (existing && metaDuration > 0) {
    const probed = await probeDurationCached(existing);
    const minOk = Math.min(30, metaDuration * 0.25);
    if (probed && probed >= minOk) return existing;
    // Poškozený broadcast — zkus znovu z masteru / stažení
  } else if (existing) {
    return existing;
  }

  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) return resolveAudioPath(uuid);

  try {
    // Pod zámkem znovu zkontrolovat: druhá stanice mohla soubor mezitím vyrenderovat.
    await withFileLock(
      renderLockPath(uuid),
      async () => {
        const again = await findBroadcastInDir(trackDir);
        if (again && metaDuration > 0) {
          const probed = await probeDurationCached(again);
          if (probed && probed >= Math.min(30, metaDuration * 0.25)) return;
        } else if (again && !existing) {
          return;
        }
        await remasterTrackUnlocked(uuid, ffmpeg, true);
      },
      RENDER_LOCK,
    );
  } catch {
    return resolveAudioPath(uuid);
  }

  const refreshed = await findBroadcastInDir(trackDir);
  if (refreshed && metaDuration > 0) {
    const probed = await probeDurationCached(refreshed);
    const minOk = Math.min(30, metaDuration * 0.25);
    if (!probed || probed < minOk) return resolveAudioPath(uuid);
  }
  return refreshed ?? resolveAudioPath(uuid);
}

export async function getToolVersions(): Promise<{
  ffmpeg: string | null;
  ytDlp: string | null;
}> {
  let ffmpeg: string | null = null;
  let ytDlp: string | null = null;

  const ff = await resolveFfmpeg();
  if (ff) {
    try {
      const { stdout } = await execFileAsync(ff, ["-version"], { timeout: 8000 });
      ffmpeg = stdout.split("\n")[0]?.trim() ?? ff;
    } catch {
      ffmpeg = ff;
    }
  }

  try {
    const { stdout } = await execFileAsync("yt-dlp", ["--version"], {
      timeout: 8000,
    });
    ytDlp = stdout.trim();
  } catch {
    ytDlp = null;
  }

  return { ffmpeg, ytDlp };
}
