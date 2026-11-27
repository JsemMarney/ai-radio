import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { getDataDir, findDuplicateTrack } from "@/lib/library";
import { invalidateTrackCache } from "@/lib/radio-playlist";
import { importSpotifyTrack } from "@/lib/ytdlp";
import type { SpotifyTrackMeta } from "@/lib/spotify";
import { currentStationId, runWithStation } from "@/lib/stations";
import { UUID_RE } from "./ids";

export type ImportJobStatus = "queued" | "running" | "done" | "failed";

export type ImportJobItem = {
  spotifyId: string;
  title: string;
  artist: string;
  status: "pending" | "downloading" | "ready" | "failed" | "skipped";
  /** Aktuální krok — hledání, stahování, zpracování… */
  detail: string | null;
  uuid: string | null;
  error: string | null;
};

export type ImportJob = {
  id: string;
  type: "playlist" | "album" | "track";
  title: string;
  status: ImportJobStatus;
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  current: string | null;
  /** Lidsky čitelný popis kroku (např. „Hledám na YouTube…“). */
  currentDetail: string | null;
  items: ImportJobItem[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

const memory = new Map<string, ImportJob>();
const running = new Set<string>();
/** Složka jobů, do které job patří (stanice) — paměť je společná pro všechny stanice. */
const memoryDir = new Map<string, string>();

function jobsDir(): string {
  return path.join(getDataDir(), "jobs");
}

function jobPath(id: string): string {
  return path.join(jobsDir(), `${id}.json`);
}

/** Zápis přes unikátní tmp + rename — polling nikdy nenačte rozepsaný / prázdný JSON. */
async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, data, "utf8");
    // Windows: rename přes právě čtený soubor může krátce selhat (EPERM/EBUSY) → pár pokusů.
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

export async function saveJob(job: ImportJob): Promise<void> {
  job.updatedAt = new Date().toISOString();
  memory.set(job.id, job);
  memoryDir.set(job.id, jobsDir());
  // Zápis jobu → výpis z disku se příště načte znovu (paměť má přednost, ale ať nezůstane stará kopie).
  listCache = null;
  await mkdir(jobsDir(), { recursive: true });
  await writeFileAtomic(jobPath(job.id), JSON.stringify(job, null, 2));
}

/** Importy, které běžely před startem serveru, už nikdo nedokončí. */
const PROCESS_STARTED_AT = Date.now();

const DAY_MS = 24 * 3600 * 1000;
/** Soubory jobů starší než tohle se při výpisu uklidí. */
const CLEANUP_MS = 48 * 3600 * 1000;
/** Krátká cache výpisu z disku (studio polluje často) — čerstvé joby se přidají z paměti. */
const LIST_CACHE_MS = 1500;
let listCache: { dir: string; at: number; jobs: ImportJob[] } | null = null;

async function readJobsFromDisk(): Promise<ImportJob[]> {
  const dir = jobsDir();
  let names: string[] = [];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json") && !n.startsWith("remaster-"));
  } catch {
    return [];
  }
  const now = Date.now();
  const jobs = await Promise.all(
    names.map(async (n) => {
      const file = path.join(dir, n);
      try {
        const mtime = (await stat(file)).mtimeMs;
        if (now - mtime > CLEANUP_MS) {
          await unlink(file).catch(() => {});
          return null;
        }
        // Starší než den (podle mtime) už se nezobrazí — nečíst.
        if (now - mtime > DAY_MS) return null;
        return JSON.parse(await readFile(file, "utf8")) as ImportJob;
      } catch {
        return null;
      }
    }),
  );
  return jobs.filter((j): j is ImportJob => Boolean(j));
}

/** Importy za posledních 24 h (nejnovější první) — studio je ukáže i po přepnutí záložky. */
export async function listRecentJobs(): Promise<ImportJob[]> {
  const dayAgo = Date.now() - DAY_MS;
  const dir = jobsDir();
  if (!listCache || listCache.dir !== dir || Date.now() - listCache.at > LIST_CACHE_MS) {
    listCache = { dir, at: Date.now(), jobs: await readJobsFromDisk() };
  }
  // Paměť má přednost (je čerstvější než disk i než cache).
  const byId = new Map<string, ImportJob>();
  for (const j of listCache.jobs) byId.set(j.id, j);
  for (const [id, j] of memory) if (memoryDir.get(id) === dir && j.createdAt) byId.set(id, j);

  const out: ImportJob[] = [];
  for (const orig of byId.values()) {
    if (!(Date.parse(orig.createdAt) > dayAgo)) continue;
    let j = orig;
    if (
      (j.status === "queued" || j.status === "running") &&
      !running.has(j.id) &&
      Date.parse(j.updatedAt) < PROCESS_STARTED_AT
    ) {
      j = { ...j, status: "failed", error: "Přerušeno restartem — vlož odkaz znovu (hotové skladby se přeskočí)." };
    }
    out.push(j);
  }
  return out.sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt)).slice(0, 30);
}

