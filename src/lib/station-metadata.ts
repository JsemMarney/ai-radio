import { existsSync } from "node:fs";
import path from "node:path";
import type { Metadata } from "next";
import { headers } from "next/headers";
import type { StationConfig } from "@/lib/station-config";
import { isDefaultStation, isMultiStation } from "@/lib/stations";

/**
 * Veřejná adresa webu pro metadata (OG obrázky, canonical, sitemap): env NEXT_PUBLIC_SITE_URL /
 * SITE_URL, jinak hlavičky x-forwarded-host / host (proxy), jinak localhost.
 */
export async function getSiteOrigin(): Promise<string> {
  const env = (process.env.NEXT_PUBLIC_SITE_URL ?? process.env.SITE_URL ?? "").trim().replace(/\/+$/, "");
  if (/^https?:\/\/[^/\s]+$/i.test(env)) return env;
  const h = await headers();
  const host = (h.get("x-forwarded-host") ?? h.get("host") ?? "").split(",")[0]!.trim();
  if (/^[a-z0-9.-]+(:\d+)?$/i.test(host)) {
    const local = /^(localhost|127\.|\[)/i.test(host);
    const proto = (h.get("x-forwarded-proto") ?? "").split(",")[0]!.trim();
    return `${proto === "http" || proto === "https" ? proto : local ? "http" : "https"}://${host}`;
  }
  return "http://localhost:3000";
}

/** Cesta s předponou stanice u ne-výchozí stanice (víc stanic: /barz/player); výchozí stanice = čistá cesta. */
export function stationPath(pathname: string, stationId: string): string {
  return isMultiStation() && !isDefaultStation(stationId) ? `/${encodeURIComponent(stationId)}${pathname}` : pathname;
}

/** OG obrázek 1200×630: public/brand/<id>/og.png (miss: public/brand/og.png), jinak výchozí. */
export function stationOgImage(stationId: string): string {
  if (isDefaultStation(stationId)) return "/brand/og.png";
  const rel = `/brand/${stationId}/og.png`;
  return existsSync(path.join(process.cwd(), "public", ...rel.split("/").filter(Boolean))) ? rel : "/brand/og.png";
}

/** Společná část metadat pro sdílení: OG + Twitter karta + canonical (per stanice, z ?station=). */
export function stationShareMetadata(
  station: StationConfig,
  opts: { pathname: string; title?: string; description?: string },
): Metadata {
  const url = stationPath(opts.pathname, station.id);
  const description = opts.description ?? station.description;
  const image = { url: stationOgImage(station.id), width: 1200, height: 630, alt: `${station.name} — ${station.tagline}` };
  return {
    alternates: { canonical: url },
    openGraph: { title: station.name, description, url, siteName: station.name, type: "website", locale: "cs_CZ", images: [image] },
    twitter: { card: "summary_large_image", title: station.name, description, images: [image.url] },
  };
}
