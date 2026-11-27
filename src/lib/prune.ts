/**
 * Úklid, který jinak nikdo nedělá: staré náhledy přechodů (_preview/) a zapomenuté
 * skladby ve stavu "failed". Rozhodovací logika jsou čisté funkce (testuje je
 * scripts/test-cleanup-wave-f.ts), I/O je tenká vrstva kolem nich.
 */
import type { Dirent } from "node:fs";
import { readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { UUID_RE } from "./ids";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// ── _preview ────────────────────────────────────────────────────────────────

export const PREVIEW_MAX_AGE_MS = DAY_MS;
/** Mladší soubor se nikdy nemaže — může se právě číst / přehrávat ve studiu. */
export const PREVIEW_MIN_AGE_MS = 10 * 60_000;
export const PREVIEW_MAX_FILES = 40;
export const PREVIEW_MAX_BYTES = 300 * 1024 * 1024;
const PREVIEW_INTERVAL_MS = HOUR_MS;
const PREVIEW_NAME_RE = /^[0-9a-f-]{36}\.mp3$/i;

export type PreviewFile = { name: string; mtimeMs: number; size: number };

/**
 * Které soubory z _preview/ smazat: starší než maxAge, a dál nejstarší, dokud počet / velikost
 * přesahují limit. Nikdy ne soubor mladší než minAge a nikdy ne soubor, který není náš náhled.
 */
export function selectPreviewsToDelete(
  files: PreviewFile[],
  now: number,
  opts: { maxAgeMs?: number; minAgeMs?: number; maxFiles?: number; maxBytes?: number } = {},
): string[] {
  const maxAge = opts.maxAgeMs ?? PREVIEW_MAX_AGE_MS;
  const minAge = opts.minAgeMs ?? PREVIEW_MIN_AGE_MS;
  const maxFiles = opts.maxFiles ?? PREVIEW_MAX_FILES;
  const maxBytes = opts.maxBytes ?? PREVIEW_MAX_BYTES;
  const mine = files.filter((f) => PREVIEW_NAME_RE.test(f.name)).sort((a, b) => a.mtimeMs - b.mtimeMs);
  const del = new Set<string>();
  for (const f of mine) {
    if (now - f.mtimeMs > maxAge && now - f.mtimeMs >= minAge) del.add(f.name);
  }
  let count = mine.length - del.size;
  let bytes = mine.reduce((s, f) => s + (del.has(f.name) ? 0 : f.size), 0);
  for (const f of mine) {
    if (count <= maxFiles && bytes <= maxBytes) break;
    if (del.has(f.name) || now - f.mtimeMs < minAge) continue;
    del.add(f.name);
    count -= 1;
    bytes -= f.size;
  }
  return [...del];
}

const lastPreviewPrune = new Map<string, number>();

/** Lazy úklid _preview/ (volá se před zápisem nového náhledu), nejvýš 1× za hodinu na složku. Nikdy nehází. */
export async function prunePreviewDir(dir: string, now: number = Date.now()): Promise<number> {
  const last = lastPreviewPrune.get(dir);
  if (last !== undefined && now - last < PREVIEW_INTERVAL_MS) return 0;
  lastPreviewPrune.set(dir, now);
  try {
    const names = await readdir(dir);
    const files: PreviewFile[] = [];
    for (const name of names) {
      if (!PREVIEW_NAME_RE.test(name)) continue;
      try {
        const st = await stat(path.join(dir, name));
        if (st.isFile()) files.push({ name, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        /* zmizel */
      }
    }
    let removed = 0;
    for (const name of selectPreviewsToDelete(files, now)) {
      try {
        await unlink(path.join(dir, name));
        removed += 1;
      } catch {
        /* otevřený / už pryč — zkusí se příště */
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

// ── failed skladby ──────────────────────────────────────────────────────────

export const FAILED_MAX_AGE_MS = 7 * DAY_MS;
export const FAILED_PRUNE_INTERVAL_MS = DAY_MS;

export function isPruneFailedEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.RADIO_PRUNE_FAILED?.trim() !== "0";
}

export type FailedCandidate = {
  status: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  /** Velikosti souborů track.* ve složce skladby (jakékoli audio s velikostí > 0 skladbu zachrání). */
  audioSizes: number[];
};

/** Smí se složka skladby smazat? Jen explicitně failed, dost stará, bez použitelného audia. */
export function shouldPruneFailedTrack(c: FailedCandidate, now: number, maxAgeMs: number = FAILED_MAX_AGE_MS): boolean {
  if (c.status !== "failed") return false;
  if (c.audioSizes.some((n) => n > 0)) return false;
  const stamps = [c.updatedAt, c.createdAt]
    .map((v) => (typeof v === "string" ? Date.parse(v) : NaN))
    .filter((n) => Number.isFinite(n));
  if (!stamps.length) return false;
  return now - Math.max(...stamps) > maxAgeMs;
}

/** Je čas na další běh (max 1× za interval)? */
export function isPruneDue(lastRunAt: number | null, now: number, intervalMs: number = FAILED_PRUNE_INTERVAL_MS): boolean {
  return lastRunAt === null || !Number.isFinite(lastRunAt) || now - lastRunAt >= intervalMs || lastRunAt > now;
}

/**
 * Smaže staré failed složky v libraryDir. Značka posledního běhu v markerFile.
 * readInfo / remove se dodávají zvenku (library.ts), ať modul nemá závislost na stanicích.
 * Vrací počet smazaných, nebo null pokud je vypnuto / ještě není čas.
 */
export async function pruneFailedTracks(o: {
  libraryDir: string;
  markerFile: string;
  readInfo: (uuid: string) => Promise<{ status: unknown; createdAt?: unknown; updatedAt?: unknown } | null>;
  remove: (uuid: string) => Promise<void>;
  now?: number;
  env?: Record<string, string | undefined>;
  log?: (msg: string) => void;
}): Promise<number | null> {
  const now = o.now ?? Date.now();
  if (!isPruneFailedEnabled(o.env)) return null;
  let last: number | null = null;
  try {
    const m = JSON.parse(await readFile(o.markerFile, "utf8")) as { at?: unknown };
    if (typeof m.at === "number") last = m.at;
  } catch {
    /* bez značky = ještě neběželo */
  }
  if (!isPruneDue(last, now)) return null;
  try {
    const tmp = `${o.markerFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ at: now }), "utf8");
    await rename(tmp, o.markerFile);
  } catch {
    /* značka je jen optimalizace */
  }
  let removed = 0;
  let entries: Dirent[] = [];
  try {
    entries = await readdir(o.libraryDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !UUID_RE.test(e.name)) continue;
    try {
      const info = await o.readInfo(e.name);
      if (!info || info.status !== "failed") continue;
      const dir = path.join(o.libraryDir, e.name);
      const audioSizes: number[] = [];
      for (const f of await readdir(dir)) {
        if (!/^track\./i.test(f)) continue;
        try {
          audioSizes.push((await stat(path.join(dir, f))).size);
        } catch {
          /* ignore */
        }
      }
      if (!shouldPruneFailedTrack({ ...info, audioSizes }, now)) continue;
      await o.remove(e.name);
      removed += 1;
    } catch {
      /* jedna vadná složka nesmí zastavit úklid */
    }
  }
  o.log?.(`úklid failed skladeb: smazáno ${removed}`);
  return removed;
}
