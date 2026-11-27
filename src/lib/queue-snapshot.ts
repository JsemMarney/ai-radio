import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BROADCAST_FILENAME, ensureDownloadsDir, findAudioInDir, getDataDir, getTrackDir, isTrackId } from "@/lib/library";
import type { CatalogEntry } from "@/lib/radio-playlist";
import { radioLog } from "@/lib/radio-log";

/**
 * Záchranná fronta na disku (downloads/radio-queue-snapshot.json).
 *
 * radio-state.json drží jen uuid (fronta, přání, historie) — bez katalogu se z nich nic
 * nepřehraje. Snapshot k nim přidává poslední známý katalog (názvy, interpreti, energie,
 * tempo…), takže když se knihovna nenačte (listTracks vyhodí / vrátí prázdno), rotace jede
 * dál podle posledního pořadí ze skladeb, jejichž soubory na disku pořád jsou. Záložní jingle
 * až když nejde nic. Zapisuje engine po změně fronty / startu skladby, nejvýš jednou za 30 s,
 * atomicky (tmp + rename). RADIO_QUEUE_SNAPSHOT=0 vypne zápis i čtení.
 */

export const SNAPSHOT_VERSION = 1;
export const SNAPSHOT_FILENAME = "radio-queue-snapshot.json";
/** Nejkratší rozestup dvou zápisů. */
export const SNAPSHOT_MIN_INTERVAL_MS = 30_000;
/** Kolik historie (uuid) se ukládá — stačí na rozestupy rotace. */
export const SNAPSHOT_HISTORY = 100;

export type QueueSnapshot = {
  v: number;
  savedAt: string;
  nowPlayingUuid: string | null;
  lastPlayedUuid: string | null;
  /** Rotační fronta v pořadí, jak měla hrát. */
  queue: string[];
  /** Schválená přání posluchačů (hrají přednostně). */
  requests: string[];
  /** Co hrálo, nejnovější první. */
  history: string[];
  /** Poslední známý katalog rotace. */
  catalog: CatalogEntry[];
};

export function isSnapshotEnabled(): boolean {
  return process.env.RADIO_QUEUE_SNAPSHOT !== "0";
}

export function snapshotPath(dir = getDataDir()): string {
  return path.join(dir, SNAPSHOT_FILENAME);
}

const ids = (list: unknown, limit = 500): string[] =>
  Array.isArray(list) ? list.filter((id): id is string => isTrackId(id)).slice(0, limit) : [];

export function buildQueueSnapshot(input: {
  nowPlayingUuid: string | null;
  lastPlayedUuid: string | null;
  queue: string[];
  requests: string[];
  history: string[];
  catalog: Iterable<CatalogEntry>;
  now?: Date;
}): QueueSnapshot {
  return {
    v: SNAPSHOT_VERSION,
    savedAt: (input.now ?? new Date()).toISOString(),
    nowPlayingUuid: input.nowPlayingUuid,
    lastPlayedUuid: input.lastPlayedUuid,
    queue: ids(input.queue),
    requests: ids(input.requests),
    history: ids(input.history, SNAPSHOT_HISTORY),
    catalog: [...input.catalog],
  };
}

/** Validace načteného JSON — vadný soubor = null (nikdy nevyhodí). */
export function parseQueueSnapshot(raw: string): QueueSnapshot | null {
  try {
    const p = JSON.parse(raw) as Partial<QueueSnapshot>;
    if (!p || p.v !== SNAPSHOT_VERSION || !Array.isArray(p.catalog)) return null;
    const catalog = p.catalog.filter(
      (e): e is CatalogEntry =>
        Boolean(e) && isTrackId((e as CatalogEntry).uuid) && typeof (e as CatalogEntry).title === "string" &&
        typeof (e as CatalogEntry).artist === "string",
    );
    return {
      v: SNAPSHOT_VERSION,
      savedAt: typeof p.savedAt === "string" ? p.savedAt : new Date(0).toISOString(),
      nowPlayingUuid: isTrackId(p.nowPlayingUuid) ? p.nowPlayingUuid : null,
      lastPlayedUuid: isTrackId(p.lastPlayedUuid) ? p.lastPlayedUuid : null,
      queue: ids(p.queue),
      requests: ids(p.requests),
      history: ids(p.history, SNAPSHOT_HISTORY),
      catalog: catalog.map((e) => ({
        ...e,
        artistKey: e.artistKey || e.uuid,
        albumKey: e.albumKey ?? "",
        lufs: e.lufs ?? null,
        bpm: e.bpm ?? null,
        bpmConf: e.bpmConf ?? 0,
        key: e.key ?? null,
        energy: e.energy ?? null,
      })),
    };
  } catch {
    return null;
  }
}

