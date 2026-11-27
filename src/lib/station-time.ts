/** Čas stanice (výchozí Europe/Prague) — server v kontejneru běží v UTC. */
export function getStationTimeZone(): string {
  return process.env.RADIO_TZ?.trim() || "Europe/Prague";
}

export type StationClock = {
  /** YYYY-MM-DD */
  date: string;
  hour: number;
  minute: number;
  /** 0 = neděle … 6 = sobota */
  weekday: number;
};

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// Intl.DateTimeFormat je drahý na vytvoření (desítky µs) a výběr skladby volá stationClock
// pro každého kandidáta — formatter se drží pro zónu, výsledek pro poslední minutu.
let formatter: { tz: string; fmt: Intl.DateTimeFormat } | null = null;
let last: { tz: string; minuteMs: number; clock: StationClock } | null = null;

export function stationClock(at = new Date()): StationClock {
  const tz = getStationTimeZone();
  const ms = at.getTime();
  // Všechny zóny mají posun v celých minutách → stejná minuta UTC = stejný výsledek.
  const minuteMs = Number.isFinite(ms) ? Math.floor(ms / 60_000) : NaN;
  if (last && last.tz === tz && last.minuteMs === minuteMs) return { ...last.clock };
  if (!formatter || formatter.tz !== tz) {
    formatter = {
      tz,
      fmt: new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        weekday: "short",
      }),
    };
  }
  const parts = formatter.fmt.formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const clock: StationClock = {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday: WEEKDAYS[get("weekday")] ?? 0,
  };
  if (Number.isFinite(minuteMs)) last = { tz, minuteMs, clock };
  return { ...clock };
}
