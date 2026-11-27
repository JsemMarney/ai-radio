"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRadio } from "@/components/RadioProvider";

const OPTIONS = [15, 30, 45, 60, 90] as const;
/** Jak dlouho se na konci časovače ztišuje hlasitost. */
const FADE_MS = 20_000;
const TICK_MS = 250;

/** Čas z hodin zvlášť, aby se `Date.now()` nevolalo přímo v těle komponenty (react-hooks/purity). */
const wallClock = () => Date.now();

function fmt(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

/** Časovač vypnutí: po uplynutí zvolené doby 20 s ztišuje a pak zastaví přehrávání. Stav jen v paměti. */
export function SleepTimer() {
  const { playing, volume, setVolumeTransient, toggle } = useRadio();
  const [open, setOpen] = useState(false);
  const [endAt, setEndAt] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Menu je ve vlastní vrstvě nad stránkou (karta přehrávače ořezává přesahy), poloha podle tlačítka.
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const fadeFrom = useRef<number | null>(null);

  // Aktuální hodnoty pro interval, aby se při změně hlasitosti neresetoval.
  const live = useRef({ playing, volume, setVolumeTransient, toggle });
  useEffect(() => {
    live.current = { playing, volume, setVolumeTransient, toggle };
  });

  const restoreVolume = useCallback(() => {
    if (fadeFrom.current !== null) {
      // Fade nic neukládá; stačí vrátit gain na původní hodnotu.
      live.current.setVolumeTransient(fadeFrom.current);
      fadeFrom.current = null;
    }
  }, []);

  const cancel = useCallback(() => {
    restoreVolume();
    setEndAt(null);
    setOpen(false);
  }, [restoreVolume]);

  const start = (minutes: number) => {
    restoreVolume();
    const t = wallClock();
    setNow(t);
    setEndAt(t + minutes * 60_000);
    setOpen(false);
  };

  useEffect(() => {
    if (endAt === null) return;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      const left = endAt - t;
      if (left > 0) return;
      const l = live.current;
      if (fadeFrom.current === null) fadeFrom.current = l.volume;
      const orig = fadeFrom.current;
      const progress = Math.min(1, -left / FADE_MS);
      if (progress < 1) {
        l.setVolumeTransient(orig * (1 - progress));
        return;
      }
      clearInterval(timer);
      if (l.playing) l.toggle();
      // Po zastavení vrátit hlasitost, ať další spuštění nehraje potichu.
      l.setVolumeTransient(orig);
      fadeFrom.current = null;
      setEndAt(null);
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [endAt]);

  // Při odchodu ze stránky vrátit hlasitost, pokud se zrovna ztišovalo.
  useEffect(() => {
    const onHide = () => restoreVolume();
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      restoreVolume();
    };
  }, [restoreVolume]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!rootRef.current?.contains(t) && !menuRef.current?.contains(t)) setOpen(false);
    };
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);

  const left = endAt === null ? null : endAt - now;
  const fading = left !== null && left <= 0;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={(e) => {
          if (!open) {
            const r = e.currentTarget.getBoundingClientRect();
            const below = window.innerHeight - r.bottom;
            // Dost místa dole → menu pod tlačítkem, jinak nad ním.
            setPos(
              below >= 280 || below >= r.top
                ? { left: Math.min(r.left, window.innerWidth - 190), top: r.bottom + 8 }
                : { left: Math.min(r.left, window.innerWidth - 190), bottom: window.innerHeight - r.top + 8 },
            );
          }
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={
          left === null
            ? "Časovač vypnutí"
            : fading
              ? "Časovač vypnutí: ztišuji"
              : `Časovač vypnutí, zbývá ${fmt(left)}`
        }
        className={`flex items-center gap-2 rounded-md border px-3 py-2 text-xs font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
          left !== null
            ? "border-[var(--accent)] text-[var(--accent-soft)]"
            : "border-[var(--line-strong)] text-[var(--ink-muted)] hover:text-[var(--ink)]"
        }`}
      >
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          className="h-4 w-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="13" r="8" />
          <path d="M12 9v4l2.5 2M9 2h6" />
        </svg>
        <span className="tabular-nums">
          {left === null ? "Časovač" : fading ? "Ztišuji…" : fmt(left)}
        </span>
      </button>
      {open && pos
        ? createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label="Časovač vypnutí"
          style={{ position: "fixed", left: pos.left, top: pos.top, bottom: pos.bottom }}
          className="z-50 min-w-44 rounded-md border border-[var(--line-strong)] bg-[var(--bg-deep)] py-1 shadow-lg"
        >
          {OPTIONS.map((m) => (
            <button
              key={m}
              type="button"
              role="menuitem"
              onClick={() => start(m)}
              className="block w-full px-4 py-2 text-left text-sm text-[var(--ink)] transition-colors hover:bg-white/5 focus-visible:bg-white/10 focus-visible:outline-none"
            >
              Vypnout za {m} min
            </button>
          ))}
          {left !== null ? (
            <button
              type="button"
              role="menuitem"
              onClick={cancel}
              className="block w-full border-t border-[var(--line)] px-4 py-2 text-left text-sm text-[var(--danger)] transition-colors hover:bg-white/5 focus-visible:bg-white/10 focus-visible:outline-none"
            >
              Vypnout časovač
            </button>
          ) : null}
        </div>,
            document.body,
          )
        : null}
    </div>
  );
}
