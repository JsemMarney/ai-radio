"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useVisiblePoll } from "@/lib/use-visible-poll";
import { isAnyAudioPlaying, switchStation } from "@/lib/station-client";
import type { PublicStation } from "@/lib/types";

type LiveInfo = { onAir: boolean; listeners: number; nowPlaying: { artist: string; title: string } | null };

/** Živá data (co hraje, posluchači) se načítají jen při otevřené nabídce, nejvýš 1× za 15 s. */
const LIVE_MIN_INTERVAL_MS = 15_000;

function listenersLabel(n: number): string {
  if (n === 1) return "1 posluchač";
  if (n >= 2 && n <= 4) return `${n} posluchači`;
  return `${n} posluchačů`;
}

/**
 * Přepínač stanic (jen když je stanic víc — jinak se nevykreslí).
 * Rozbalovací nabídka s logem, názvem a žánrem; u každé stanice tečka „vysílá / nevysílá“,
 * „právě hraje: Interpret — Název“ a počet posluchačů (GET /api/stations?live=1).
 * Přepnutí uloží cookie a načte stránku znovu pro novou stanici; když posluchač právě
 * poslouchal, nová stanice rovnou pokračuje (jinak tlačítko „Poslouchat živě“ — Safari / iOS).
 *
 *   variant="player" — tlačítko s logem a názvem v hlavičce přehrávače
 *   variant="studio" — „Spravuju stanici: …“ v hlavičce studia
 */
export function StationSwitcher({
  stations,
  variant = "player",
}: {
  stations: PublicStation[];
  variant?: "player" | "studio";
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [live, setLive] = useState<Record<string, LiveInfo> | null>(null);
  const lastLiveAt = useRef(0);
  const root = useRef<HTMLDivElement>(null);

  const loadLive = useCallback(async () => {
    if (Date.now() - lastLiveAt.current < LIVE_MIN_INTERVAL_MS) return;
    lastLiveAt.current = Date.now();
    try {
      const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(6_000) : undefined;
      const res = await fetch("/api/stations?live=1", { cache: "no-store", signal });
      if (!res.ok) return;
      const data = (await res.json()) as { live?: Record<string, LiveInfo> };
      if (data.live && typeof data.live === "object") setLive(data.live);
    } catch {
      // bez živých dat — nabídka funguje dál
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useVisiblePoll(loadLive, LIVE_MIN_INTERVAL_MS, { enabled: open });

  if (stations.length < 2) return null;
  const current = stations.find((s) => s.current) ?? stations[0]!;

  const choose = async (id: string) => {
    if (busy) return;
    if (id === current.id) {
      setOpen(false);
      return;
    }
    // Zjistit hned při kliknutí (switchStation pak přehrávání zastaví).
    const resume = isAnyAudioPlaying();
    setBusy(true);
    setFailed(false);
    const ok = await switchStation(id, { resume, defaultId: stations[0]?.id });
    if (!ok) {
      setBusy(false);
      setFailed(true);
    }
  };

  const button = (
    <button
      type="button"
      onClick={() => setOpen((v) => !v)}
      disabled={busy}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-label={variant === "studio" ? "Spravovaná stanice" : "Přepnout stanici"}
      title={failed ? "Přepnutí se nepovedlo — zkus to znovu" : current.genre || current.name}
      className={`flex max-w-[11rem] items-center gap-2 rounded-[4px] border bg-[var(--bg-mid)] py-1 pl-1.5 pr-2 text-left outline-none transition-colors hover:border-[var(--accent)] focus-visible:border-[var(--accent)] disabled:opacity-60 sm:max-w-[14rem] ${
        failed ? "border-[var(--danger)]" : "border-[var(--line-strong)]"
      }`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={current.logoUrl} alt="" width={20} height={20} className="h-5 w-5 shrink-0 rounded-[4px] object-cover" />
      <span className="min-w-0 truncate font-[family-name:var(--font-sans)] text-xs font-semibold text-[var(--ink)] sm:text-sm">
        {busy ? "Přepínám…" : current.name}
      </span>
      <svg
        aria-hidden
        viewBox="0 0 12 12"
        className={`h-3 w-3 shrink-0 text-[var(--ink-muted)] transition-transform ${open ? "rotate-180" : ""}`}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M2.5 4.5 6 8l3.5-3.5" />
      </svg>
    </button>
  );

  const menu = open ? (
    <ul
      role="listbox"
      aria-label="Stanice"
      className={`absolute z-50 mt-2 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg font-[family-name:var(--font-sans)] border border-[var(--line-strong)] bg-[var(--bg-panel)] p-1.5 shadow-2xl ${
        variant === "player" ? "right-0" : "left-0"
      }`}
    >
      <li aria-hidden className="px-2.5 pb-1.5 pt-1 text-xs text-[var(--ink-faint)]">
        Přepnout stanici
      </li>
      {stations.map((s) => {
        const active = s.id === current.id;
        const info = live?.[s.id];
        const playing = info?.onAir && info.nowPlaying ? `${info.nowPlaying.artist ? `${info.nowPlaying.artist} — ` : ""}${info.nowPlaying.title}` : null;
        return (
          <li key={s.id} role="option" aria-selected={active}>
            <button
              type="button"
              onClick={() => void choose(s.id)}
              style={active ? { boxShadow: `inset 3px 0 0 ${s.accent}` } : undefined}
              className={`flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-mid)] focus-visible:bg-[var(--bg-mid)] focus-visible:outline-none ${
                active ? "bg-[var(--bg-mid)]" : ""
              }`}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={s.logoUrl} alt="" width={40} height={40} className="h-10 w-10 shrink-0 rounded-lg object-cover" />
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate text-sm font-semibold text-[var(--ink)]">{s.name}</span>
                  <span className="shrink-0 truncate text-xs text-[var(--ink-faint)]">{s.genre || s.tagline}</span>
                </span>
                <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-[var(--ink-muted)]">
                  {info ? (
                    <span
                      role="img"
                      aria-label={info.onAir ? "Vysílá" : "Nevysílá"}
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ background: info.onAir ? "var(--ok)" : "var(--ink-faint)" }}
                    />
                  ) : null}
                  {playing ? (
                    <span className="truncate" title={playing}>{playing}</span>
                  ) : info && !info.onAir ? (
                    <span className="truncate text-[var(--ink-faint)]">teď nevysílá</span>
                  ) : (
                    <span className="truncate text-[var(--ink-faint)]">načítám…</span>
                  )}
                </span>
              </span>
              <span className="flex shrink-0 flex-col items-end gap-1 text-[11px] tabular-nums text-[var(--ink-faint)]">
                {active ? (
                  <svg aria-label="Právě vybráno" viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke={s.accent} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
                  </svg>
                ) : null}
                {info?.onAir ? (
                  <span className="flex items-center gap-1" title={listenersLabel(info.listeners)}>
                    <svg aria-hidden viewBox="0 0 16 16" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="8" cy="5.5" r="2.5" />
                      <path d="M3 13c.6-2.4 2.6-3.5 5-3.5s4.4 1.1 5 3.5" />
                    </svg>
                    {info.listeners}
                  </span>
                ) : null}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  ) : null;

  const wrapper = (
    <div ref={root} className="relative min-w-0">
      {button}
      {menu}
    </div>
  );

  if (variant === "studio") {
    return (
      <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--ink-muted)]">
        <span className="hidden whitespace-nowrap md:inline">Spravuju stanici:</span>
        {wrapper}
      </div>
    );
  }
  return wrapper;
}
