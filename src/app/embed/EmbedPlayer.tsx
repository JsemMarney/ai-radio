"use client";

import { Cover } from "@/components/player/BroadcastUi";
import { useRadio } from "@/components/RadioProvider";

/** Kompaktní mini přehrávač „Právě hraje“ pro vložení do iframe (výška ~120 px, bez záložek). */
export function EmbedPlayer({ stationName, playerHref = "/player" }: { stationName: string; playerHref?: string }) {
  const { nowPlaying, playing, toggle, connection, stationOnline } = useRadio();
  const busy = playing && (connection === "connecting" || connection === "reconnecting");
  return (
    <div className="embed-root flex h-[120px] w-full items-center gap-3 overflow-hidden border border-[var(--line)] bg-[var(--bg-panel)] px-3 text-[var(--ink)]">
      <Cover src={nowPlaying?.thumbnail} size="md" priority className="rounded-md" />
      <div className="min-w-0 flex-1">
        <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--accent-soft)]">
          Právě hraje · {stationName}
        </p>
        <p className="truncate text-base font-bold leading-tight">
          {nowPlaying?.title ?? (stationOnline ? "…" : "Stanice je offline")}
        </p>
        <p className="truncate text-sm text-[var(--ink-muted)]">{nowPlaying?.artist ?? ""}</p>
        {/* Odkaz otevírá celou stránku mimo iframe. */}
        <a
          href={playerHref}
          target="_blank"
          rel="noopener"
          className="mt-1 inline-block text-xs text-[var(--accent-soft)] underline underline-offset-2"
        >
          Poslouchat na {stationName}
        </a>
      </div>
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? "Zastavit" : "Přehrát"}
        className="btn-glow flex h-12 w-12 shrink-0 items-center justify-center rounded-full text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
      >
        {busy ? (
          <span className="h-5 w-5 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden />
        ) : playing ? (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <rect x="6" y="6" width="12" height="12" rx="1" />
          </svg>
        ) : (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M8 5.5v13l11-6.5L8 5.5z" />
          </svg>
        )}
      </button>
    </div>
  );
}