/** Atomický zápis: tmp soubor + rename (Windows: při EPERM smazat a znovu). */
export async function writeQueueSnapshot(snap: QueueSnapshot, file = snapshotPath()): Promise<void> {
  if (file === snapshotPath()) await ensureDownloadsDir();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(snap), "utf8");
  try {
    await rename(tmp, file);
  } catch {
    try {
      await unlink(file).catch(() => {});
      await rename(tmp, file);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }
}

export async function readQueueSnapshot(file = snapshotPath()): Promise<QueueSnapshot | null> {
  try {
    return parseQueueSnapshot(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/** Má skladba na disku přehratelný soubor (vysílací nebo původní audio)? */
export async function trackFileExists(uuid: string): Promise<boolean> {
  try {
    const dir = getTrackDir(uuid);
    if (existsSync(path.join(dir, BROADCAST_FILENAME))) return true;
    return Boolean(await findAudioInDir(dir));
  } catch {
    return false;
  }
}

/** Katalog ze snapshotu — jen skladby, jejichž soubory existují. */
export async function snapshotCatalog(
  snap: QueueSnapshot | null,
  exists: (uuid: string) => Promise<boolean> | boolean = trackFileExists,
): Promise<Map<string, CatalogEntry>> {
  const out = new Map<string, CatalogEntry>();
  if (!snap) return out;
  for (const e of snap.catalog) {
    if (out.has(e.uuid)) continue;
    if (await exists(e.uuid)) out.set(e.uuid, e);
  }
  return out;
}

/** Za kolik ms smí jít další zápis (0 = hned). Čistá funkce pro throttling. */
export function snapshotDelay(lastWriteAt: number, now: number, minIntervalMs = SNAPSHOT_MIN_INTERVAL_MS): number {
  if (!lastWriteAt) return 0;
  return Math.max(0, lastWriteAt + minIntervalMs - now);
}

/**
 * Throttlovaný zapisovač: první požadavek zapíše hned, další do 30 s se sloučí do jednoho
 * odloženého zápisu (vždy s nejčerstvějším stavem z `build`).
 */
export class SnapshotWriter {
  private lastWriteAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> | null = null;

  constructor(
    private readonly build: () => Promise<QueueSnapshot | null>,
    private readonly file = snapshotPath(),
    private readonly minIntervalMs = SNAPSHOT_MIN_INTERVAL_MS,
  ) {}

  request(): void {
    if (!isSnapshotEnabled() || this.timer) return;
    const delay = snapshotDelay(this.lastWriteAt, Date.now(), this.minIntervalMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
    this.timer.unref?.();
  }

  /** Zapsat hned (při ukončení procesu). */
  async flush(): Promise<void> {
    if (!isSnapshotEnabled()) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // Smyčka: víc souběžných flush() se po čekání nesmí rozběhnout najednou (každý čeká na ten předchozí).
    while (this.writing) await this.writing.catch(() => {});
    const writing = (async () => {
      const snap = await this.build();
      if (!snap || !snap.catalog.length) return;
      await writeQueueSnapshot(snap, this.file);
      this.lastWriteAt = Date.now();
    })().catch((err: unknown) => {
      radioLog.warn(
        "Záchranná fronta: uložení selhalo",
        `${(err instanceof Error ? err.message : String(err)).slice(0, 140)} · vysílání neovlivněno, zkusím znovu`,
      );
    });
    this.writing = writing;
    await writing;
    // Nenulovat cizí zápis, který mezitím začal.
    if (this.writing === writing) this.writing = null;
  }
}
