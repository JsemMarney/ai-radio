import { open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { ensureDownloadsDir, getDataDir } from "@/lib/library";
import type { ListenerRequest, RadioNowPlaying } from "@/lib/types";
import { stationStreamPort } from "@/lib/stations";
import { isForeignLockValid } from "@/lib/resilience";

export type { RadioNowPlaying };

export type PersistedRadioState = {
  nowPlaying: RadioNowPlaying | null;
  trackStartedAt: string | null;
  recentlyPlayed: RadioNowPlaying[];
  listenerCount: number;
  broadcasting: boolean;
  broadcasterPid: number | null;
  sessionId: string | null;
  playlistBag: string[];
  lastPlayedUuid: string | null;
  listenerRequests?: string[];
  /** Historie pro rotaci (uuid, nejnovější první) — delší než recentlyPlayed. */
  rotationHistory?: string[];
  /** Kolikrát a kdy naposledy skladba hrála. */
  playStats?: Record<string, TrackPlayStats>;
  /** Skladby, které engine nedokázal přehrát (a proč). */
  brokenTracks?: Record<string, BrokenTrackInfo>;
  /** Přání posluchačů (nejnovější první) — i neschválená. */
  requestLog?: ListenerRequest[];
  /** Jméno moderátora zobrazované posluchačům. */
  moderator?: string | null;
  /** Vlastní texty do běžícího pruhu (ze studia). */
  tickerMessages?: string[];
  updatedAt: string;
};

export type TrackPlayStats = {
  plays: number;
  lastPlayedAt: string;
  /** Kolikrát ji moderátor přeskočil v první polovině — AutoDJ ji pak dává méně. */
  skips?: number;
  /** Kolikrát si ji posluchači přáli (schválená přání) — AutoDJ ji dává víc. */
  requests?: number;
};
export type BrokenTrackInfo = { reason: string; at: string };

export function getMaxRecentTracks(): number {
  const raw = Number(process.env.RADIO_HISTORY_SIZE ?? 15);
  if (!Number.isFinite(raw) || raw < 1) return 15;
  return Math.min(Math.floor(raw), 50);
}

function lockPath(): string {
  return path.join(getDataDir(), ".radio-broadcast.lock");
}

function statePath(): string {
  return path.join(getDataDir(), "radio-state.json");
}

function lockStaleMs(): number {
  const raw = process.env.RADIO_LOCK_STALE_MS;
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return process.env.NODE_ENV === "development" ? 12_000 : 45_000;
}

type LockInfo = { pid: number; bootAt: number; at: number };

/** Port broadcasteru této stanice (výchozí stanice: RADIO_STREAM_PORT jako dřív). */
function getStreamPortFromEnv(): number {
  return stationStreamPort();
}

async function isBrokerResponsive(): Promise<boolean> {
  const port = getStreamPortFromEnv();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2_000),
      cache: "no-store",
    });
    return res.ok;
  } catch {
    return false;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readLockInfo(): Promise<LockInfo | null> {
  try {
    const raw = await readFile(lockPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<LockInfo>;
    if (typeof parsed.pid !== "number") return null;
    const bootAt = typeof parsed.bootAt === "number" ? parsed.bootAt : 0;
    const at = typeof parsed.at === "number" ? parsed.at : null;
    if (at == null) return null;
    return { pid: parsed.pid, bootAt, at };
  } catch {
    return null;
  }
}

async function isLockStale(): Promise<boolean> {
  if (!existsSync(lockPath())) return true;

  const info = await readLockInfo();
  const fileStat = await stat(lockPath()).catch(() => null);
  const now = Date.now();

  if (info && !isPidAlive(info.pid)) return true;
  if (info && now - info.at > lockStaleMs()) return true;
  if (info && isPidAlive(info.pid)) {
    const bootTime =
      info.bootAt > 0
        ? info.bootAt
        : fileStat?.birthtimeMs ?? fileStat?.mtimeMs ?? now;
    const bootAge = now - bootTime;
    if (bootAge > 8_000 && !(await isBrokerResponsive())) return true;
  }
  if (fileStat && now - fileStat.mtimeMs > lockStaleMs()) return true;

  return false;
}

export async function cleanupStaleBroadcastLock(): Promise<boolean> {
  if (!existsSync(lockPath())) return false;
  if (!(await isLockStale())) return false;
  await unlink(lockPath()).catch(() => {});
  return true;
}

let stateWriteChain: Promise<void> = Promise.resolve();

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await ensureDownloadsDir();
  const payload = JSON.stringify(data, null, 2);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await writeFile(tmp, payload, "utf8");
      try {
        await rename(tmp, filePath);
      } catch {
        await unlink(filePath).catch(() => {});
        await rename(tmp, filePath);
      }
      return;
    } catch (err) {
      await unlink(tmp).catch(() => {});
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
}

/**
 * Čtení + úprava + zápis v jednom kroku fronty. Dřív se četlo mimo frontu, takže dvě souběžné
 * úpravy (např. persistRotation a updateNowPlaying) četly stejný starý stav a druhá zápisem
 * vrátila změny té první (nowPlaying / fronta zpátky na staré hodnoty).
 */
function mutateState<T>(
  fn: (existing: PersistedRadioState) => { state: PersistedRadioState; result: T },
): Promise<T> {
  const job = stateWriteChain.then(async () => {
    const { state, result } = fn(await readRadioState());
    state.updatedAt = new Date().toISOString();
    await atomicWriteJson(statePath(), state);
    return result;
  });
  stateWriteChain = job.then(
    () => {},
    () => {},
  );
  return job;
}

/** Úprava stavu bez návratové hodnoty (patch se přidá k aktuálnímu stavu z disku). */
function patchState(patch: (existing: PersistedRadioState) => Partial<PersistedRadioState>): Promise<void> {
  return mutateState((existing) => ({ state: { ...existing, ...patch(existing) }, result: undefined }));
}

const DEFAULT_STATE = (): PersistedRadioState => ({
  nowPlaying: null,
  trackStartedAt: null,
  recentlyPlayed: [],
  listenerCount: 0,
  broadcasting: false,
  broadcasterPid: null,
  sessionId: null,
  playlistBag: [],
  lastPlayedUuid: null,
  listenerRequests: [],
  rotationHistory: [],
  playStats: {},
  brokenTracks: {},
  updatedAt: new Date().toISOString(),
});

export async function readRadioState(): Promise<PersistedRadioState> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = await readFile(statePath(), "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedRadioState>;
      return {
        ...DEFAULT_STATE(),
        ...parsed,
        recentlyPlayed: parsed.recentlyPlayed ?? [],
        listenerCount: parsed.listenerCount ?? 0,
        broadcasting: parsed.broadcasting ?? false,
        broadcasterPid: parsed.broadcasterPid ?? null,
        sessionId: parsed.sessionId ?? null,
        playlistBag: parsed.playlistBag ?? [],
        lastPlayedUuid: parsed.lastPlayedUuid ?? null,
        listenerRequests: parsed.listenerRequests ?? [],
        rotationHistory: parsed.rotationHistory ?? [],
        playStats: parsed.playStats ?? {},
        brokenTracks: parsed.brokenTracks ?? {},
      };
    } catch {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 25));
    }
  }
  return DEFAULT_STATE();
}

