import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { currentStationId, getStation, isMultiStation, listStations, stationPaths } from "@/lib/stations";
import { UUID_RE } from "./ids";

/**
 * Nepřekrývání stanic nad sdílenou knihovnou: skladba, která právě hraje (nebo je připravená jako
 * další) na jedné stanici, se na jiné hned nezařadí do rotace — dokud nevyprší cooldown ≈ délka
 * skladby po jejím konci. Teď se knihovny stanic díky žánrovému filtru nepřekrývají; pojistka
 * platí, když ruční přiřazení (`stations: ["miss", "barz"]`) dá skladbu na obě.
 *
 * Sdílený stav = malý soubor na stanici v kořeni sdílené knihovny (`.airplay-<id>.json`,
 * zápis přes tmp + rename), každý broadcaster píše jen svůj a čte ostatní. Přání posluchačů a
 * ruční „hrát hned“ se neblokují — jen automatická rotace. RADIO_STATION_NO_OVERLAP=0 vypne.
 */

export type AirplayEntry = { uuid: string; until: number };
export type AirplayMark = { station: string; at: number; entries: AirplayEntry[] };

/** Strop jednoho záznamu — zaseknutý / spadlý broadcaster neblokuje skladbu navždy. */
export const AIRPLAY_MAX_MS = 45 * 60_000;
/** Kolik kandidátů rotace musí po vyřazení zbýt — jinak se pojistka nepoužije (radši opakování než ticho). */
export const AIRPLAY_MIN_LEFT = 3;

export function isAirplayGuardEnabled(): boolean {
  return isMultiStation() && process.env.RADIO_STATION_NO_OVERLAP !== "0";
}

/** Soubor stanice v kořeni její knihovny (jen platné id ze stations.json). */
export function airplayFile(stationId: string): string {
  const st = getStation(stationId);
  if (!st) throw new Error("Neznámá stanice.");
  return path.join(stationPaths(st.id).libraryDir, `.airplay-${st.id}.json`);
}

/**
 * Čistá funkce: skladby blokované pro stanici `self` — záznamy ostatních stanic se stejnou
 * knihovnou, které ještě platí (until > now, ne dál než AIRPLAY_MAX_MS od zápisu).
 */
export function blockedByOtherStations(marks: readonly AirplayMark[], self: string, now: number): Set<string> {
  const out = new Set<string>();
  for (const m of marks) {
    if (!m || m.station === self || !Array.isArray(m.entries)) continue;
    for (const e of m.entries) {
      if (!e || typeof e.uuid !== "string" || !UUID_RE.test(e.uuid) || typeof e.until !== "number") continue;
      const until = Math.min(e.until, (typeof m.at === "number" ? m.at : now) + AIRPLAY_MAX_MS);
      if (until > now) out.add(e.uuid.toLowerCase());
    }
  }
  return out;
}

/**
 * Čistá funkce: kdy skladbu zase pustit jinde — konec skladby + cooldown stejně dlouhý jako skladba.
 * `startedAt` / `durationSec` neznámé → 8 min od teď.
 */
export function airplayUntil(startedAtMs: number | null, durationSec: number | null | undefined, now: number): number {
  const dur = typeof durationSec === "number" && durationSec > 0 ? Math.min(durationSec, 20 * 60) * 1000 : null;
  if (dur == null) return now + 8 * 60_000;
  const start = startedAtMs != null && Number.isFinite(startedAtMs) && startedAtMs <= now ? startedAtMs : now;
  return Math.min(start + 2 * dur, now + AIRPLAY_MAX_MS);
}

/**
 * Čistá funkce: které z blokovaných skladeb opravdu vyřadit z rotace — jen ty v katalogu a jen
 * když zbude aspoň AIRPLAY_MIN_LEFT kandidátů; jinak nic.
 */
export function airplayExclusions(
  blocked: ReadonlySet<string>,
  catalogIds: Iterable<string>,
  alreadyExcluded: ReadonlySet<string>,
): string[] {
  const ids = [...catalogIds];
  const free = ids.filter((id) => !alreadyExcluded.has(id));
  const hit = free.filter((id) => blocked.has(id.toLowerCase()));
  if (!hit.length || free.length - hit.length < AIRPLAY_MIN_LEFT) return [];
  return hit;
}

/** Stanice se stejnou knihovnou jako tahle (jen jejich záznamy dávají smysl — stejná UUID). */
function sameLibraryStations(self: string): string[] {
  const lib = stationPaths(self).libraryDir;
  return listStations()
    .map((s) => s.id)
    .filter((id) => id !== self && stationPaths(id).libraryDir === lib);
}

/** Záznamy ostatních stanic ze sdílené knihovny (chybějící / poškozený soubor se přeskočí). */
export async function readOtherAirplay(self: string = currentStationId()): Promise<AirplayMark[]> {
  const ids = sameLibraryStations(self);
  if (!ids.length) return [];
  const dir = stationPaths(self).libraryDir;
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: AirplayMark[] = [];
  for (const id of ids) {
    const name = `.airplay-${id}.json`;
    if (!names.includes(name)) continue;
    try {
      const raw = JSON.parse(await readFile(path.join(dir, name), "utf8")) as AirplayMark;
      if (raw && Array.isArray(raw.entries)) out.push({ station: id, at: Number(raw.at) || 0, entries: raw.entries });
    } catch {
      // rozepsaný / poškozený soubor — příště
    }
  }
  return out;
}

let lastWritten = "";

/** Zapíše, co tahle stanice hraje / chystá (přepíše svůj soubor; prázdné = smazat obsah). */
export async function publishAirplay(entries: AirplayEntry[], self: string = currentStationId()): Promise<void> {
  const clean = entries
    .filter((e) => e && UUID_RE.test(e.uuid) && Number.isFinite(e.until))
    .map((e) => ({ uuid: e.uuid.toLowerCase(), until: Math.round(e.until) }));
  const key = JSON.stringify(clean);
  if (key === lastWritten) return;
  const file = airplayFile(self);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ station: self, at: Date.now(), entries: clean } satisfies AirplayMark), "utf8");
  await rename(tmp, file);
  lastWritten = key;
}
