import type { NextConfig } from "next";
import { readFileSync } from "node:fs";
import path from "node:path";

/** Víc stanic (config/stations.json s >1 stanicí): stránky závisí na cookie `station`. */
function multiStation(): boolean {
  try {
    const raw = JSON.parse(readFileSync(path.join(process.cwd(), process.env.STATIONS_FILE ?? "config/stations.json"), "utf8"));
    const list = Array.isArray(raw) ? raw : raw?.stations;
    return Array.isArray(list) && list.length > 1;
  } catch {
    return false;
  }
}

// /embed se smí vkládat do cizích iframe → X-Frame-Options tam nedáváme (řídí to CSP frame-ancestors v proxy.ts).
const frameHeader = {
  key: "X-Frame-Options",
  value: process.env.NODE_ENV === "production" ? "DENY" : "SAMEORIGIN",
};
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(self), geolocation=(), payment=(), usb=()",
  },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  ...(process.env.NODE_ENV === "production"
    ? [
        {
          key: "Strict-Transport-Security",
          value: "max-age=31536000; includeSubDomains",
        },
      ]
    : []),
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  experimental: {
    // proxy.ts běží i pro /api → Next si tělo každého požadavku drží v paměti (výchozí strop 10 MB).
    // Největší legitimní tělo je hlasovka (max. 3 MB, base64 ≈ 4 MB) — víc nepotřebujeme.
    proxyClientMaxBodySize: "6mb",
  },
  // Odkazy s příponou — některé FiveM skripty (xsound, boombox…) berou jen URL končící .mp3 / .aac.
  async rewrites() {
    return [
      { source: "/radio.mp3", destination: "/api/radio/stream" },
      // Hezčí název souboru — FiveM přehrávače ukazují jméno z URL (např. „Miss-Radio.mp3“).
      { source: "/Miss-Radio.mp3", destination: "/api/radio/stream" },
      { source: "/radio.aac", destination: "/api/radio/stream?format=aac" },
      { source: "/radio-lo.aac", destination: "/api/radio/stream?format=lo" },
    ];
  },
  async headers() {
    // Ikony a logo z public/ nemají hash v názvu (nejdou „immutable“) — den v cache + tichá
    // obnova stačí; jinak je Next posílá s max-age=0 a prohlížeč se ptá při každém načtení.
    const assetCache = [
      { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" },
    ];
    const immutableAsset = [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }];
    return [
      // Všechno kromě /embed: bez vložení do cizích rámů.
      { source: "/((?!embed$|embed/).*)", headers: [frameHeader, ...securityHeaders] },
      { source: "/embed/:path*", headers: securityHeaders },
      { source: "/icons/:path*", headers: assetCache },
      { source: "/brand/:path*", headers: assetCache },
      { source: "/:file(favicon\\.ico|apple-touch-icon\\.png|apple-touch-icon-precomposed\\.png)", headers: assetCache },
      // Adresa s ?v= (logo stanice: čas změny souboru, ikony: ruční verze) se při změně obsahu mění → immutable.
      { source: "/icons/:path*", has: [{ type: "query", key: "v" }], headers: immutableAsset },
      { source: "/brand/:path*", has: [{ type: "query", key: "v" }], headers: immutableAsset },
      // Víc stanic: HTML i API se liší podle cookie stanice → sdílené cache je nesmí míchat.
      ...(multiStation()
        ? [{ source: "/((?!_next/|icons/|brand/).*)", headers: [{ key: "Vary", value: "Cookie" }] }]
        : []),
    ];
  },
};

export default nextConfig;
