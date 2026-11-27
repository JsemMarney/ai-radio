export type RadioNowPlaying = {
  uuid: string;
  title: string;
  artist: string;
  album: string | null;
  year: string | null;
  thumbnail: string | null;
  durationSec?: number | null;
  /** Skladba si přál posluchač. */
  requested?: boolean;
  /** Kdy skladba začala hrát (ISO) — pro výpis "co hrálo". */
  startedAt?: string;
  /** Věnování ze schváleného přání. */
  dedication?: Dedication;
};

export type Dedication = {
  from: string | null;
  message: string | null;
  /** Id přání s hlasovkou — moderátor ji může pustit do éteru. */
  voiceId?: string;
};

export type RequestStatus = "pending" | "approved" | "rejected" | "played" | "expired";

/** Přání posluchače — čeká na moderátora, pak jde do fronty. */
export type ListenerRequest = {
  id: string;
  uuid: string;
  title: string;
  artist: string;
  thumbnail: string | null;
  from: string | null;
  message: string | null;
  /** Vzkaz obsahoval sprosté slovo (je vyhvězdičkovaný). */
  flagged: boolean;
  status: RequestStatus;
  createdAt: string;
  decidedAt?: string;
  playedAt?: string;
  /** Posluchač přiložil hlasovku (downloads/_voice/<id>.mp3). */
  hasVoice?: boolean;
  /** Moderátor nerozhodl včas → schváleno automaticky (hlasovka zazní se začátkem skladby). */
  autoApproved?: boolean;
  voiceSec?: number;
};

/** Co posluchač vidí o svém přání. */
export type RequestStatusView = {
  id: string;
  status: RequestStatus;
  title: string;
  artist: string;
  /** Pořadí ve frontě, když je schválené (1 = hraje jako další). */
  position: number | null;
};

export type ScheduledTrack = RadioNowPlaying & {
  position: number;
  startsAtMs: number;
  startsInSec: number;
  /** Položka programu — skladba nebo midsong/stinger mezi skladbami. */
  kind?: "track" | "stinger";
};

export type ScheduledProgramItem = ScheduledTrack;

export type PlaybackSegment = "song" | "crossfade" | "stinger" | "talk";

/** Pauza na mluvené slovo: none → armed (po skladbě) → on (hraje podkres). */
export type BreakState = "none" | "armed" | "on";

export type StationConfig = {
  /** Id stanice (`miss`, `barz`…). */
  id: string;
  name: string;
  tagline: string;
  shortName: string;
  description: string;
  logoUrl: string;
  /** Nápis stanice (SVG) pro hlavičku; chybí = textový název. */
  wordmarkUrl: string | null;
  /** Čtvercová ikona aplikace (PNG 192 px, jinak logo). */
  iconUrl: string;
  genre: string;
  colorAccent: string;
  colorAccentSoft: string;
  colorAccent2: string;
  colorBg: string;
  colorBgMid: string;
  colorBgPanel: string;
  colorBgElevated: string;
};

/** Stanice v přepínači (veřejné údaje, bez cest a portů). */
export type PublicStation = {
  id: string;
  name: string;
  tagline: string;
  logoUrl: string;
  genre: string;
  accent: string;
  current: boolean;
};

export type LibraryTrack = {
  uuid: string;
  spotifyId: string;
  title: string;
  artist: string;
  album: string | null;
  year: string | null;
  duration: number | null;
  playDuration?: number | null;
  thumbnail: string | null;
  webpageUrl: string;
  sourceTitle: string | null;
  sourceUrl: string | null;
  downloadUrl: string | null;
  audioFile?: string | null;
  status: string;
  /** Ruční přiřazení ke stanicím (info.json); null / chybí = automaticky podle žánru. */
  stations?: string[] | null;
  /** Stanice, na kterých skladba skutečně hraje (ruční přiřazení nebo žánr). */
  onStations?: string[];
  /** Žánr, podle kterého se stanice určila, a odkud je. */
  genreTag?: string | null;
  genreSource?: "info" | "ai" | "artist" | "none";
};

export type ImportJob = {
  id: string;
  type: string;
  title: string;
  status: "queued" | "running" | "done" | "failed";
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  current: string | null;
  currentDetail: string | null;
  error: string | null;
  items: {
    title: string;
    artist: string;
    status: string;
    detail: string | null;
    error: string | null;
  }[];
};

