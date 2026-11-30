"use client";

import { useEffect, useRef, useState } from "react";
import { Cover } from "./BroadcastUi";
import { COVER_LG_SIZES, COVER_LG_WIDTHS, coverSrcSetWidths, coverUrl } from "@/lib/cover-url";

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Velký obal: při změně skladby se otočí o 360° (kolem svislé osy).
 * Zadní strana nese nový obal hned od začátku, přední se vymění v půlce otáčky (když není vidět).
 * Nový obal se nejdřív přednačte, takže se nic neprobliká.
 */
export function FlipCover({ src, className = "" }: { src: string; className?: string }) {
  // Dvě strany karty. Viditelná se nikdy nemění — nový obal jde na skrytou stranu a karta se otočí o 180°.
  const [faces, setFaces] = useState<[string, string]>([src, src]);
  const [flipped, setFlipped] = useState(false);
  const shown = useRef(src);
  const seq = useRef(0);

  useEffect(() => {
    const my = ++seq.current; // každá změna zneplatní čekající výměnu
    if (src === shown.current) return;
    let done = false;
    const apply = () => {
      if (done || seq.current !== my) return;
      done = true;
      shown.current = src;
      if (reducedMotion() || document.visibilityState === "hidden") {
        setFaces((f) => (flipped ? [f[0], src] : [src, f[1]]));
        return;
      }
      setFaces((f) => (flipped ? [src, f[1]] : [f[0], src]));
      setFlipped((v) => !v);
    };
    const img = new Image();
    img.onload = apply;
    img.onerror = apply;
    // Přednačíst přesně tu variantu, kterou pak vybere <Cover> (srcset + sizes), jinak by se po otočení
    // stahovala jiná šířka (např. 640 na retině) a obal by naskočil se zpožděním.
    const set = coverSrcSetWidths(src, COVER_LG_WIDTHS);
    if (set) {
      img.sizes = COVER_LG_SIZES;
      img.srcset = set;
    }
    img.src = coverUrl(src, 320);
    // Záložní logo se po skutečném obalu neukazuje hned — přechodně chybějící data by obal zbytečně přetočila.
    // Logo kterékoli stanice (/brand/logo.svg, /brand/<id>/logo.svg).
    const isLogo = (u: string) => /^\/brand\/(?:[a-z0-9-]+\/)?logo[\w-]*\.svg/.test(u);
    const toLogo = isLogo(src) && !isLogo(shown.current);
    const guard = window.setTimeout(apply, 2500);
    if (toLogo) {
      img.onload = null;
      img.onerror = null;
      window.clearTimeout(guard);
      const late = window.setTimeout(apply, 4000);
      return () => window.clearTimeout(late);
    }
    return () => window.clearTimeout(guard);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  return (
    <div className={`cover-flip-stage ${className}`}>
      <div className={`cover-flip ${flipped ? "cover-flip-on" : ""}`}>
        <div className="cover-flip-face">
          <Cover src={faces[0]} size="lg" priority className="w-full rounded-xl" />
        </div>
        <div className="cover-flip-face cover-flip-back">
          <Cover src={faces[1]} size="lg" className="w-full rounded-xl" />
        </div>
      </div>
    </div>
  );
}

/** Název a interpret: při změně krátce zmizí (rozmazání + posun), vymění se a vyjedou zpět. */
export function TrackText({ title, line }: { title: string; line: string | null }) {
  const [shown, setShown] = useState({ title, line });
  // Čekající výměna = zobrazený text se liší od nového; dokud trvá, text je „odjetý“ (třída -out).
  const pending = shown.title !== title || shown.line !== line;

  useEffect(() => {
    if (!pending) return;
    // Bez animace (omezený pohyb / skrytá karta) se vymění hned v dalším tiku.
    const delay = reducedMotion() || document.visibilityState === "hidden" ? 0 : 380;
    const t = window.setTimeout(() => setShown({ title, line }), delay);
    return () => window.clearTimeout(t);
  }, [pending, title, line]);

  return (
    <div className={`track-text ${pending ? "track-text-out" : ""}`}>
      <h1
        className={`mt-1 line-clamp-3 font-semibold leading-[1.1] tracking-tight text-[var(--ink)] sm:mt-3 ${
          shown.title.length > 34 ? "text-lg sm:text-3xl" : "text-xl sm:text-4xl"
        }`}
      >
        {shown.title}
      </h1>
      {shown.line ? (
        <p className="track-text-line mt-0.5 truncate text-sm font-medium text-[var(--ink)]/85 sm:mt-1 sm:text-lg">
          {shown.line}
        </p>
      ) : null}
    </div>
  );
}
