/**
 * Stanice, na jejichž upozornění je tenhle prohlížeč přihlášený. Push předplatné prohlížeče je jedno
 * pro celý web (všechny stanice), proto se skutečné `PushSubscription.unsubscribe()` smí zavolat
 * až tehdy, když na žádné jiné stanici odběr nezůstal. Čisté funkce + tenká vrstva nad localStorage.
 */

export const PUSH_STATIONS_KEY = "ai-radio-push-stations";
const ID_RE = /^[a-z0-9-]{1,24}$/;

export function normalizeStations(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const x of raw) if (typeof x === "string" && ID_RE.test(x) && !out.includes(x)) out.push(x);
  return out;
}

export function addStation(list: readonly string[], id: string): string[] {
  return list.includes(id) ? [...list] : [...list, id];
}

export function removeStation(list: readonly string[], id: string): string[] {
  return list.filter((x) => x !== id);
}

/** Po odebrání stanice `id`: má se zavolat skutečné odhlášení v prohlížeči? Jen když nezbyla žádná jiná stanice. */
export function shouldUnsubscribeBrowser(list: readonly string[], id: string): boolean {
  return removeStation(list, id).length === 0;
}

export function readPushStations(): string[] {
  try {
    return normalizeStations(JSON.parse(localStorage.getItem(PUSH_STATIONS_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

export function writePushStations(list: readonly string[]): void {
  try {
    localStorage.setItem(PUSH_STATIONS_KEY, JSON.stringify(list));
  } catch {
    // úložiště zablokované — odhlášení pak dopadne jako dřív (browser unsubscribe)
  }
}
