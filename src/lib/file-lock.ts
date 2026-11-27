import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Zámky mezi procesy nad sdílenou knihovnou (dva broadcastery + web čtou a píšou stejné `downloads/`).
 *
 *  - `withFileLock(file, fn)` — výlučný zámek souborem vytvořeným přes O_EXCL (`wx`). Držitel ho
 *    obnovuje (mtime), zámek starší než `staleMs` je opuštěný (pád procesu) a smí se převzít.
 *  - `tryLease(file, ttlMs)` — „kdo dělá společnou práci“ (sken tempa, AI žánry): drží ji jeden proces,
 *    ostatní ji přeskočí; když držitel zmizí, po `ttlMs` ji převezme jiný.
 */

const OWNER = `${process.pid}:${randomUUID().slice(0, 8)}`;

export type LockOptions = {
  /** Zámek bez obnovení déle než tohle = opuštěný. */
  staleMs?: number;
  /** Jak dlouho čekat na cizí zámek. */
  waitMs?: number;
  /** Po vypršení čekání: „run“ = provést i bez zámku (lepší než nic), „skip“ = vrátit undefined. */
  onTimeout?: "run" | "skip";
};

async function tryCreate(file: string, token: string): Promise<boolean> {
  try {
    const fh = await open(file, "wx");
    await fh.writeFile(JSON.stringify({ owner: OWNER, token, at: Date.now() }));
    await fh.close();
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      await mkdir(path.dirname(file), { recursive: true });
      return tryCreate(file, token);
    }
    return false;
  }
}

async function isStale(file: string, staleMs: number): Promise<boolean> {
  const st = await stat(file).catch(() => null);
  if (!st) return true;
  return Date.now() - st.mtimeMs > staleMs;
}

async function holdsLock(file: string, token: string): Promise<boolean> {
  try {
    return (JSON.parse(await readFile(file, "utf8")) as { token?: string }).token === token;
  } catch {
    return false;
  }
}

/**
 * Atomické převzetí opuštěného zámku: zámek se přejmenuje na unikátní `.stale.<id>` (rename uspěje jen
 * jednomu z čekajících). Kdyby mezitím opuštěný zámek někdo obnovil a my bychom ukradli čerstvý, vrátíme
 * ho zpět přes `link` (nepřepíše existující soubor).
 */
async function takeOverStale(file: string, staleMs: number): Promise<void> {
  const moved = `${file}.stale.${randomUUID().slice(0, 8)}`;
  try {
    await rename(file, moved);
  } catch {
    return; // už ho smazal / převzal někdo jiný
  }
  try {
    if (!(await isStale(moved, staleMs))) {
      // Ukradli jsme čerstvý zámek (jiný proces ho mezitím převzal) → vrátit, pokud je místo volné.
      await link(moved, file).catch(() => {});
    }
  } finally {
    await rm(moved, { force: true }).catch(() => {});
  }
}

export async function withFileLock<T>(
  file: string,
  fn: () => Promise<T>,
  options: LockOptions = {},
): Promise<T | undefined> {
  const staleMs = options.staleMs ?? 30_000;
  const waitMs = options.waitMs ?? 10_000;
  const deadline = Date.now() + waitMs;
  const token = randomUUID();
  let delay = 25;
  let locked = false;
  for (;;) {
    if (await tryCreate(file, token)) {
      locked = true;
      break;
    }
    if (await isStale(file, staleMs)) {
      await takeOverStale(file, staleMs);
      continue;
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 500);
  }
  if (!locked && options.onTimeout === "skip") return undefined;
  if (!locked) {
    console.warn(`[file-lock] ${path.basename(file)}: zámek se do ${waitMs} ms nepodařilo získat — běžím bez něj (možný lost update).`);
  }
  const beat = locked
    ? setInterval(() => {
        void holdsLock(file, token).then((mine) => {
          if (!mine) return;
          const now = new Date();
          return utimes(file, now, now).catch(() => {});
        });
      }, Math.max(1000, Math.floor(staleMs / 3)))
    : null;
  beat?.unref?.();
  try {
    return await fn();
  } finally {
    if (beat) clearInterval(beat);
    // Smazat jen vlastní zámek (po převzetí jako opuštěného už patří jinému).
    if (locked && (await holdsLock(file, token))) await rm(file, { force: true }).catch(() => {});
  }
}

type Lease = { owner: string; label?: string; until: number };

/**
 * Pronájem společné práce na `ttlMs`. true = tenhle proces ji teď dělá (a pronájem si prodloužil).
 * Volat před každým kolem práce; když držitel přestane volat (pád, vypnutí), po ttl ji převezme jiný.
 */
export async function tryLease(file: string, ttlMs: number, label?: string): Promise<boolean> {
  const now = Date.now();
  const read = async (): Promise<Lease | null> => {
    try {
      return JSON.parse(await readFile(file, "utf8")) as Lease;
    } catch {
      return null;
    }
  };
  const cur = await read();
  if (cur && cur.owner !== OWNER && typeof cur.until === "number" && cur.until > now) return false;
  const res = await withFileLock<boolean>(
    `${file}.lock`,
    async () => {
      const again = await read();
      if (again && again.owner !== OWNER && typeof again.until === "number" && again.until > Date.now()) return false;
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${OWNER.replace(/:/g, "-")}.tmp`;
      await writeFile(tmp, JSON.stringify({ owner: OWNER, label, until: Date.now() + ttlMs } satisfies Lease), "utf8");
      await rename(tmp, file);
      return true;
    },
    { staleMs: 10_000, waitMs: 2_000, onTimeout: "skip" },
  ).catch(() => false);
  return res === true;
}

/** Jen pro testy: identita tohoto procesu v zámcích. */
export function lockOwnerId(): string {
  return OWNER;
}
