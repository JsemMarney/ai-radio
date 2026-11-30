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
      <span className="min-w-0 truncate font-[family-name:var(--font-mono)] text-[11px] font-semibold uppercase tracking-wider text-[var(--ink)] sm:text-xs">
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
      className={`absolute z-50 mt-2 w-72 max-w-[calc(100vw-2rem)] overflow-hidden rounded-md border border-[var(--line-strong)] bg-[var(--bg-panel)] p-1.5 shadow-2xl ${
        variant === "player" ? "right-0" : "left-0"
      }`}
    >
      {stations.map((s) => {
        const active = s.id === current.id;
        const info = live?.[s.id];
        return (
          <li key={s.id} role="option" aria-selected={active}>
            <button
              type="button"
              onClick={() => void choose(s.id)}
              className={`flex w-full items-center gap-3 rounded-[4px] px-2 py-2 text-left transition-colors hover:bg-[var(--bg-mid)] focus-visible:bg-[var(--bg-mid)] focus-visible:outline-none ${
                active ? "bg-[var(--bg-mid)]" : ""
              }`}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={s.logoUrl} alt="" width={36} height={36} className="h-9 w-9 shrink-0 self-start rounded-md object-cover" />
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-1.5">
                  {info ? (
                    <span
                      role="img"
                      aria-label={info.onAir ? "Vysílá" : "Nevysílá"}
                      title={info.onAir ? "Vysílá" : "Nevysílá"}
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ background: info.onAir ? "var(--ok)" : "var(--ink-faint)" }}
                    />
                  ) : null}
                  <span className="truncate text-sm font-bold text-[var(--ink)]">{s.name}</span>
                </span>
                <span className="block truncate text-xs text-[var(--ink-muted)]">{s.genre || s.tagline}</span>
                {info?.onAir && info.nowPlaying ? (
                  <span className="mt-0.5 block truncate text-[11px] text-[var(--ink-muted)]" title={`${info.nowPlaying.artist} — ${info.nowPlaying.title}`}>
                    <span className="text-[var(--ink-faint)]">právě hraje: </span>
                    {info.nowPlaying.artist ? `${info.nowPlaying.artist} — ` : ""}
                    {info.nowPlaying.title}
                  </span>
                ) : info && !info.onAir ? (
                  <span className="mt-0.5 block truncate text-[11px] text-[var(--ink-faint)]">teď nevysílá</span>
                ) : null}
                {info?.onAir ? (
                  <span className="block text-[11px] text-[var(--ink-faint)]">{listenersLabel(info.listeners)}</span>
                ) : null}
              </span>
              {active ? (
                <span
                  aria-label="Právě vybráno"
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ background: s.accent }}
                />
              ) : null}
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
