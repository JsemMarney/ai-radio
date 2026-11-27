"use client";

import { useState } from "react";
import type { HourSummary } from "@/lib/listener-stats";
import { fmt, niceMax } from "./listener-range";
import { useChartWidth } from "./useChartWidth";

const H = 240;
const PAD_L = 34;
const PAD_R = 8;
const PAD_B = 24;
const PAD_T = 10;

const hasData = (h: HourSummary | undefined) => !!h && (h.minutes ?? (h.avg > 0 || h.peak > 0 ? 1 : 0)) > 0;

/** Dnešek po hodinách: plocha = průměr, tečkovaná čára = špička, šedé sloupce = běžný průměr za 7 dní. */
export function ListenerHourChart({
  today,
  compare,
  showCompare,
  nowHour,
}: {
  today: HourSummary[];
  compare: HourSummary[];
  showCompare: boolean;
  nowHour: number | null;
}) {
  const { ref, width: W } = useChartWidth();
  const [hover, setHover] = useState<number | null>(null);

  const last = nowHour ?? 23;
  const visible = today.filter((r) => r.hour <= last);
  const top = Math.max(1, ...visible.map((r) => r.peak), ...(showCompare ? compare.map((r) => r.avg) : []));
  const yMax = niceMax(top);
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_B - PAD_T;
  const slot = plotW / 24;
  const x = (h: number) => PAD_L + h * slot + slot / 2;
  const y = (v: number) => PAD_T + plotH - (v / yMax) * plotH;
  const ticks = [0, yMax / 2, yMax];

  // Souvislé úseky hodin s daty (mezera = vysílač neběžel).
  const runs: HourSummary[][] = [];
  for (const r of visible) {
    if (!hasData(r)) {
      runs.push([]);
      continue;
    }
    if (!runs.length) runs.push([]);
    runs[runs.length - 1]!.push(r);
  }
  const lineOf = (rows: HourSummary[], key: "avg" | "peak") => rows.map((r) => `${x(r.hour)},${y(r[key])}`).join(" ");
  const areaOf = (rows: HourSummary[]) =>
    `M${x(rows[0]!.hour)},${y(0)} ` + rows.map((r) => `L${x(r.hour)},${y(r.avg)}`).join(" ") + ` L${x(rows.at(-1)!.hour)},${y(0)} Z`;

  const t = hover !== null ? today[hover] : undefined;
  const c = hover !== null ? compare[hover] : undefined;
  const tipLeft = hover !== null ? Math.min(W - 80, Math.max(80, x(hover))) : 0;

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--ink-muted)]">
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm bg-[var(--accent)] opacity-70" aria-hidden />
          Dnes – průměr
        </span>
        <span className="flex items-center gap-1.5">
          <svg width="18" height="4" aria-hidden>
            <line x1="0" x2="18" y1="2" y2="2" stroke="var(--ink-muted)" strokeWidth="2" strokeDasharray="2 3" />
          </svg>
          Dnes – špička
        </span>
        {showCompare ? (
          <span className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[var(--line-strong)]" aria-hidden />
            Průměr posledních 7 dní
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
          aria-label="Posluchači dnes po hodinách: průměr a špička, volitelně porovnání s průměrem za 7 dní"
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
          {showCompare
            ? compare.map((r) =>
                r.avg > 0 ? (
                  <rect
                    key={`c${r.hour}`}
                    x={x(r.hour) - slot / 2 + 2}
                    y={y(r.avg)}
                    width={Math.max(2, slot - 4)}
                    height={y(0) - y(r.avg)}
                    rx={3}
                    fill="var(--line-strong)"
                    opacity={0.55}
                  />
                ) : null,
              )
            : null}
          {runs
            .filter((rows) => rows.length)
            .map((rows, i) => (
              <g key={i}>
                <path d={areaOf(rows)} fill="var(--accent)" opacity={0.18} />
                <polyline points={lineOf(rows, "avg")} fill="none" stroke="var(--accent)" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />
                <polyline points={lineOf(rows, "peak")} fill="none" stroke="var(--ink-muted)" strokeWidth={1.5} strokeDasharray="2 4" strokeLinecap="round" />
                {rows.length === 1 ? <circle cx={x(rows[0]!.hour)} cy={y(rows[0]!.avg)} r={3} fill="var(--accent)" /> : null}
              </g>
            ))}
          {nowHour !== null ? (
            <line x1={x(nowHour)} x2={x(nowHour)} y1={PAD_T} y2={PAD_T + plotH} stroke="var(--ink)" strokeOpacity={0.35} strokeDasharray="3 4" />
          ) : null}
          {hover !== null ? (
            <>
              <line x1={x(hover)} x2={x(hover)} y1={PAD_T} y2={PAD_T + plotH} stroke="var(--ink)" strokeOpacity={0.25} />
              {hover <= last && hasData(t) ? <circle cx={x(hover)} cy={y(t!.avg)} r={4.5} fill="var(--accent)" stroke="var(--bg-panel)" strokeWidth={2} /> : null}
            </>
          ) : null}
          {[0, 3, 6, 9, 12, 15, 18, 21].map((h) => (
            <text key={h} x={x(h)} y={H - 6} textAnchor="middle" fontSize={11} fill="var(--ink-faint)">
              {h}:00
            </text>
          ))}
          {Array.from({ length: 24 }, (_, h) => (
            <rect
              key={`hit${h}`}
              x={x(h) - slot / 2}
              y={0}
              width={slot}
              height={H}
              fill="transparent"
              onPointerEnter={() => setHover(h)}
              onPointerDown={() => setHover(h)}
            />
          ))}
        </svg>

        {hover !== null ? (
          <div
            className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 rounded-lg border border-[var(--line-strong)] bg-[var(--bg-panel)] px-3 py-2 text-xs shadow-lg"
            style={{ left: tipLeft }}
          >
            <p className="font-semibold text-[var(--ink)]">
              {hover}:00–{hover + 1}:00
            </p>
            {hover <= last && hasData(t) ? (
              <p className="mt-0.5 whitespace-nowrap text-[var(--ink-muted)]">
                dnes průměr <span className="font-semibold text-[var(--ink)]">{fmt(t!.avg)}</span> · špička {t!.peak}
              </p>
            ) : (
              <p className="mt-0.5 whitespace-nowrap text-[var(--ink-faint)]">dnes zatím bez dat</p>
            )}
            {showCompare && c ? (
              <p className="whitespace-nowrap text-[var(--ink-muted)]">
                7 dní průměr <span className="font-semibold text-[var(--ink)]">{fmt(c.avg)}</span> · špička {c.peak}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      <table className="sr-only">
        <caption>Posluchači dnes po hodinách</caption>
        <thead>
          <tr>
            <th>Hodina</th>
            <th>Průměr</th>
            <th>Špička</th>
          </tr>
        </thead>
        <tbody>
          {visible.filter(hasData).map((r) => (
            <tr key={r.hour}>
              <td>{r.hour}:00</td>
              <td>{fmt(r.avg)}</td>
              <td>{r.peak}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