export async function tryAcquireBroadcastLock(): Promise<boolean> {
  await ensureDownloadsDir();
  await cleanupStaleBroadcastLock();

  const p = lockPath();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fh = await open(p, "wx");
      const stamp = Date.now();
      await fh.writeFile(
        JSON.stringify({ pid: process.pid, bootAt: stamp, at: stamp }),
        "utf8",
      );
      await fh.close();
      return true;
    } catch {
      if (await isLockStale()) {
        await unlink(p).catch(() => {});
        continue;
      }
      const info = await readLockInfo();
      if (info?.pid === process.pid) return true;
      return false;
    }
  }
  return false;
}

/** Kolikrát po sobě refresh viděl platný cizí lock (jedno zahlédnutí = možná jen přechodný souběh). */
let foreignLockStrikes = 0;

/**
 * Obnoví lock vysílání (volá se každých 15 s).
 * - "ok": zapsáno (atomicky tmp+rename; zmizelý soubor se vytvoří znovu),
 * - "foreign-suspect": lock drží jiný živý proces — tentokrát nepřepisujeme, ověří se příště,
 * - "foreign": cizí platný lock i při druhém pokusu → volající se má ukončit (dvě vysílání naráz).
 * Mrtvý / starý cizí zápis (proces lock převzal a hned spadl) se přepíše — vysíláme dál my.
 */
export async function refreshBroadcastLock(): Promise<"ok" | "foreign-suspect" | "foreign"> {
  let info = await readLockInfo();
  if (!info && existsSync(lockPath())) {
    // Prázdný / rozepsaný soubor (jiný proces ho právě vytváří přes open "wx") — chvíli počkat.
    await new Promise((r) => setTimeout(r, 250));
    info = await readLockInfo();
  }
  const stamp = Date.now();
  if (info && isForeignLockValid(info, process.pid, stamp, lockStaleMs(), isPidAlive(info.pid))) {
    foreignLockStrikes += 1;
    return foreignLockStrikes >= 2 ? "foreign" : "foreign-suspect";
  }
  foreignLockStrikes = 0;
  const bootAt = info?.pid === process.pid ? info.bootAt : stamp;
  await atomicWriteJson(lockPath(), { pid: process.pid, bootAt, at: stamp });
  return "ok";
}

