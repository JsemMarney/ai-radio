/**
 * Obaly skladeb přes vlastní proxy `/api/cover` — malé WebP místo 640px JPEG ze Spotify.
 * Sdílené klientem i serverem (žádné Node importy).
 */

/** Povolené šířky (px). Jiné hodnoty proxy odmítne — drží to cache malou a URL stabilní. */
export const COVER_WIDTHS = [64, 96, 160, 320, 640] as const;
export type CoverWidth = (typeof COVER_WIDTHS)[number];

/** Hosty, ze kterých proxy obaly stahuje (jen https). */
export const COVER_HOSTS: ReadonlySet<string> = new Set([
  "i.scdn.co",
  "mosaic.scdn.co",
  "image-cdn-ak.spotifycdn.com",
  "image-cdn-fa.spotifycdn.com",
  "i.ytimg.com",
  "i1.ytimg.com",
  "i2.ytimg.com",
  "i3.ytimg.com",
  "i4.ytimg.com",
  "i9.ytimg.com",
]);

/** Nejbližší povolená šířka ≥ w (nebo největší). */
export function snapCoverWidth(w: number): CoverWidth {
  for (const allowed of COVER_WIDTHS) if (w <= allowed) return allowed;
  return COVER_WIDTHS[COVER_WIDTHS.length - 1];
}

/** Lze obal poslat přes proxy? (absolutní https URL z povoleného hostu) */
export function isProxyableCover(src: string): boolean {
  if (!src.startsWith("https://")) return false;
  try {
    const u = new URL(src);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && COVER_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * URL obalu v dané šířce. data:, blob:, relativní/lokální URL (logo) a cizí hosty vrací beze změny.
 */
export function coverUrl(src: string, w: number): string;
export function coverUrl(src: string | null | undefined, w: number): string | null;
export function coverUrl(src: string | null | undefined, w: number): string | null {
  if (!src) return null;
  if (!isProxyableCover(src)) return src;
  return `/api/cover?u=${encodeURIComponent(src)}&w=${snapCoverWidth(w)}`;
}

/** `srcSet` s hustotami (1x/2x/3x) pro pevnou velikost v CSS px. */
export function coverSrcSetDensity(src: string, cssPx: number): string | undefined {
  if (!isProxyableCover(src)) return undefined;
  const seen = new Set<number>();
  const parts: string[] = [];
  for (const d of [1, 2, 3]) {
    const w = snapCoverWidth(cssPx * d);
    if (seen.has(w)) continue;
    seen.add(w);
    parts.push(`${coverUrl(src, w)} ${d}x`);
  }
  return parts.join(", ");
}

/** Velký obal (hlavní karta přehrávače): šířky v srcSet a `sizes` podle gridu v NowPlaying
 *  (mobil 6.5rem, sm 15rem, lg 18rem). Sdílí to Cover i předběžné načtení v RadioProvideru. */
export const COVER_LG_WIDTHS: readonly CoverWidth[] = [160, 320, 640];
export const COVER_LG_SIZES = "(min-width: 1024px) 288px, (min-width: 640px) 240px, 104px";

/** `srcSet` s šířkami (w deskriptory) pro obal s proměnnou velikostí + `sizes`. */
export function coverSrcSetWidths(src: string, widths: readonly CoverWidth[]): string | undefined {
  if (!isProxyableCover(src)) return undefined;
  return widths.map((w) => `${coverUrl(src, w)} ${w}w`).join(", ");
}
