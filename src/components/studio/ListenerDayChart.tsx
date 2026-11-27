"use client";

import { useState } from "react";
import { fmt, niceMax, shortDate, weekdayCs, type DaySlot, type MetricKey } from "./listener-range";
import { useChartWidth } from "./useChartWidth";

const H = 240;
const PAD_L = 38;
const PAD_R = 8;
const PAD_B = 38;
const PAD_T = 12;

export const METRIC_LABEL: Record<MetricKey, string> = {
  avg: "Průměr souběžně",
  peak: "Špička",
  unique: "Unikátní posluchači",
  hours: "Poslechové hodiny",
};

function value(s: DaySlot, metric: MetricKey): number | null {
  const d = s.stat;
  if (!d) return null;
  if (metric === "avg") return d.avg;
  if (metric === "peak") return d.peak;
  if (metric === "unique") return d.unique;
  return Math.round((d.listenerMinutes / 60) * 10) / 10;
}

/** Sloupce po dnech (týden / měsíc) pro vybranou metriku; u průměru je navíc značka špičky. */
export function ListenerDayChart({
  slots,
  metric,
  todayDate,
}: {
  slots: DaySlot[];
  metric: MetricKey;
  todayDate: string;
}) {
  const { ref, width: W } = useChartWidth();
  const [hover, setHover] = useState<number | null>(null);

  const n = slots.length;
  const month = n > 10;
  const withPeak = metric === "avg";
  const top = Math.max(
    1,
    ...slots.map((s) => value(s, metric) ?? 0),
    ...(withPeak ? slots.map((s) => s.stat?.peak ?? 0) : []),
  );
  const yMax = niceMax(top);
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_B - PAD_T;
  const slot = plotW / n;
  const barW = Math.max(3, Math.min(48, slot - (month ? 2 : 10)));
  const cx = (i: number) => PAD_L + i * slot + slot / 2;
  const y = (v: number) => PAD_T + plotH - (v / yMax) * plotH;
  const ticks = [0, yMax / 2, yMax];

  // Osa X: týden = každý den (Po + číslo), měsíc = vždy po 7 dnech od dneška (datum).
  const labelAt = (i: number) => (month ? (n - 1 - i) % 7 === 0 : true);

  const sel = hover !== null ? slots[hover] : undefined;
  const tipLeft = hover !== null ? Math.min(W - 90, Math.max(90, cx(hover))) : 0;
  const nothing = slots.every((s) => value(s, metric) === null);

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--ink-muted)]">
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm bg-[var(--accent)] opacity-80" aria-hidden />
          {METRIC_LABEL[metric]}
        </span>
        {withPeak ? (
          <span className="flex items-center gap-1.5">
            <span className="h-0.5 w-4 rounded bg-[var(--ink)]" aria-hidden />
            Špička dne
          </span>
        ) : null}
      </div>

      <div ref={ref} className="relative">
        <svg
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          className="block select-none"
          role="img"
          aria-label={`${METRIC_LABEL[metric]} po dnech za posledních ${n} dní`}
          onPointerLeave={() => setHover(null)}
        >
          {ticks.map((tk) => (
            <g key={tk}>
              <line x1={PAD_L} x2={W - PAD_R} y1={y(tk)} y2={y(tk)} stroke="var(--line)" strokeWidth={1} />
              <text x={PAD_L - 6} y={y(tk) + 4} textAnchor="end" fontSize={11} fill="var(--ink-faint)" className="tabular-nums">
                {fmt(tk)}
              </text>
            </g>
          ))}
          {slots.map((s, i) => {
            const v = value(s, metric);
            const isHover = hover === i;
            const isToday = s.date === todayDate;
            return (
              <g key={s.date}>
                {isHover ? <rect x={cx(i) - slot / 2} y={PAD_T} width={slot} height={plotH} fill="var(--ink)" opacity={0.05} rx={4} /> : null}
                {v !== null && v > 0 ? (
                  <rect
                    x={cx(i) - barW / 2}
                    y={y(v)}
                    width={barW}
                    height={Math.max(2, y(0) - y(v))}
                    rx={Math.min(4, barW / 2)}
                    fill="var(--accent)"
                    opacity={isHover ? 1 : isToday ? 0.9 : 0.6}
                  />
                ) : v === 0 ? (
                  <rect x={cx(i) - barW / 2} y={y(0) - 2} width={barW} height={2} rx={1} fill="var(--line-strong)" />
                ) : null}
                {withPeak && s.stat && s.stat.peak > 0 ? (
                  <line x1={cx(i) - barW / 2 - 1} x2={cx(i) + barW / 2 + 1} y1={y(s.stat.peak)} y2={y(s.stat.peak)} stroke="var(--ink)" strokeWidth={2} strokeLinecap="round" />
                ) : null}
                {labelAt(i) ? (
                  month ? (
                    <text x={cx(i)} y={H - 18} textAnchor="middle" fontSize={11} fill={isToday ? "var(--ink)" : "var(--ink-faint)"}>
                      {shortDate(s.date)}
                    </text>
                  ) : (
                    <>
                      <text x={cx(i)} y={H - 22} textAnchor="middle" fontSize={12} fontWeight={isToday ? 700 : 400} fill={isToday ? "var(--ink)" : "var(--ink-muted)"}>
                        {weekdayCs(s.date)}
                      </text>
                      <text x={cx(i)} y={H - 7} textAnchor="middle" fontSize={11} fill="var(--ink-faint)">
                        {shortDate(s.date)}
                      </text>
                    </>
                  )
                ) : null}
                <rect
                  x={cx(i) - slot / 2}
                  y={0}
                  width={slot}
                  height={H}
                  fill="transparent"
                  onPointerEnter={() => setHover(i)}
                  onPointerDown={() => setHover(i)}
                />
              </g>
            );
          })}
        </svg>

        {nothing ? (
          <p className="pointer-events-none absolute inset-x-0 top-1/3 text-center text-sm text-[var(--ink-faint)]">
            {metric === "unique" ? "Unikátní posluchači se začínají počítat od nasazení — zatím tu nejsou." : "V tomto období zatím nejsou data."}
          </p>
        ) : null}

        {sel ? (
          <div
            className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 rounded-lg border border-[var(--line-strong)] bg-[var(--bg-panel)] px-3 py-2 text-xs shadow-lg"
            style={{ left: tipLeft }}
          >
            <p className="font-semibold text-[var(--ink)]">
              {weekdayCs(sel.date)} {shortDate(sel.date)}
              {sel.date === todayDate ? " (dnes)" : ""}
            </p>
            {sel.stat ? (
              <div className="mt-0.5 space-y-0.5 whitespace-nowrap text-[var(--ink-muted)]">
                <p>
                  průměr <span className="font-semibold text-[var(--ink)]">{fmt(sel.stat.avg)}</span> · špička{" "}
                  <span className="font-semibold text-[var(--ink)]">{sel.stat.peak}</span>
                </p>
                <p>
                  unikátní <span className="font-semibold text-[var(--ink)]">{sel.stat.unique ?? "–"}</span> · poslech{" "}
                  <span className="font-semibold text-[var(--ink)]">{fmt(sel.stat.listenerMinutes / 60)} h</span>
                </p>
              </div>
            ) : (
              <p className="mt-0.5 whitespace-nowrap text-[var(--ink-faint)]">bez dat</p>
            )}
          </div>
        ) : null}
      </div>

      <table className="sr-only">
        <caption>Posluchači po dnech</caption>
        <thead>
          <tr>
            <th>Den</th>
            <th>Průměr</th>
            <th>Špička</th>
            <th>Unikátní</th>
            <th>Poslechové hodiny</th>
          </tr>
        </thead>
        <tbody>
          {slots
            .filter((s) => s.stat)
            .map((s) => (
              <tr key={s.date}>
                <td>
                  {weekdayCs(s.date)} {shortDate(s.date)}
                </td>
                <td>{fmt(s.stat!.avg)}</td>
                <td>{s.stat!.peak}</td>
                <td>{s.stat!.unique ?? "–"}</td>
                <td>{fmt(s.stat!.listenerMinutes / 60)}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}