export type RemasterJob = {
  id: string;
  status: "running" | "done" | "failed";
  total: number;
  completed: number;
  failed: number;
  current: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

export type StudioHealth = {
  broadcaster: {
    online: boolean;
    pid: number | null;
    broadcasting: boolean;
    listeners: number;
    sessionId: string | null;
  };
  library: {
    total: number;
    ready: number;
    failed: number;
    processed: number;
    needsRemaster: number;
  };
  tools: { ffmpeg: string | null; ytDlp: string | null };
  midsong: {
    configured: boolean;
    count: number;
    minTracks: number;
    maxTracks: number;
    chance: number;
    fadeSec: number;
  };
};

export type QueuePreview = {
  upcoming: RadioNowPlaying[];
  schedule: ScheduledTrack[];
  nextUp: ScheduledTrack | null;
  reserved: string | null;
  queueRemaining: number;
};

export type QueueItemSource = "prepared" | "request" | "rotation";

/** Položka fronty ve studiu. */
export type StudioQueueItem = RadioNowPlaying & {
  source: QueueItemSource;
  stingerBefore?: boolean;
  /** Odhad startu (unix ms). */
  startsAtMs?: number;
  /** Odhad: přes začátek promluví AI moderátor (jména). */
  aiBefore?: string;
  /** Odhad: přes začátek zazní předávka směny (např. „Zdenda → Martin“). */
  handoverBefore?: string;
  /** Tempo (BPM) a tónina z analýzy; `tempoSure` = jisté (jinak jen odhad). */
  bpm?: number;
  tempoSure?: boolean;
  key?: string;
  /** Jak půjde přechod z předchozí skladby: na beat / s úpravou tempa / bez beatu. */
  mixHint?: "beat" | "tempo" | "none";
  /** Tvrdý nesoulad tónin s předchozí skladbou. */
  keyClash?: boolean;
  /** Proč skladba stojí na svém místě (blok, energie, tempo, interpret) — jen u rotace. */
  pick?: QueuePickInfo;
};

/** Důvody výběru skladby do rotace (radio-playlist explainRotationPick). */
export type QueuePickInfo = {
  /** Energie skladby 1–5 (null = neznámá) a cíl podle denní doby. */
  energy: number | null;
  energyTarget: number | null;
  bpm: number | null;
  /** Kolik jiných skladeb hrálo od posledního výskytu interpreta (null = dlouho ne). */
  artistGap: number | null;
  /** Pozice v bloku podobných skladeb (pos z len) a jeho popis. */
  block: { pos: number; len: number; label: string } | null;
  /** Hotové krátké důvody pro výpis. */
  reasons: string[];
};

/** Tempo a tónina právě hrající skladby (studio). */
export type StudioNowTempo = { bpm: number; sure: boolean; key?: string };

export type LibraryStatsRow = {
  /** Hraje ji tahle stanice (sdílená knihovna)? Chybí = ano (starší broadcaster). */
  onStation?: boolean;
  uuid: string;
  title: string;
  artist: string;
  thumbnail: string | null;
  plays: number;
  lastPlayedAt: string | null;
  lufs: number | null;
  /** Tempo, jistota a tónina z analýzy (null = zatím nezjištěno). */
  bpm?: number | null;
  tempoSure?: boolean;
  key?: string | null;
  broken: { reason: string; at: string } | null;
  /** Kontrola zdraví souboru (track-health.ts); chybí = zatím nezkontrolováno / v pořádku. */
  health?: TrackHealthSummary | null;
};

/** Ruční rozhodnutí ve studiu: „allow“ = hraje i přes vážný problém (vratné). */
export type TrackHealthOverride = "allow";

/** Druh problému nalezeného kontrolou zdraví skladby. */
export type TrackHealthKind =
  | "clipping"
  | "true-peak"
  | "mid-silence"
  | "truncated"
  | "too-long"
  | "decode-errors"
  | "unreadable"
  | "too-quiet"
  | "too-loud";

/** mild = jen upozornění ve studiu, severe = rotace skladbu nepouští. */
export type TrackHealthSeverity = "mild" | "severe";

export type TrackHealthIssue = {
  kind: TrackHealthKind;
  severity: TrackHealthSeverity;
  detail: string;
};

/** Co studio vidí o zdraví skladby. */
export type TrackHealthSummary = {
  issues: TrackHealthIssue[];
  /** Nejhorší závažnost (null = bez problémů). */
  worst: TrackHealthSeverity | null;
  checkedAt: string;
  /** Ve studiu ručně povoleno do rotace i přes vážný problém. */
  override?: TrackHealthOverride | null;
  /** Skladba je kvůli zdraví vyřazená z rotace (vážný problém bez povolení). */
  blocked?: boolean;
};

export type DuplicateTrack = {
  uuid: string;
  title: string;
  artist: string;
  album: string | null;
  thumbnail: string | null;
  createdAt: string;
  plays: number;
};

export type LibraryStats = {
  rows: LibraryStatsRow[];
  totalPlays: number;
  libraryHours: number;
  /** Stejná skladba vícekrát (jiné verze / Spotify ID) — první se hraje, další jsou navíc. */
  duplicates: DuplicateTrack[][];
  /** Připravené skladby, které tahle stanice hraje (sdílená knihovna po žánrovém filtru). */
  stationTracks?: number;
  /** Připravené skladby v celé (sdílené) knihovně. */
  sharedTracks?: number;
};

export const STREAM_URL = "/api/radio/stream";

/** @deprecated Stream jde přes Next.js proxy — použij fetchStreamUrl(). */
export function getDirectStreamUrl(): string {
  return STREAM_URL;
}
