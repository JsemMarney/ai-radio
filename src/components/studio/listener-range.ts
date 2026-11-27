import type { DayStat, HourSummary } from "@/lib/listener-stats";

/** Čisté funkce pro přehledy posluchačů (bez Reactu a bez Node — jdou testovat samostatně). */

export type RangeKey = "today" | "week" | "month";
export type MetricKey = "avg" | "peak" | "unique" | "hours";

export const RANGE_DAYS: Record<Exclude<RangeKey, "today">, number> = { week: 7, month: 30 };

const WEEKDAYS_CS = ["Ne", "Po", "Út", "St", "Čt", "Pá", "So"];

function parts(date: string): [number, number, number] {
  const [y, m, d] = date.split("-").map(Number);
  return [y!, m!, d!];
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = parts(date);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

export function weekdayCs(date: string): string {
  const [y, m, d] = parts(date);
  return WEEKDAYS_CS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!;
}

/** „18. 11.“ */
export function shortDate(date: string): string {
  const [, m, d] = parts(date);
  return `${d}. ${m}.`;
}

export type DaySlot = { date: string; stat: DayStat | null };

/** `count` dní končících `endDate` (včetně), s `null` tam, kde nejsou data. */
export function daySlots(daily: DayStat[], endDate: string, count: number, offsetDays = 0): DaySlot[] {
  const byDate = new Map(daily.map((d) => [d.date, d]));
  const end = addDays(endDate, -offsetDays);
  return Array.from({ length: count }, (_, i) => {
    const date = addDays(end, i - (count - 1));
    return { date, stat: byDate.get(date) ?? null };
  });
}

export type Totals = {
  /** Kolik dní / hodin má data. */
  coverage: number;
  /** Průměr souběžných posluchačů (vážený počtem minut). */
  avg: number;
  peak: number;
  /** Průměr unikátních za den (u „dnes“ přímo počet); null = nezjištěno. */
  unique: number | null;
  /** Poslechové hodiny celkem. */
  hours: number;
  /** Poslechové hodiny na jeden měřený den / hodinu (pro férové porovnání při neúplných datech). */
  hoursPerUnit: number;
  /** Průměrná délka poslechu jednoho posluchače (min) — poslechové minuty ÷ unikátní; null = nejde. */
  minutesPerListener: number | null;
};

export function dayTotals(slots: DaySlot[]): Totals {
  const have = slots.filter((s): s is DaySlot & { stat: DayStat } => s.stat !== null);
  const samples = have.reduce((s, d) => s + d.stat.samples, 0);
  const minutes = have.reduce((s, d) => s + d.stat.listenerMinutes, 0);
  const known = have.filter((d) => d.stat.unique !== null && d.stat.unique > 0);
  const uniqueSum = known.reduce((s, d) => s + d.stat.unique!, 0);
  const knownMinutes = known.reduce((s, d) => s + d.stat.listenerMinutes, 0);
  return {
    coverage: have.length,
    avg: samples ? Math.round((minutes / samples) * 10) / 10 : 0,
    peak: Math.max(0, ...have.map((d) => d.stat.peak)),
    unique: known.length ? Math.round(uniqueSum / known.length) : null,
    hours: Math.round((minutes / 60) * 10) / 10,
    hoursPerUnit: have.length ? minutes / 60 / have.length : 0,
    minutesPerListener: uniqueSum > 0 ? Math.round(knownMinutes / uniqueSum) : null,
  };
}

/** Dnešek (nebo včerejšek) po hodinách do `upToHour` včetně; `unique` jen u dneška. */
export function hourTotals(hours: HourSummary[], upToHour: number, unique: number | null): Totals {
  const rows = hours.filter((h) => h.hour <= upToHour && (h.minutes ?? (h.avg > 0 || h.peak > 0 ? 1 : 0)) > 0);
  const weight = (h: HourSummary) => h.minutes ?? 60;
  const w = rows.reduce((s, h) => s + weight(h), 0);
  const minutes = rows.reduce((s, h) => s + h.avg * weight(h), 0);
  return {
    coverage: rows.length,
    avg: w ? Math.round((minutes / w) * 10) / 10 : 0,
    peak: Math.max(0, ...rows.map((h) => h.peak)),
    unique,
    hours: Math.round((minutes / 60) * 10) / 10,
    hoursPerUnit: rows.length ? minutes / 60 / rows.length : 0,
    minutesPerListener: unique && unique > 0 ? Math.round(minutes / unique) : null,
  };
}

/**
 * Změna proti předchozímu období v % — jen když předchozí období má dost dat
 * (aspoň 70 % toho, co aktuální) a základ není nulový; jinak null.
 */
export function change(cur: Totals, prev: Totals | null, metric: MetricKey): number | null {
  if (!prev || cur.coverage === 0) return null;
  if (prev.coverage < Math.max(1, Math.ceil(cur.coverage * 0.7))) return null;
  const pick = (t: Totals): number | null =>
    metric === "avg" ? t.avg : metric === "peak" ? t.peak : metric === "unique" ? t.unique : t.hoursPerUnit;
  const a = pick(cur);
  const b = pick(prev);
  if (a === null || b === null || b <= 0) return null;
  return Math.round(((a - b) / b) * 100);
}

/** Pěkné kroky osy: 1, 2, 5, 10, 20… */
export function niceMax(v: number): number {
  if (v <= 4) return Math.max(1, Math.ceil(v));
  if (v <= 10) return Math.ceil(v / 2) * 2;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

export function fmt(n: number): string {
  return (Math.round(n * 10) / 10).toLocaleString("cs-CZ");
}
