/**
 * YouTube Music jako zdroj skladeb — čisté pomocné funkce (bez I/O, testovatelné).
 *
 * Hledání: `yt-dlp --flat-playlist "https://music.youtube.com/search?q=…#songs"`
 * (extractor YoutubeMusicSearchURL, fragment `#songs` = jen sekce „Songs“, bez videoklipů).
 * Flat výsledek nemá délku ani uploadera → délka se kontroluje až po stažení.
 */

/** Zapnuto, pokud RADIO_YTMUSIC není „0“/„false“/„off“. */
export function ytMusicEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.RADIO_YTMUSIC?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off");
}

export function ytMusicSearchUrl(query: string): string {
  return `https://music.youtube.com/search?q=${encodeURIComponent(query.trim()).replace(/%20/g, "+")}#songs`;
}

export type YtMusicHit = { title: string; url: string; rank: number };

/** ID videa z youtube.com / music.youtube.com / youtu.be URL (jinak null). */
export function youtubeVideoId(url: string): string | null {
  const m = /[?&]v=([\w-]{6,})/.exec(url) ?? /youtu\.be\/([\w-]{6,})/.exec(url);
  return m ? m[1]! : null;
}

/**
 * Řádky `title\turl` z `--flat-playlist --print` → jen odkazy na přehratelné skladby
 * (watch?v=…). Položky „NA“ / browse (alba, interpreti, playlisty) se zahodí.
 */
export function parseYtMusicLines(stdout: string): YtMusicHit[] {
  const hits: YtMusicHit[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split("\n")) {
    const [title = "", url = ""] = line.trim().split("\t");
    if (!title || title === "NA" || !/^https?:\/\//.test(url)) continue;
    const id = youtubeVideoId(url);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    hits.push({ title: title.trim(), url: url.trim(), rank: hits.length });
  }
  return hits;
}

/**
 * Bonus ke skóre za výsledek z YouTube Music: položky „Songs“ jsou studiové nahrávky.
 * Základ 80 (víc než kanál „- Topic“ = 60), −8 za každé místo v pořadí YT Music.
 */
export function ytMusicBonus(rank: number): number {
  return 80 - Math.min(Math.max(rank, 0), 9) * 8;
}

/** Dotazy pro YT Music: „interpret název“ bez „official audio / topic“. */
export function ytMusicQueries(artist: string, title: string): string[] {
  const clean = (s: string) => s.replace(/\s+[-–]\s+/g, " ").replace(/\s+/g, " ").trim();
  const first = clean(`${artist} ${title}`);
  // Bez podtitulu ve Spotify stylu („- Remastered“, „(feat. …)“) jako druhý pokus.
  const mainTitle = title.split(/\s[-–]\s/)[0]!.replace(/\s*[([].*?[)\]]/g, "").trim();
  const second = clean(`${artist} ${mainTitle}`);
  return second && second !== first ? [first, second] : [first];
}
