export type SpotifyTrackMeta = {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  year: string | null;
  duration: number | null;
  thumbnail: string | null;
  webpageUrl: string;
  releaseDate: string | null;
};

export type SpotifyPlaylistMeta = {
  id: string;
  name: string;
  description: string | null;
  webpageUrl: string;
  tracks: SpotifyTrackMeta[];
  truncated: boolean;
};

/** Kolik skladeb z playlistu/alba se načte celkem. */
export const PLAYLIST_IMPORT_LIMIT = 500;
/** Delší playlist se rozdělí na importy po tolika skladbách (stahují se postupně). */
export const IMPORT_CHUNK_SIZE = 50;

function isSpotifyHost(hostname: string): boolean {
  return (
    hostname === "open.spotify.com" ||
    hostname === "spotify.com" ||
    hostname.endsWith(".spotify.com")
  );
}

export function extractSpotifyTrackId(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    if (!isSpotifyHost(parsed.hostname)) return null;
    const match = parsed.pathname.match(/\/track\/([a-zA-Z0-9]+)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function extractSpotifyPlaylistId(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    if (!isSpotifyHost(parsed.hostname)) return null;
    const match = parsed.pathname.match(/\/playlist\/([a-zA-Z0-9]+)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function extractSpotifyAlbumId(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    if (!isSpotifyHost(parsed.hostname)) return null;
    const match = parsed.pathname.match(/\/album\/([a-zA-Z0-9]+)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export type SpotifyUrlKind =
  | { kind: "track"; id: string }
  | { kind: "playlist"; id: string }
  | { kind: "album"; id: string }
  | { kind: "unknown" };

export function parseSpotifyUrl(url: string): SpotifyUrlKind {
  const trackId = extractSpotifyTrackId(url);
  if (trackId) return { kind: "track", id: trackId };
  const playlistId = extractSpotifyPlaylistId(url);
  if (playlistId) return { kind: "playlist", id: playlistId };
  const albumId = extractSpotifyAlbumId(url);
  if (albumId) return { kind: "album", id: albumId };
  return { kind: "unknown" };
}

/** Spotify nesmí zdržet požadavek posluchače / studia donekonečna. */
const SPOTIFY_TIMEOUT_MS = 15_000;

/** Token z client credentials platí ~1 h — nežádat o nový při každém hledání (rate limit). */
let cachedToken: { key: string; token: string; expiresAt: number } | null = null;

async function getClientCredentialsToken(): Promise<string | null> {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  if (cachedToken && cachedToken.key === clientId && cachedToken.expiresAt > Date.now()) {
    return cachedToken.token;
  }

  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    cache: "no-store",
    signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Spotify auth selhala (${res.status}): ${text}`);
  }

  const data = (await res.json()) as { access_token: string; expires_in?: number };
  const ttlSec = Number(data.expires_in);
  if (data.access_token && Number.isFinite(ttlSec) && ttlSec > 120) {
    // minutu rezervy, ať token nevyprší uprostřed importu
    cachedToken = { key: clientId, token: data.access_token, expiresAt: Date.now() + (ttlSec - 60) * 1000 };
  }
  return data.access_token;
}

async function getAnonymousToken(): Promise<string | null> {
  try {
    const res = await fetch(
      "https://open.spotify.com/get_access_token?reason=transport&productType=web_player",
      {
        headers: {
          Accept: "application/json",
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        },
        cache: "no-store",
        signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { accessToken?: string };
    return data.accessToken ?? null;
  } catch {
    return null;
  }
}

async function getSpotifyToken(): Promise<string> {
  const token =
    (await getClientCredentialsToken()) ?? (await getAnonymousToken());
  if (!token) {
    throw new Error(
      "Nepodařilo se získat Spotify token. Nastav SPOTIFY_CLIENT_ID a SPOTIFY_CLIENT_SECRET v .env.local (developer.spotify.com).",
    );
  }
  return token;
}

type SpotifyApiTrack = {
  id: string;
  name: string;
  duration_ms: number;
  external_urls?: { spotify?: string };
  album?: {
    name?: string;
    release_date?: string;
    images?: { url: string }[];
  };
  artists?: { name: string }[];
};

function mapTrack(track: SpotifyApiTrack): SpotifyTrackMeta {
  const releaseDate = track.album?.release_date ?? null;
  return {
    id: track.id,
    title: track.name,
    artist: (track.artists ?? []).map((a) => a.name).join(", ") || "Unknown",
    album: track.album?.name ?? null,
    year: releaseDate ? releaseDate.slice(0, 4) : null,
    duration: track.duration_ms ? track.duration_ms / 1000 : null,
    thumbnail: track.album?.images?.[0]?.url ?? null,
    webpageUrl:
      track.external_urls?.spotify ??
      `https://open.spotify.com/track/${track.id}`,
    releaseDate,
  };
}

export async function fetchSpotifyTrackMeta(
  urlOrId: string,
): Promise<SpotifyTrackMeta> {
  const trackId = extractSpotifyTrackId(urlOrId) ?? (/^[a-zA-Z0-9]+$/.test(urlOrId) ? urlOrId : null);
  if (!trackId) {
    throw new Error(
      "Vlož platný odkaz na Spotify track (open.spotify.com/track/...).",
    );
  }

  const token = await getSpotifyToken();
  const res = await fetch(`https://api.spotify.com/v1/tracks/${trackId}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Spotify API chyba (${res.status}): ${text}`);
  }

  const track = (await res.json()) as SpotifyApiTrack;
  return mapTrack(track);
}

export async function fetchSpotifyPlaylist(
  url: string,
  limit = PLAYLIST_IMPORT_LIMIT,
): Promise<SpotifyPlaylistMeta> {
  const playlistId = extractSpotifyPlaylistId(url);
  if (!playlistId) {
    throw new Error(
      "Vlož platný odkaz na Spotify playlist (open.spotify.com/playlist/...).",
    );
  }

  const token = await getSpotifyToken();

  const playlistRes = await fetch(
    `https://api.spotify.com/v1/playlists/${playlistId}?fields=id,name,description,external_urls`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
    },
  );

  if (!playlistRes.ok) {
    const text = await playlistRes.text();
    throw new Error(`Spotify playlist API chyba (${playlistRes.status}): ${text}`);
  }

  const playlist = (await playlistRes.json()) as {
    id: string;
    name: string;
    description: string | null;
    external_urls?: { spotify?: string };
  };

  const tracks: SpotifyTrackMeta[] = [];
  let nextUrl: string | null =
    `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=50&fields=next,items(track(id,name,duration_ms,external_urls,album(name,release_date,images),artists(name)))`;

  while (nextUrl && tracks.length < limit) {
    const pageRes: Response = await fetch(nextUrl, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
    });
    if (!pageRes.ok) {
      const text = await pageRes.text();
      throw new Error(`Spotify tracks API chyba (${pageRes.status}): ${text}`);
    }

    const page = (await pageRes.json()) as {
      next: string | null;
      items: { track: SpotifyApiTrack | null }[];
    };

    for (const item of page.items) {
      if (!item.track?.id) continue;
      tracks.push(mapTrack(item.track));
      if (tracks.length >= limit) break;
    }

    nextUrl = page.next;
  }

  const truncated = Boolean(nextUrl) || tracks.length >= limit;

  return {
    id: playlist.id,
    name: playlist.name,
    description: playlist.description,
    webpageUrl:
      playlist.external_urls?.spotify ??
      `https://open.spotify.com/playlist/${playlist.id}`,
    tracks: tracks.slice(0, limit),
    truncated: truncated && tracks.length >= limit,
  };
}

export async function fetchSpotifyAlbum(
  url: string,
  limit = PLAYLIST_IMPORT_LIMIT,
): Promise<SpotifyPlaylistMeta> {
  const albumId = extractSpotifyAlbumId(url);
  if (!albumId) {
    throw new Error(
      "Vlož platný odkaz na Spotify album (open.spotify.com/album/...).",
    );
  }

  const token = await getSpotifyToken();

  const albumRes = await fetch(
    `https://api.spotify.com/v1/albums/${albumId}?fields=id,name,release_date,images,external_urls,artists(name)`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
    },
  );

  if (!albumRes.ok) {
    const text = await albumRes.text();
    throw new Error(`Spotify album API chyba (${albumRes.status}): ${text}`);
  }

  const album = (await albumRes.json()) as {
    id: string;
    name: string;
    release_date?: string;
    images?: { url: string }[];
    external_urls?: { spotify?: string };
    artists?: { name: string }[];
  };

  const albumInfo = {
    name: album.name,
    release_date: album.release_date,
    images: album.images,
  };

  const artistLabel =
    (album.artists ?? []).map((a) => a.name).join(", ") || "Various Artists";

  const tracks: SpotifyTrackMeta[] = [];
  let nextUrl: string | null =
    `https://api.spotify.com/v1/albums/${albumId}/tracks?limit=50&fields=next,items(id,name,duration_ms,external_urls,artists(name))`;

  while (nextUrl && tracks.length < limit) {
    const pageRes = await fetch(nextUrl, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
    });
    if (!pageRes.ok) {
      const text = await pageRes.text();
      throw new Error(`Spotify album tracks API chyba (${pageRes.status}): ${text}`);
    }

    const page = (await pageRes.json()) as {
      next: string | null;
      items: SpotifyApiTrack[];
    };

    for (const item of page.items) {
      if (!item.id) continue;
      tracks.push(
        mapTrack({
          ...item,
          album: albumInfo,
        }),
      );
      if (tracks.length >= limit) break;
    }

    nextUrl = page.next;
  }

  const truncated = Boolean(nextUrl) || tracks.length >= limit;

  return {
    id: album.id,
    name: `${album.name} — ${artistLabel}`,
    description: `Album · ${tracks.length} skladeb`,
    webpageUrl:
      album.external_urls?.spotify ??
      `https://open.spotify.com/album/${album.id}`,
    tracks: tracks.slice(0, limit),
    truncated: truncated && tracks.length >= limit,
  };
}

