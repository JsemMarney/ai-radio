import { randomBytes, createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { getDataDir } from "@/lib/library";
import { stationClock } from "@/lib/station-time";

/** Jedna hodina vysílání: součet vzorků (1/min), jejich počet a maximum. */
type HourBucket = { sum: number; n: number; peak: number };

/** Denní souhrn (jen čísla): součet vzorků (= posluchačo-minuty), jejich počet, špička, unikátní. */
type DayRecord = { unique: number; sum: number; n: number; peak: number };

export type HourSummary = {
  hour: number;
  avg: number;
  peak: number;
  /** Kolik minutových vzorků v hodině je (0 = bez dat). Starší klienti pole ignorují. */
  minutes?: number;
};

export type DayStat = {
  /** YYYY-MM-DD (čas stanice) */
  date: string;
  /** Průměr souběžných posluchačů přes všechny minuty vysílání. */
  avg: number;
  peak: number;
  /** Počet různých posluchačů za den; null = nezjištěno (starší data / žádný přímý stream). */
  unique: number | null;
  /** Součet posluchačů přes minuty = poslechové minuty. */
  listenerMinutes: number;
  /** Kolik minut dne je pokryto měřením. */
  samples: number;
};

export type ListenerStatsSummary = {
  /** Průměr a špička podle hodiny dne za posledních 7 dní. */
  week: HourSummary[];
  /** Dnešek po hodinách. */
  today: HourSummary[];
  /** Hodina s nejvyšším průměrem za týden (null = zatím bez dat). */
  bestHour: number | null;
  peakWeek: number;
  days: number;
  /** Dnešní datum stanice (YYYY-MM-DD). */
  date?: string;
  /** Včerejšek po hodinách (pro porovnání „dnes vs. včera“). */
  yesterday?: HourSummary[];
  /** Denní souhrny, vzestupně, až ~400 dní. */
  daily?: DayStat[];
};

const KEEP_HOURLY_DAYS = 35;
const KEEP_DAILY_DAYS = 400;
const MAX_UNIQUE = 200_000;

function hourlyPath(): string {
  return path.join(getDataDir(), "listener-stats.json");
}
function dailyPath(): string {
  return path.join(getDataDir(), "listener-daily.json");
}

// ───────────────────── unikátní posluchači (jen v paměti procesu) ─────────────────────
// Množina otisků žije výhradně v RAM pro aktuální den stanice. Otisk = SHA-256(denní náhodná
// sůl + klíč posluchače); sůl se po půlnoci (čas stanice) zahodí, takže se otisky z různých dní
// nedají spojit. Na disk jde jen velikost množiny.

type Tracker = {
  date: string;
  salt: Buffer;
  set: Set<string>;
  /** Uzavřené dny, které ještě nikdo nezapsal do denních souhrnů (datum → počet). */
  finished: Map<string, number>;
};

const tracker: Tracker = { date: "", salt: randomBytes(16), set: new Set(), finished: new Map() };

function rollTracker(at: Date): void {
  const date = stationClock(at).date;
  if (tracker.date === date) return;
  if (tracker.date && tracker.set.size > 0) tracker.finished.set(tracker.date, tracker.set.size);
  tracker.date = date;
  tracker.salt = randomBytes(16);
  tracker.set = new Set();
}

/** Zaznamená posluchače (klíč = otisk IP+UA). Nic se neukládá, jen se zvýší počítadlo. */
export function noteListenerKey(key: string, at = new Date()): void {
  if (!key) return;
  rollTracker(at);
  if (tracker.set.size >= MAX_UNIQUE) return;
  tracker.set.add(createHash("sha256").update(tracker.salt).update(key).digest("base64").slice(0, 22));
}

/** Pro testy: zahodí stav počítadla (simulace restartu procesu). */
export function resetListenerTracker(): void {
  tracker.date = "";
  tracker.salt = randomBytes(16);
  tracker.set = new Set();
  tracker.finished = new Map();
}

// ───────────────────────────── agregace ─────────────────────────────

const round1 = (v: number) => Math.round(v * 10) / 10;

/** Čisté sloučení hodinových kbelíků a denních záznamů do denních souhrnů (vzestupně). */
export function buildDailyStats(
  hourly: Record<string, HourBucket>,
  daily: Record<string, DayRecord>,
): DayStat[] {
  const fromHours = new Map<string, HourBucket>();
  for (const [key, b] of Object.entries(hourly)) {
    const date = key.slice(0, 10);
    const d = fromHours.get(date) ?? { sum: 0, n: 0, peak: 0 };
    d.sum += b.sum;
    d.n += b.n;
    d.peak = Math.max(d.peak, b.peak);
    fromHours.set(date, d);
  }
  const dates = new Set([...fromHours.keys(), ...Object.keys(daily)]);
  const out: DayStat[] = [];
  for (const date of [...dates].sort()) {
    const h = fromHours.get(date);
    const d = daily[date];
    // Zdroj s větším pokrytím vyhrává (v den migrace má hodinový záznam celý den, denní jen část).
    const base: HourBucket | null = h && (!d || h.n >= d.n) ? h : d ? { sum: d.sum, n: d.n, peak: d.peak } : null;
    if (!base || base.n <= 0) continue;
    const peak = Math.max(base.peak, d?.peak ?? 0, h?.peak ?? 0);
    out.push({
      date,
      avg: round1(base.sum / base.n),
      peak,
      unique: d && !(d.unique === 0 && peak > 0) ? d.unique : null,
      listenerMinutes: Math.round(base.sum),
      samples: base.n,
    });
  }
  return out;
}

function toHourSummary(rows: HourBucket[]): HourSummary[] {
  return rows.map((b, hour) => ({ hour, avg: b.n ? round1(b.sum / b.n) : 0, peak: b.peak, minutes: b.n }));
}

/** Statistika posluchačů — vzorek každou minutu, ukládá se po hodinách (čas stanice) + denní souhrny. */
export class ListenerStats {
  private buckets: Record<string, HourBucket> = {};
  private daily: Record<string, DayRecord> = {};
  private dirty = false;
  private loaded = false;

  async load(): Promise<void> {
    try {
      this.buckets = JSON.parse(await readFile(hourlyPath(), "utf8")) as Record<string, HourBucket>;
    } catch {
      this.buckets = {};
    }
    try {
      this.daily = JSON.parse(await readFile(dailyPath(), "utf8")) as Record<string, DayRecord>;
    } catch {
      this.daily = {};
    }
    this.loaded = true;
  }

  /** Přenese počet unikátních z paměti do denních souhrnů (nikdy ho nesníží — restart). */
  private syncUnique(): void {
    const now = stationClock().date;
    rollTracker(new Date());
    for (const [date, count] of tracker.finished) {
      const r = (this.daily[date] ??= { unique: 0, sum: 0, n: 0, peak: 0 });
      if (count > r.unique) {
        r.unique = count;
        this.dirty = true;
      }
    }
    tracker.finished.clear();
    if (tracker.date === now && tracker.set.size > 0) {
      const r = (this.daily[now] ??= { unique: 0, sum: 0, n: 0, peak: 0 });
      if (tracker.set.size > r.unique) {
        r.unique = tracker.set.size;
        this.dirty = true;
      }
    }
  }

  record(listeners: number): void {
    if (!this.loaded) return;
    const c = stationClock();
    const key = `${c.date}T${String(c.hour).padStart(2, "0")}`;
    const b = (this.buckets[key] ??= { sum: 0, n: 0, peak: 0 });
    b.sum += listeners;
    b.n += 1;
    b.peak = Math.max(b.peak, listeners);
    const d = (this.daily[c.date] ??= { unique: 0, sum: 0, n: 0, peak: 0 });
    d.sum += listeners;
    d.n += 1;
    d.peak = Math.max(d.peak, listeners);
    this.syncUnique();
    this.dirty = true;
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    this.syncUnique();
    this.dirty = false;
    const cutoff = new Date(Date.now() - KEEP_HOURLY_DAYS * 86_400_000).toISOString().slice(0, 10);
    for (const key of Object.keys(this.buckets)) {
      if (key.slice(0, 10) < cutoff) delete this.buckets[key];
    }
    const dailyCutoff = new Date(Date.now() - KEEP_DAILY_DAYS * 86_400_000).toISOString().slice(0, 10);
    for (const key of Object.keys(this.daily)) {
      if (key < dailyCutoff) delete this.daily[key];
    }
    await mkdir(path.dirname(hourlyPath()), { recursive: true });
    for (const [file, data] of [
      [hourlyPath(), this.buckets],
      [dailyPath(), this.daily],
    ] as const) {
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(data), "utf8");
      await rename(tmp, file);
    }
  }

  /**
   * Jak velkou část hodiny dne (0–1) někdo poslouchal — průměr posluchačů za týden, max 1.
   * null = za týden žádná data pro tuhle hodinu.
   */
  listenedShare(hour: number): number | null {
    const weekAgo = stationClock(new Date(Date.now() - 7 * 86_400_000)).date;
    let sum = 0;
    let n = 0;
    for (const [key, b] of Object.entries(this.buckets)) {
      if (key.slice(0, 10) <= weekAgo || Number(key.slice(11, 13)) !== hour) continue;
      sum += b.sum;
      n += b.n;
    }
    return n ? Math.min(1, sum / n) : null;
  }

  summary(): ListenerStatsSummary {
    this.syncUnique();
    const today = stationClock().date;
    const yesterday = stationClock(new Date(Date.now() - 86_400_000)).date;
    const weekAgo = stationClock(new Date(Date.now() - 7 * 86_400_000)).date;
    const week = Array.from({ length: 24 }, () => ({ sum: 0, n: 0, peak: 0 }));
    const todayHours = Array.from({ length: 24 }, () => ({ sum: 0, n: 0, peak: 0 }));
    const yesterdayHours = Array.from({ length: 24 }, () => ({ sum: 0, n: 0, peak: 0 }));
    const days = new Set<string>();

    for (const [key, b] of Object.entries(this.buckets)) {
      const date = key.slice(0, 10);
      const hour = Number(key.slice(11, 13));
      if (date > weekAgo) {
        days.add(date);
        week[hour]!.sum += b.sum;
        week[hour]!.n += b.n;
        week[hour]!.peak = Math.max(week[hour]!.peak, b.peak);
      }
      if (date === today) todayHours[hour] = { ...b };
      if (date === yesterday) yesterdayHours[hour] = { ...b };
    }

    const weekSummary = toHourSummary(week);
    const best = weekSummary.reduce<HourSummary | null>((m, h) => (h.avg > (m?.avg ?? 0) ? h : m), null);
    return {
      week: weekSummary,
      today: toHourSummary(todayHours),
      bestHour: best?.hour ?? null,
      peakWeek: Math.max(0, ...weekSummary.map((h) => h.peak)),
      days: days.size,
      date: today,
      yesterday: toHourSummary(yesterdayHours),
      daily: buildDailyStats(this.buckets, this.daily),
    };
  }
}
