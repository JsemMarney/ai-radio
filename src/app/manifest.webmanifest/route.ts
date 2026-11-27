import type { MetadataRoute } from "next";
import { getStationConfig, stationIcons } from "@/lib/station-config";
import { currentStationId, isDefaultStation, withStation } from "@/lib/stations";

export const dynamic = "force-dynamic";

/**
 * PWA — rádio jde přidat na plochu telefonu a běží jako aplikace.
 * Route handler místo app/manifest.ts: prohlížeč manifest stahuje bez cookies, proto ho layout
 * u jiné než výchozí stanice odkazuje s ?station=<id>. Výchozí stanice = stejný obsah i adresa.
 */
function manifestFor(stationId: string): MetadataRoute.Manifest {
  const station = getStationConfig(stationId);
  if (!isDefaultStation(station.id)) {
    const q = `?station=${encodeURIComponent(station.id)}`;
    const icons = stationIcons(station.id);
    return {
      name: station.name,
      short_name: station.shortName,
      description: station.description,
      id: `/player${q}`,
      start_url: `/player${q}`,
      scope: "/",
      display: "standalone",
      orientation: "portrait",
      background_color: station.colorBg,
      theme_color: station.colorBg,
      lang: "cs",
      categories: ["music", "entertainment"],
      icons: [
        ...(icons.icon192 ? [{ src: icons.icon192, sizes: "192x192", type: "image/png", purpose: "any" as const }] : []),
        ...(icons.icon512 ? [{ src: icons.icon512, sizes: "512x512", type: "image/png", purpose: "any" as const }] : []),
        ...(icons.maskable512 ? [{ src: icons.maskable512, sizes: "512x512", type: "image/png", purpose: "maskable" as const }] : []),
        { src: station.logoUrl, sizes: "any", type: "image/svg+xml", purpose: "any" },
      ],
    };
  }
  return {
    name: station.name,
    short_name: station.name,
    description: station.tagline,
    id: "/player",
    start_url: "/player",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: station.colorBg,
    theme_color: station.colorBg,
    lang: "cs",
    categories: ["music", "entertainment"],
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}

async function handleGET() {
  return new Response(JSON.stringify(manifestFor(currentStationId())), {
    headers: {
      "Content-Type": "application/manifest+json; charset=utf-8",
      "Cache-Control": "public, max-age=0, must-revalidate",
    },
  });
}

export const GET = withStation(handleGET);
