import type { MetadataRoute } from "next";
import { getSiteOrigin } from "@/lib/station-metadata";
import { defaultStation, isMultiStation, listStations } from "@/lib/stations";

// Závisí na hlavičkách (veřejná adresa) a na stanicích — nikdy ne staticky při buildu.
export const dynamic = "force-dynamic";

/** Veřejné stránky: přehrávač (každá stanice zvlášť při >1 stanici) a právní texty. Nikdy studio ani /api. */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const origin = await getSiteOrigin();
  const urls = [`${origin}/player`];
  if (isMultiStation()) {
    const def = defaultStation().id;
    for (const s of listStations()) if (s.id !== def) urls.push(`${origin}/player?station=${encodeURIComponent(s.id)}`);
  }
  urls.push(`${origin}/privacy`, `${origin}/terms`);
  return urls.map((url) => ({ url }));
}
