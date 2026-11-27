import { getCatalog } from "@/lib/radio-playlist";
import { readRadioState, writeListenerRequestQueue } from "@/lib/radio-state";
import type { RadioNowPlaying } from "@/lib/types";

/** Přání musí schválit moderátor (výchozí). RADIO_REQUESTS_MODERATION=0 = rovnou do fronty. */
export function isRequestModerationEnabled(): boolean {
  return process.env.RADIO_REQUESTS_MODERATION !== "0";
}

/** Přání jsou zapnutá, pokud je RADIO_REQUESTS výslovně nevypne (0 / false / off). */
export function areSongRequestsEnabled(): boolean {
  const flag = process.env.RADIO_REQUESTS?.trim().toLowerCase();
  return !(flag === "0" || flag === "false" || flag === "off");
}

export function getMaxRequestQueue(): number {
  const raw = Number(process.env.RADIO_REQUESTS_MAX ?? 8);
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 20) : 8;
}

export async function getListenerRequestQueue(): Promise<string[]> {
  const state = await readRadioState();
  return state.listenerRequests ?? [];
}

export async function setListenerRequestQueue(uuids: string[]): Promise<void> {
  await writeListenerRequestQueue(uuids);
}

export async function getRequestableTracks(options?: {
  search?: string;
  limit?: number;
  excludeUuids?: string[];
}): Promise<RadioNowPlaying[]> {
  const limit = Math.min(options?.limit ?? 40, 80);
  const q = options?.search?.trim().toLowerCase() ?? "";
  const exclude = new Set(options?.excludeUuids ?? []);

  // Stejný katalog jako rotace — bez duplicitních verzí téže skladby.
  const catalog = await getCatalog();
  const out: RadioNowPlaying[] = [];

  for (const t of catalog.values()) {
    if (exclude.has(t.uuid)) continue;
    const hay = `${t.title} ${t.artist} ${t.album ?? ""}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    out.push({
      uuid: t.uuid,
      title: t.title,
      artist: t.artist,
      album: t.album,
      year: t.year,
      thumbnail: t.thumbnail,
      durationSec: t.durationSec,
    });
    if (out.length >= limit) break;
  }

  return out;
}

export type LibraryTrack = RadioNowPlaying & {
  /** Jde si ji teď přát (nehrála nedávno, není ve frontě). */
  requestable: boolean;
};

/** Předpočítané seřazení podle instance katalogu — volání knihovny nespouští sort pokaždé. */
const sortedLibrary = new WeakMap<object, RadioNowPlaying[]>();

function sortedCatalog(catalog: Awaited<ReturnType<typeof getCatalog>>): RadioNowPlaying[] {
  const hit = sortedLibrary.get(catalog);
  if (hit) return hit;
  const list: RadioNowPlaying[] = [];
  for (const t of catalog.values()) {
    list.push({
      uuid: t.uuid,
      title: t.title,
      artist: t.artist,
      album: t.album,
      year: t.year,
      thumbnail: t.thumbnail,
      durationSec: t.durationSec,
    });
  }
  list.sort(
    (a, b) =>
      a.artist.localeCompare(b.artist, "cs", { sensitivity: "base" }) ||
      a.title.localeCompare(b.title, "cs", { sensitivity: "base" }),
  );
  sortedLibrary.set(catalog, list);
  return list;
}

/**
 * Celá knihovna pro posluchače (bez duplicitních verzí), seřazená podle interpreta.
 * hideYear / hideArtist: skladby, u kterých se rok / interpret nesmí prozradit (kvíz, hraje, další).
 * alwaysRequestable: u těch se neprozradí ani blokace (právě hraje / jde na řadu).
 */
export async function getLibraryList(
  blockedUuids: string[] = [],
  opts: {
    hideYear?: Iterable<string>;
    hideArtist?: Iterable<string>;
    hiddenLabel?: string;
    alwaysRequestable?: Iterable<string>;
  } = {},
): Promise<LibraryTrack[]> {
  const blocked = new Set(blockedUuids);
  const hideYear = new Set(opts.hideYear ?? []);
  const hideArtist = new Set(opts.hideArtist ?? []);
  const always = new Set(opts.alwaysRequestable ?? []);
  return sortedCatalog(await getCatalog()).map((t) => {
    const item: LibraryTrack = {
      ...t,
      requestable: always.has(t.uuid) || !blocked.has(t.uuid),
    };
    if (hideYear.has(t.uuid)) item.year = null;
    if (hideArtist.has(t.uuid)) {
      item.artist = opts.hiddenLabel ?? "????";
      item.thumbnail = null;
      item.album = null;
    }
    return item;
  });
}

export async function validateListenerRequest(
  uuid: string,
  blockedUuids: string[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!areSongRequestsEnabled()) {
    return { ok: false, error: "Song requesty jsou vypnuté." };
  }

  const trimmed = uuid.trim();
  if (!trimmed) {
    return { ok: false, error: "Chybí skladba." };
  }

  if (blockedUuids.includes(trimmed)) {
    return {
      ok: false,
      error: "Tato skladba právě hraje nebo nedávno hrála.",
    };
  }

  // Katalog stanice (sdílená knihovna po žánrovém filtru) — přát si jde jen skladbu téhle stanice.
  const catalog = await getCatalog();
  if (!catalog.has(trimmed)) {
    return { ok: false, error: "Skladba není v knihovně nebo není ready." };
  }

  const queue = await getListenerRequestQueue();
  if (queue.includes(trimmed)) {
    return { ok: false, error: "Skladba už je ve frontě requestů." };
  }

  if (queue.length >= getMaxRequestQueue()) {
    return { ok: false, error: "Fronta requestů je plná. Zkus později." };
  }

  return { ok: true };
}

export async function enqueueListenerRequest(uuid: string): Promise<number> {
  const queue = await getListenerRequestQueue();
  queue.push(uuid);
  await setListenerRequestQueue(queue);
  return queue.length;
}
