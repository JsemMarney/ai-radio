"use client";

import { useCallback, useState } from "react";
import { useVisiblePoll } from "@/lib/use-visible-poll";
import { switchStation } from "@/lib/station-client";

type StationRow = {
  id: string;
  name: string;
  isDefault: boolean;
  genre: string;
  logoUrl: string;
  accent: string;
  current: boolean;
  live: {
    reachable: boolean;
    onAir: boolean;
    listeners: number;
    nowPlaying: { artist: string; title: string } | null;
    queueRemaining: number;
  } | null;
  rotation: number | null;
  alerts: { at: number; key: string; message: string }[];
};

type Overview = {
  multiStation: boolean;
  libraryReady: number;
  unassigned: number | null;
  stations: StationRow[];
};

const REFRESH_MS = 15_000;

function ago(at: number): string {
  const min = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (min < 1) return "právě teď";
  if (min < 60) return `před ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `před ${h} h`;
  return new Date(at).toLocaleDateString("cs-CZ", { timeZone: "Europe/Prague" });
}

/**
 * Studio → Statistiky: karta „Stanice“ (jen víc stanic). U každé stanice vysílání, posluchači,
 * co hraje, fronta, skladby v rotaci / v knihovně, poslední upozornění a „Spravovat“
 * (přepne spravovanou stanici). Nahoře upozornění na skladby, které nehraje žádná stanice.
 */
export function StationsOverview({ onShowUnassigned }: { onShowUnassigned: () => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [failed, setFailed] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/radio/stats/stations", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      setData((await res.json()) as Overview);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useVisiblePoll(load, REFRESH_MS);

  async function manage(id: string) {
    setSwitching(id);
    if (!(await switchStation(id))) setSwitching(null);
  }

  const panel = "rounded-2xl border border-[var(--line)] bg-[var(--bg-panel)]/60 p-5";

  return (
    <section className={`${panel} mb-6`} aria-label="Stanice">
      <div className="mb-4 flex items-baseline justify-between gap-3">
        <h2 className="font-[family-name:var(--font-mono)] text-xs font-semibold uppercase tracking-[0.2em] text-[var(--ink-muted)]">
          Stanice
        </h2>
        {data ? (
          <span className="text-xs text-[var(--ink-faint)]">
            {data.libraryReady.toLocaleString("cs-CZ")} připravených skladeb ve sdílené knihovně
          </span>
        ) : null}
      </div>

      {data && (data.unassigned ?? 0) > 0 ? (
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-[var(--accent-2)]/40 bg-[var(--accent-2)]/10 px-4 py-2.5 text-sm text-[var(--ink)]">
          <span>
            <strong>{data.unassigned}</strong>{" "}
            {data.unassigned === 1 ? "skladba nehraje" : (data.unassigned ?? 0) < 5 ? "skladby nehrají" : "skladeb nehraje"} na žádné
            stanici (žánr nesedí na žádný filtr).
          </span>
          <button
            type="button"
            onClick={onShowUnassigned}
            className="text-sm font-semibold text-[var(--accent-2)] underline-offset-2 hover:underline"
          >
            Ukázat v Knihovně →
          </button>
        </div>
      ) : null}

      {!data ? (
        <p className="text-sm text-[var(--ink-muted)]">{failed ? "Přehled stanic nejde načíst." : "Načítám…"}</p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {data.stations.map((s) => {
            const l = s.live;
            const onAir = !!l?.onAir;
            return (
              <article
                key={s.id}
                className={`min-w-0 rounded-xl border bg-[var(--bg-mid)] p-4 ${s.current ? "border-[var(--accent)]" : "border-[var(--line)]"}`}
              >
                <header className="flex items-center gap-3">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={s.logoUrl} alt="" width={36} height={36} className="h-9 w-9 shrink-0 rounded-md object-cover" />
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 truncate text-sm font-bold text-[var(--ink)]">
                      <span className="truncate">{s.name}</span>
                      {s.current ? (
                        <span className="shrink-0 rounded-full border border-[var(--line-strong)] px-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                          spravuješ
                        </span>
                      ) : null}
                    </p>
                    <p className="flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
                      <span
                        aria-hidden
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: onAir ? "var(--ok)" : l?.reachable ? "var(--accent-2)" : "var(--danger)" }}
                      />
                      {onAir ? "Vysílá" : l?.reachable ? "Startuje / nevysílá" : "Broadcaster neodpovídá"}
                      {onAir ? ` · ${l!.listeners} ${l!.listeners === 1 ? "posluchač" : l!.listeners >= 2 && l!.listeners <= 4 ? "posluchači" : "posluchačů"}` : ""}
                    </p>
                  </div>
                  {!s.current ? (
                    <button
                      type="button"
                      disabled={switching !== null}
                      onClick={() => void manage(s.id)}
                      className="shrink-0 rounded-full border border-[var(--line-strong)] px-3 py-1 text-xs font-semibold text-[var(--ink)] transition-colors hover:border-[var(--accent)] disabled:opacity-50"
                    >
                      {switching === s.id ? "Přepínám…" : "Spravovat"}
                    </button>
                  ) : null}
                </header>

                <p className="mt-3 truncate text-sm text-[var(--ink)]" title={l?.nowPlaying ? `${l.nowPlaying.artist} — ${l.nowPlaying.title}` : undefined}>
                  <span className="text-[var(--ink-faint)]">Právě hraje: </span>
                  {l?.nowPlaying ? `${l.nowPlaying.artist ? `${l.nowPlaying.artist} — ` : ""}${l.nowPlaying.title}` : "—"}
                </p>

                <dl className="mt-3 grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-lg bg-[var(--bg-panel)] px-3 py-2">
                    <dt className="text-[var(--ink-faint)]">Ve frontě</dt>
                    <dd className="font-[family-name:var(--font-mono)] text-base font-semibold tabular-nums text-[var(--ink)]">
                      {l?.reachable ? l.queueRemaining : "—"}
                    </dd>
                  </div>
                  <div className="rounded-lg bg-[var(--bg-panel)] px-3 py-2">
                    <dt className="text-[var(--ink-faint)]">V rotaci / v knihovně</dt>
                    <dd className="font-[family-name:var(--font-mono)] text-base font-semibold tabular-nums text-[var(--ink)]">
                      {s.rotation ?? "—"}
                      <span className="text-xs font-normal text-[var(--ink-faint)]"> / {data.libraryReady}</span>
                    </dd>
                  </div>
                </dl>

                <div className="mt-3">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-faint)]">Poslední upozornění</p>
                  {s.alerts.length ? (
                    <ul className="mt-1 space-y-1">
                      {s.alerts.slice(0, 3).map((a) => (
                        <li key={`${a.at}-${a.key}`} className="flex gap-2 text-xs text-[var(--ink-muted)]">
                          <span className="shrink-0 tabular-nums text-[var(--ink-faint)]">{ago(a.at)}</span>
                          <span className="min-w-0 break-words">{a.message}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-1 text-xs text-[var(--ink-faint)]">Žádná — v pořádku.</p>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