export async function releaseBroadcastLock(): Promise<void> {
  const info = await readLockInfo();
  if (info?.pid === process.pid) {
    await unlink(lockPath()).catch(() => {});
  }
}

export async function setBroadcasting(active: boolean): Promise<PersistedRadioState> {
  return mutateState((existing) => {
    const sessionId = active ? crypto.randomUUID() : existing.sessionId;
    const state: PersistedRadioState = {
      ...existing,
      broadcasting: active,
      broadcasterPid: active ? process.pid : null,
      sessionId,
    };
    return { state, result: state };
  });
}

export async function adjustListenerCount(delta: number): Promise<number> {
  return mutateState((existing) => {
    const listenerCount = Math.max(0, (existing.listenerCount ?? 0) + delta);
    return { state: { ...existing, listenerCount }, result: listenerCount };
  });
}

export async function writePlaylistState(
  playlistBag: string[],
  lastPlayedUuid: string | null,
): Promise<void> {
  await patchState(() => ({ playlistBag, lastPlayedUuid }));
}

/** Uloží frontu, requesty a historii rotace jedním zápisem. */
export async function writeRotationState(patch: {
  playlistBag?: string[];
  listenerRequests?: string[];
  rotationHistory?: string[];
  lastPlayedUuid?: string | null;
  playStats?: Record<string, TrackPlayStats>;
  brokenTracks?: Record<string, BrokenTrackInfo>;
  requestLog?: ListenerRequest[];
  moderator?: string | null;
  tickerMessages?: string[];
}): Promise<void> {
  await patchState(() => patch);
}

export async function writeListenerRequestQueue(uuids: string[]): Promise<void> {
  await patchState(() => ({ listenerRequests: uuids }));
}

export async function writeRadioState(
  nowPlaying: RadioNowPlaying | null,
  trackStartedAt?: string | null,
  atCrossfade = false,
): Promise<void> {
  await patchState((existing) => {
    let startedAt: string | null;
    if (!nowPlaying) {
      startedAt = null;
    } else if (atCrossfade) {
      startedAt = new Date().toISOString();
    } else if (trackStartedAt !== undefined) {
      startedAt = trackStartedAt;
    } else if (
      existing.nowPlaying?.uuid === nowPlaying.uuid &&
      existing.trackStartedAt
    ) {
      startedAt = existing.trackStartedAt;
    } else {
      startedAt = new Date().toISOString();
    }
    return { nowPlaying, trackStartedAt: startedAt };
  });
}

/** Atomically update nowPlaying + optionally append to recently played. */
export async function updateNowPlaying(
  nowPlaying: RadioNowPlaying | null,
  options?: {
    atCrossfade?: boolean;
    addPreviousToRecent?: RadioNowPlaying;
    /** Nový začátek skladby — při startu přehrávání, ne při metadata refreshi. */
    restartTrackClock?: boolean;
    /** Explicitní čas startu (např. při navázání uprostřed skladby). */
    trackStartedAt?: string;
  },
): Promise<PersistedRadioState> {
  return mutateState((existing) => {
    let trackStartedAt: string | null;
    if (!nowPlaying) {
      trackStartedAt = null;
    } else if (options?.trackStartedAt) {
      trackStartedAt = options.trackStartedAt;
    } else if (options?.atCrossfade || options?.restartTrackClock) {
      trackStartedAt = new Date().toISOString();
    } else if (
      existing.nowPlaying?.uuid === nowPlaying.uuid &&
      existing.trackStartedAt
    ) {
      trackStartedAt = existing.trackStartedAt;
    } else {
      trackStartedAt = new Date().toISOString();
    }

    let recentlyPlayed = existing.recentlyPlayed ?? [];
    const prev = options?.addPreviousToRecent;
    if (prev && prev.uuid !== nowPlaying?.uuid) {
      const alreadyFirst = recentlyPlayed[0]?.uuid === prev.uuid;
      if (!alreadyFirst) {
        recentlyPlayed = [
          prev,
          ...recentlyPlayed.filter((t) => t.uuid !== prev.uuid),
        ].slice(0, getMaxRecentTracks());
      }
    }

    const state: PersistedRadioState = {
      ...existing,
      nowPlaying,
      trackStartedAt,
      recentlyPlayed,
    };
    // mutateState nastaví updatedAt přímo na `state` — vrácený objekt je tentýž.
    return { state, result: state };
  });
}

export async function pushRecentlyPlayed(track: RadioNowPlaying): Promise<void> {
  await patchState((existing) => {
    const recent = existing.recentlyPlayed.filter((t) => t.uuid !== track.uuid);
    recent.unshift(track);
    return { recentlyPlayed: recent.slice(0, getMaxRecentTracks()) };
  });
}