/** Id jobu je vždy UUID — cokoli jiného (`../x`, `a/b`) by šlo použít k čtení libovolného JSON souboru. */

export async function getJob(id: string): Promise<ImportJob | null> {
  if (!UUID_RE.test(id)) return null;
  const cached = memory.get(id);
  if (cached) return cached;
  try {
    const raw = await readFile(jobPath(id), "utf8");
    const job = JSON.parse(raw) as ImportJob;
    memory.set(id, job);
    memoryDir.set(id, jobsDir());
    return job;
  } catch {
    return null;
  }
}

/** Hotové importy starší než den z paměti pryč (na disku zůstávají, getJob je načte znovu). */
function pruneMemory(): void {
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  for (const [id, job] of memory) {
    if (!running.has(id) && Date.parse(job.updatedAt) < dayAgo) {
      memory.delete(id);
      memoryDir.delete(id);
    }
  }
}

export async function createPlaylistJob(input: {
  title: string;
  tracks: SpotifyTrackMeta[];
  source?: "playlist" | "album" | "track";
}): Promise<ImportJob> {
  pruneMemory();
  const now = new Date().toISOString();
  const job: ImportJob = {
    id: randomUUID(),
    type: input.source ?? "playlist",
    title: input.title,
    status: "queued",
    total: input.tracks.length,
    completed: 0,
    failed: 0,
    skipped: 0,
    current: null,
    currentDetail: null,
    items: input.tracks.map((t) => ({
      spotifyId: t.id,
      title: t.title,
      artist: t.artist,
      status: "pending",
      detail: null,
      uuid: null,
      error: null,
    })),
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  await saveJob(job);
  return job;
}

async function runPlaylistJob(
  jobId: string,
  tracks: SpotifyTrackMeta[],
): Promise<void> {
  if (running.has(jobId)) return;
  running.add(jobId);

  try {
    const job = await getJob(jobId);
    if (!job) return;

    job.status = "running";
    await saveJob(job);

    for (let i = 0; i < tracks.length; i++) {
      const meta = tracks[i];
      const current = await getJob(jobId);
      if (!current) return;

      current.current = `${meta.artist} — ${meta.title}`;
      current.currentDetail = "Kontroluji knihovnu…";
      current.items[i].status = "downloading";
      current.items[i].detail = "Kontroluji knihovnu…";
      await saveJob(current);

      try {
        const duplicate = await findDuplicateTrack(meta);
        if (duplicate) {
          const existing = duplicate.track;
          const latest = await getJob(jobId);
          if (!latest) return;
          latest.items[i].uuid = existing.uuid;
          latest.items[i].status = "skipped";
          latest.items[i].detail = duplicate.sameVersion
            ? "Už v knihovně"
            : `Už v knihovně jako „${existing.title}“`;
          latest.items[i].error = null;
          latest.skipped += 1;
          latest.completed += 1;
          latest.currentDetail = "Přeskočeno — už staženo";
          await saveJob(latest);
          continue;
        }

        const track = await importSpotifyTrack(meta, async (progress) => {
          const latest = await getJob(jobId);
          if (!latest) return;
          latest.currentDetail = progress.detail ?? null;
          if (latest.items[i]) {
            latest.items[i].detail = progress.detail ?? null;
          }
          await saveJob(latest);
        });
        const latest = await getJob(jobId);
        if (!latest) return;

        latest.items[i].uuid = track.uuid;
        latest.items[i].status = "ready";
        latest.items[i].detail = "Hotovo";
        latest.items[i].error = null;
        latest.completed += 1;
        latest.currentDetail = "Hotovo";
        await saveJob(latest);
        invalidateTrackCache();
      } catch (error) {
        const latest = await getJob(jobId);
        if (!latest) return;
        const message =
          error instanceof Error ? error.message : "Stažení selhalo.";
        latest.items[i].status = "failed";
        latest.items[i].detail = "Selhalo";
        latest.items[i].error = message;
        latest.failed += 1;
        latest.currentDetail = message;
        await saveJob(latest);
      }
    }

    const finalJob = await getJob(jobId);
    if (!finalJob) return;
    finalJob.current = null;
    finalJob.currentDetail = null;
    finalJob.status = finalJob.failed === finalJob.total ? "failed" : "done";
    if (finalJob.status === "failed") {
      finalJob.error = "Všechny skladby selhaly.";
    }
    await saveJob(finalJob);
  } finally {
    running.delete(jobId);
  }
}

// Importy běží jeden po druhém — víc yt-dlp najednou jen zahltí síť a zdroje zablokují IP.
let importChain: Promise<void> = Promise.resolve();

export function startPlaylistJob(
  jobId: string,
  tracks: SpotifyTrackMeta[],
): void {
  // Stanice se zachytí hned (import ukládá do knihovny té stanice, ze které přišel požadavek).
  const station = currentStationId();
  importChain = importChain
    .then(() => runWithStation(station, () => runPlaylistJob(jobId, tracks)))
    .catch((err: unknown) => console.error("[import]", err));
}