export function searchQueryForTrack(meta: SpotifyTrackMeta): string {
  return `${meta.artist} - ${meta.title}`.trim();
}

/** Spotify hledání je teď omezené (vlastní globální strop nebo 429 od Spotify). */
export class SpotifySearchBusyError extends Error {
  constructor(public retryAfterSec: number) {
    super("Spotify hledání je přetížené.");
  }
}

const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 200;
const SEARCH_GLOBAL_PER_MIN = Number(process.env.SPOTIFY_SEARCH_PER_MIN) > 0 ? Number(process.env.SPOTIFY_SEARCH_PER_MIN) : 60;
const searchCache = new Map<string, { at: number; tracks: SpotifyTrackMeta[] }>();
let searchHits: number[] = [];
let searchPausedUntil = 0;

/** Hledání skladeb na Spotify (návrhy posluchačů — co v rádiu chybí). Cache 10 min, globální strop, respektuje Retry-After. */
export async function searchSpotifyTracks(query: string, limit = 8): Promise<SpotifyTrackMeta[]> {
  const q = query.trim().slice(0, 100);
  if (q.length < 2) return [];
  const cacheKey = `${q.toLowerCase().replace(/\s+/g, " ")}|${limit}`;
  const now = Date.now();
  const cached = searchCache.get(cacheKey);
  if (cached && now - cached.at < SEARCH_CACHE_TTL_MS) return cached.tracks;
  if (now < searchPausedUntil) throw new SpotifySearchBusyError(Math.ceil((searchPausedUntil - now) / 1000));
  searchHits = searchHits.filter((t) => now - t < 60_000);
  if (searchHits.length >= SEARCH_GLOBAL_PER_MIN) {
    throw new SpotifySearchBusyError(Math.max(1, Math.ceil((60_000 - (now - searchHits[0]!)) / 1000)));
  }
  searchHits.push(now);

  const token = await getSpotifyToken();
  const params = new URLSearchParams({ q, type: "track", limit: String(Math.min(limit, 20)), market: "CZ" });
  const res = await fetch(`https://api.spotify.com/v1/search?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
  });
  if (res.status === 429) {
    const wait = Math.min(300, Math.max(1, Number(res.headers.get("retry-after")) || 30));
    searchPausedUntil = Date.now() + wait * 1000;
    throw new SpotifySearchBusyError(wait);
  }
  if (!res.ok) throw new Error(`Spotify hledání selhalo (${res.status}).`);
  const data = (await res.json()) as { tracks?: { items?: SpotifyApiTrack[] } };
  const tracks = (data.tracks?.items ?? []).filter(Boolean).map(mapTrack);
  if (searchCache.size >= SEARCH_CACHE_MAX) {
    // nejstarší záznam (Map drží pořadí vložení)
    const oldest = searchCache.keys().next().value;
    if (oldest !== undefined) searchCache.delete(oldest);
  }
  searchCache.set(cacheKey, { at: Date.now(), tracks });
  return tracks;
}
