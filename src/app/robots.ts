import type { MetadataRoute } from "next";
import { getSiteOrigin } from "@/lib/station-metadata";

export const dynamic = "force-dynamic";

/** Studio, API a vývojové stránky do vyhledávačů nepatří (navíc X-Robots-Tag: noindex v proxy). */
export default async function robots(): Promise<MetadataRoute.Robots> {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/studio", "/api/", "/dev/"],
    },
    sitemap: `${await getSiteOrigin()}/sitemap.xml`,
  };
}
