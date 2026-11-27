"use client";

import { useEffect, useRef } from "react";

/** Čistá logika: smí se právě teď zavolat poll? (testovatelné bez DOM) */
export function shouldPoll(s: { enabled: boolean; hidden: boolean; inFlight: boolean }): boolean {
  return s.enabled && !s.hidden && !s.inFlight;
}

/** Čistá logika: má se při změně viditelnosti hned zavolat poll? */
export function shouldPollOnVisible(s: { enabled: boolean; hidden: boolean; inFlight: boolean }): boolean {
  return shouldPoll(s);
}

export type VisiblePollOptions = {
  /** Zavolat hned po připojení (default true). */
  immediate?: boolean;
  /** Vypnutí pollingu (default true). */
  enabled?: boolean;
  /** Změna hodnoty restartuje polling (a při `immediate` hned zavolá). */
  resetKey?: unknown;
};

/**
 * Polling, který stojí na skryté záložce. Při návratu viditelnosti zavolá hned
 * a obnoví interval. Bez překrývajících se volání, fn je držená přes ref.
 */
export function useVisiblePoll(
  fn: () => void | Promise<unknown>,
  intervalMs: number,
  opts: VisiblePollOptions = {},
): void {
  const { immediate = true, enabled = true, resetKey } = opts;
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const isHidden = () => typeof document !== "undefined" && document.hidden;

    const run = () => {
      if (cancelled || !shouldPoll({ enabled, hidden: isHidden(), inFlight })) return;
      inFlight = true;
      let p: void | Promise<unknown>;
      try {
        p = fnRef.current();
      } catch {
        inFlight = false;
        return;
      }
      Promise.resolve(p)
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const start = () => {
      stop();
      timer = setInterval(run, intervalMs);
    };
    const onVis = () => {
      if (isHidden()) {
        stop();
        return;
      }
      if (shouldPollOnVisible({ enabled, hidden: false, inFlight })) run();
      start();
    };

    // Odložený první tick (stejně jako dřívější setTimeout 0) – žádný setState synchronně v efektu.
    const first = immediate ? setTimeout(run, 0) : null;
    if (!isHidden()) start();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      if (first) clearTimeout(first);
      stop();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [intervalMs, enabled, immediate, resetKey]);
}
