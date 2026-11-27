"use client";

import { useMemo, useState } from "react";
import { useVisiblePoll } from "@/lib/use-visible-poll";
import type { ListenerStatsSummary } from "@/lib/listener-stats";
import { ListenerDayChart } from "./ListenerDayChart";
import { ListenerHourChart } from "./ListenerHourChart";
import {
  RANGE_DAYS,
  change,
  dayTotals,
  daySlots,
  fmt,
  hourTotals,
  type MetricKey,
  type RangeKey,
  type Totals,
} from "./listener-range";

const RANGES: { key: RangeKey; label: string }[] = [
  { key: "today", label: "Dnes" },
  { key: "week", label: "Týden" },
  { key: "month", label: "Měsíc" },
];

function pragueNow(): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Prague",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

/** Přehled posluchačů: Dnes po hodinách, Týden a Měsíc po dnech + souhrnné dlaždice se změnou proti minulému období. */
export function ListenerChart() {
  const [stats, setStats] = useState<ListenerStatsSummary | null>(null);
  const [range, setRange] = useState<RangeKey>("today");
  const [metric, setMetric] = useState<MetricKey>("avg");
  const [showCompare, setShowCompare] = useState(true);
  const [now, setNow] = useState<{ date: string; hour: number } | null>(null);

  useVisiblePoll(async () => {
    try {
      const res = await fetch("/api/radio/listener-stats", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as ListenerStatsSummary;
      if (Array.isArray(data.week)) {
        setStats(data);
        setNow(pragueNow());
      }
    } catch {
      // offline
    }
  }, 60_000);

  const view = useMemo(() => {
    if (!stats || !now) return null;
    const todayDate = stats.date ?? now.date;
    const daily = stats.daily ?? [];
    const todayUnique = daily.find((d) => d.date === todayDate)?.unique ?? null;
    let cur: Totals;
    let prev: Totals | null;
    let prevLabel: string;
    let slots: ReturnType<typeof daySlots> = [];
    if (range === "today") {
      cur = hourTotals(stats.today, now.hour, todayUnique);
      prev = stats.yesterday ? hourTotals(stats.yesterday, now.hour, null) : null;
      prevLabel = "včerejšku do stejné hodiny";
    } else {
      const n = RANGE_DAYS[range];
      slots = daySlots(daily, todayDate, n);
      cur = dayTotals(slots);
      prev = dayTotals(daySlots(daily, todayDate, n, n));
      prevLabel = range === "week" ? "předchozím 7 dnům" : "předchozím 30 dnům";
    }
    return { cur, prev, prevLabel, slots, todayDate };
  }, [stats, now, range]);

  if (!stats || !now || !view) return <p className="text-sm text-[var(--ink-muted)]">Načítám…</p>;

  const { cur, prev, prevLabel, slots, todayDate } = view;
  const todayEmpty = stats.today.every((r) => r.avg === 0 && r.peak === 0);
  const noDays = range !== "today" && slots.every((s) => !s.stat);
  const noDaily = range !== "today" && !stats.daily;
  const perDay = range !== "today";

  const tiles: { key: MetricKey; label: string; value: string; sub?: string }[] = [
    { key: "avg", label: "Průměr souběžně", value: cur.coverage ? fmt(cur.avg) : "–" },
    { key: "peak", label: "Špička", value: cur.coverage ? String(cur.peak) : "–" },
    {
      key: "unique",
      label: perDay ? "Unikátní za den (průměr)" : "Unikátní dnes",
      value: cur.unique !== null ? fmt(cur.unique) : "–",
    },
    {
      key: "hours",
      label: "Poslechové hodiny",
      value: cur.coverage ? fmt(cur.hours) : "–",
      sub: cur.minutesPerListener !== null ? `≈ ${cur.minutesPerListener} min na posluchače` : undefined,
    },
  ];

  const compareOk = range === "today" ? !todayEmpty : true;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Období" className="inline-flex rounded-lg border border-[var(--line)] bg-[var(--bg-deep)]/50 p-0.5">
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              aria-pressed={range === r.key}
              onClick={() => setRange(r.key)}
              className={`rounded-md px-3.5 py-1.5 text-sm font-medium transition-colors ${
                range === r.key
                  ? "bg-[var(--accent)] text-[var(--bg-deep)]"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink)]"
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
        {range === "today" ? (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--ink-muted)]">
            <input
              type="checkbox"
              checked={showCompare}
              onChange={(e) => setShowCompare(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            Porovnat s průměrem 7 dní
          </label>
        ) : null}
      </div>

      {/* Souhrn: u týdne a měsíce se kliknutím na dlaždici přepne metrika grafu */}
      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {tiles.map((t) => {
          const delta = compareOk && !(range === "today" && t.key === "unique") ? change(cur, prev, t.key) : null;
          const selected = perDay && metric === t.key;
          const inner = (
            <>
              <p className="text-[11px] uppercase tracking-wider text-[var(--ink-faint)]">{t.label}</p>
              <p className="mt-0.5 font-[family-name:var(--font-mono)] text-lg font-semibold tabular-nums text-[var(--ink)]">
                {t.value}
              </p>
              <p className="mt-0.5 min-h-4 text-[11px] text-[var(--ink-muted)]">
                {delta !== null ? (
                  <span title={`Oproti ${prevLabel}`}>
                    <span aria-hidden>{delta > 0 ? "▲" : delta < 0 ? "▼" : "•"}</span> {delta > 0 ? "+" : ""}
                    {delta} % <span className="text-[var(--ink-faint)]">oproti {prevLabel}</span>
                  </span>
                ) : (
                  (t.sub ?? "")
                )}
              </p>
              {delta !== null && t.sub ? <p className="text-[11px] text-[var(--ink-faint)]">{t.sub}</p> : null}
            </>
          );
          const cls = `rounded-xl border px-3 py-2.5 text-left ${
            selected ? "border-[var(--accent)] bg-[var(--bg-deep)]/80" : "border-[var(--line)] bg-[var(--bg-deep)]/50"
          }`;
          return perDay ? (
            <button
              key={t.key}
              type="button"
              aria-pressed={selected}
              onClick={() => setMetric(t.key)}
              className={`${cls} transition-colors hover:border-[var(--line-strong)]`}
            >
              {inner}
            </button>
          ) : (
            <div key={t.key} className={cls}>
              {inner}
            </div>
          );
        })}
      </div>

      {range === "today" ? (
        todayEmpty && stats.week.every((r) => r.avg === 0 && r.peak === 0) ? (
          <p className="py-10 text-center text-sm text-[var(--ink-faint)]">
            Data se sbírají — graf se naplní během pár hodin vysílání.
          </p>
        ) : (
          <ListenerHourChart today={stats.today} compare={stats.week} showCompare={showCompare} nowHour={now.hour} />
        )
      ) : noDaily || noDays ? (
        <p className="py-10 text-center text-sm text-[var(--ink-faint)]">
          {noDaily
            ? "Broadcaster zatím neposílá denní souhrny — restartuj ho, ať se načte nová verze."
            : "V tomto období zatím nejsou data — přehled se plní s vysíláním."}
        </p>
      ) : (
        <ListenerDayChart slots={slots} metric={metric} todayDate={todayDate} />
      )}

      <p className="mt-2 text-[11px] leading-relaxed text-[var(--ink-faint)]">
        Průměr = kolik lidí poslouchá najednou (měřeno každou minutu). Špička = nejvíc najednou. Unikátní = kolik
        různých posluchačů za den (počítá se jen anonymně v paměti, po půlnoci se zahodí; po restartu vysílače
        může být za dnešek o něco nižší, u starších dní a přes Icecast „–“). Poslechové hodiny = součet času všech
        posluchačů. Časy jsou pražské.
      </p>
    </div>
  );
}
