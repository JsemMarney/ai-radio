import { brokerJsonCached } from "@/lib/radio-broker";
import { getStationConfig } from "@/lib/station-config";
import type { RadioNowPlaying } from "@/lib/types";
import { stationVary, withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FALLBACK_ORIGIN = "https://radio.filmos.vip";
const CACHE = "public, max-age=30";

/**
 * Veřejná adresa webu: z env (NEXT_PUBLIC_SITE_URL / SITE_URL), ať ji neovlivní hlavička
 * klienta. Jen když env chybí, použije se Host (s Vary), jinak záložní adresa.
 */
function siteOrigin(request: Request): string {
  const env = (process.env.NEXT_PUBLIC_SITE_URL ?? process.env.SITE_URL ?? "").trim();
  if (/^https?:\/\/[^/\s]+$/i.test(env.replace(/\/+$/, ""))) return env.replace(/\/+$/, "");
  const host = (request.headers.get("host") ?? "").split(",")[0]!.trim();
  return /^[a-z0-9.-]+(:\d+)?$/i.test(host) && !/^(localhost|127\.|10\.|192\.168\.|\[)/i.test(host)
    ? `https://${host}`
    : FALLBACK_ORIGIN;
}

function esc(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

type Entry = { title: string; artist: string; playedAt: string | null; uuid: string; now: boolean; durationSec: number | null };

function toEntry(t: RadioNowPlaying, now: boolean): Entry {
  const ms = Date.parse(t.startedAt ?? "");
  return {
    title: String(t.title ?? ""),
    artist: String(t.artist ?? ""),
    playedAt: Number.isFinite(ms) ? new Date(ms).toISOString() : null,
    uuid: String(t.uuid ?? ""),
    now,
    durationSec: typeof t.durationSec === "number" ? Math.round(t.durationSec) : null,
  };
}

const label = (e: Entry) => (e.artist ? `${e.artist} – ${e.title}` : e.title);

async function handleGET(request: Request) {
  const url = new URL(request.url);
  const format = (url.searchParams.get("format") ?? "rss").toLowerCase();
  const origin = siteOrigin(request);
  const station = getStationConfig();

  let nowPlaying: RadioNowPlaying | null = null;
  let recent: RadioNowPlaying[] = [];
  // Sdílený stav stanice (stejný klíč jako /api/radio/status); null = broker nedostupný → prázdný feed.
  const data = await brokerJsonCached<{ nowPlaying?: RadioNowPlaying | null; recentlyPlayed?: RadioNowPlaying[] }>("/status", 2_000);
  if (data) {
    nowPlaying = data.nowPlaying ?? null;
    recent = Array.isArray(data.recentlyPlayed) ? data.recentlyPlayed : [];
  }

  const entries: Entry[] = [
    ...(nowPlaying ? [toEntry(nowPlaying, true)] : []),
    ...recent.filter((t) => t.uuid !== nowPlaying?.uuid).map((t) => toEntry(t, false)),
  ];
  const headers = { "Cache-Control": CACHE, "Access-Control-Allow-Origin": "*", Vary: stationVary("Host, X-Forwarded-Host") };

  if (format === "json") {
    return Response.json(
      {
        station: station.name,
        updatedAt: new Date().toISOString(),
        nowPlaying: entries.find((e) => e.now) ?? null,
        recentlyPlayed: entries
          .filter((e) => !e.now)
          .map(({ title, artist, playedAt, durationSec }) => ({ title, artist, playedAt, durationSec })),
      },
      { headers },
    );
  }

  if (format === "m3u") {
    const stream = `${origin}/api/radio/stream`;
    const lines = ["#EXTM3U", `#PLAYLIST:${station.name}`];
    for (const e of entries) {
      lines.push(`#EXTINF:${e.durationSec ?? -1},${label(e).replace(/[\r\n]+/g, " ")}`);
      if (e.playedAt) lines.push(`# ${e.now ? "hraje od" : "hráno"} ${e.playedAt}`);
      lines.push(stream);
    }
    return new Response(lines.join("\n") + "\n", {
      headers: { ...headers, "Content-Type": "audio/x-mpegurl; charset=utf-8" },
    });
  }

  if (format !== "rss") {
    return Response.json({ error: "Neznámý formát. Použij ?format=rss|m3u|json." }, { status: 400 });
  }

  const items = entries
    .map((e) => {
      const title = e.now ? `▶ Právě hraje: ${label(e)}` : label(e);
      return [
        "    <item>",
        `      <title>${esc(title)}</title>`,
        `      <link>${esc(`${origin}/player`)}</link>`,
        `      <guid isPermaLink="false">${esc(`${e.uuid}@${e.playedAt ?? "now"}`)}</guid>`,
        e.playedAt ? `      <pubDate>${new Date(e.playedAt).toUTCString()}</pubDate>` : "",
        `      <description>${esc(label(e))}</description>`,
        "    </item>",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${esc(station.name)} – poslední skladby</title>
    <link>${esc(`${origin}/player`)}</link>
    <description>${esc(`Co právě hraje a co hrálo na ${station.name}`)}</description>
    <language>cs</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <ttl>1</ttl>
${items}
  </channel>
</rss>
`;
  return new Response(xml, { headers: { ...headers, "Content-Type": "application/rss+xml; charset=utf-8" } });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
