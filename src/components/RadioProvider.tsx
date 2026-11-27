"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  BreakState,
  PlaybackSegment,
  RadioNowPlaying,
  ScheduledTrack,
} from "@/lib/types";
import { buildProgramSchedule, pickNextScheduleTrack, sliceScheduleForDisplay } from "@/lib/program-schedule";
import { STREAM_URL } from "@/lib/types";
import type { PublicQuiz } from "@/lib/radio-engine";
import { COVER_LG_SIZES, COVER_LG_WIDTHS, coverSrcSetWidths, coverUrl } from "@/lib/cover-url";
import { backoffDelayMs } from "@/lib/client-resilience";
import { takeResumeAfterSwitch, withStationParam } from "@/lib/station-client";

const prefetchedCovers = new Set<string>();

/** Velký obal (stejná varianta jako hlavní karta přehrávače) načíst dopředu do cache prohlížeče. */
function prefetchCover(src: string): void {
  if (typeof Image === "undefined" || prefetchedCovers.has(src)) return;
  if (prefetchedCovers.size > 50) prefetchedCovers.clear();
  prefetchedCovers.add(src);
  const img = new Image();
  img.decoding = "async";
  const srcSet = coverSrcSetWidths(src, COVER_LG_WIDTHS);
  if (srcSet) {
    // Prohlížeč vybere stejnou šířku jako <Cover size="lg"> (podle sizes a hustoty displeje).
    img.sizes = COVER_LG_SIZES;
    img.srcset = srcSet;
  }
  img.src = coverUrl(src, 320);
}

function recentKey(tracks: RadioNowPlaying[]): string {
  return tracks.map((t) => t.uuid).join("|");
}

/** Stejný obsah → stará reference (React pak re-render přeskočí). */
function keepIfSame<T>(prev: T, next: T): T {
  if (prev === next) return prev;
  try {
    return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
  } catch {
    return next;
  }
}

const VOLUME_KEY = "ai-radio-volume";
const DEFAULT_VOLUME = 0.85;

/** mp3 = plná kvalita, aac = střední, lo = úsporná (slabý signál). */
type StreamFormat = "mp3" | "aac" | "lo" | "hi";
type Formats = { mp3: number; aac: number | null; lo: number | null; hi: number | null };
export type StreamQuality = "auto" | "high" | "low";

const QUALITY_KEY = "ai-radio-quality";

/** Formát, který si přehrávač právě vybral (sdílí ho resolveStreamUrl). */
let activeFormat: StreamFormat = "mp3";
const streamUrlCache = new Map<StreamFormat, { url: string; expiresAt: number }>();

function withStreamCacheBust(url: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}_=${Date.now()}`;
}

function invalidateStreamUrls(): void {
  streamUrlCache.clear();
}

async function resolveStreamUrl(): Promise<string> {
  const format = activeFormat;
  const now = Math.floor(Date.now() / 1000);
  const cached = streamUrlCache.get(format);
  if (cached && cached.expiresAt > now + 120) return cached.url;

  const query = format === "mp3" ? "" : `?format=${format}`;
  const fallback = withStationParam(`${STREAM_URL}${query}`);
  try {
    const res = await fetch(withStationParam(`/api/radio/stream-url${query}`), { cache: "no-store" });
    if (!res.ok) return fallback;
    const data = (await res.json()) as {
      url?: string;
      expiresAt?: number | null;
      signed?: boolean;
    };
    if (data.url) {
      streamUrlCache.set(format, {
        url: data.url,
        expiresAt: data.signed && data.expiresAt ? data.expiresAt : now + 86400,
      });
      return data.url;
    }
  } catch {
    // fallback na přímý proxy stream
  }
  streamUrlCache.set(format, { url: fallback, expiresAt: now + 86400 });
  return fallback;
}

type NetInfo = { saveData?: boolean; effectiveType?: string };
function netInfo(): NetInfo | undefined {
  if (typeof navigator === "undefined") return undefined;
  return (navigator as Navigator & { connection?: NetInfo }).connection;
}

/** Kvality, které stanice nabízí — od nejúspornější po nejlepší. */
function ladder(f: Formats): StreamFormat[] {
  const out: StreamFormat[] = [];
  if (f.lo) out.push("lo");
  if (f.aac) out.push("aac");
  if (f.hi) out.push("hi");
  out.push("mp3");
  return out;
}

/** Úvodní kvalita podle toho, co prohlížeč ví o připojení (pak se ladí za běhu). */
function initialFormat(levels: StreamFormat[]): StreamFormat {
  if (typeof window === "undefined") return "mp3";
  const conn = netInfo();
  const lowest = levels[0]!;
  const mid = levels.includes("aac") ? "aac" : lowest;
  if (conn?.saveData || (conn?.effectiveType && /(^|-)2g$/.test(conn.effectiveType))) return lowest;
  if (conn?.effectiveType === "3g") return mid;
  // Telefon: střední AAC (zní skoro stejně a šetří data).
  if (window.matchMedia?.("(pointer: coarse)").matches) return mid;
  // Počítač: AAC 160 zní jako MP3 256 za víc než polovinu dat; MP3 zůstává jako nouzová možnost.
  return levels.includes("hi") ? "hi" : "mp3";
}

/** Za jak dlouho bez problémů zkusit vyšší kvalitu (prodlužuje se, když to nevyjde). */
let upgradeWaitMs = 3 * 60_000;

/** Kvalitu volí přehrávač sám — staré ruční nastavení se zahodí. */
function readStoredQuality(): StreamQuality {
  if (typeof window === "undefined") return "auto";
  try {
    localStorage.removeItem(QUALITY_KEY);
  } catch {
    // storage nedostupný
  }
  return "auto";
}

/** Posuvník je lineární, ucho ne — kvadratická křivka dá přirozené ztlumení. */
function toGain(volume: number): number {
  return volume * volume;
}

function readStoredVolume(): number {
  if (typeof window === "undefined") return DEFAULT_VOLUME;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(VOLUME_KEY);
  } catch {
    // storage zablokovaný (soukromé okno, cookies vypnuté)
  }
  if (raw == null) return DEFAULT_VOLUME;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : DEFAULT_VOLUME;
}

type ConnectionState = "idle" | "connecting" | "live" | "reconnecting" | "offline";

type RadioContextValue = {
  playing: boolean;
  nowPlaying: RadioNowPlaying | null;
  trackStartedAt: string | null;
  recentlyPlayed: RadioNowPlaying[];
  listeners: number;
  broadcasting: boolean;
  stationOnline: boolean;
  queueRemaining: number;
  upcoming: RadioNowPlaying[];
  schedule: ScheduledTrack[];
  nextUp: ScheduledTrack | null;
  segment: PlaybackSegment;
  crossfadeSec: number;
  streamUrl: string;
  shareUrl: string;
  connection: ConnectionState;
  error: string | null;
  statusReady: boolean;
  volume: number;
  setVolume: (value: number) => void;
  /** Dočasná hlasitost (fade) — jen na audio, bez zápisu do localStorage a bez změny posuvníku. */
  setVolumeTransient: (value: number) => void;
  quality: StreamQuality;
  setQuality: (value: StreamQuality) => void;
  /** Co se právě přehrává — např. "AAC 96 kbps". */
  streamLabel: string;
  aacAvailable: boolean;
  /** Moderátor mluví do vysílání. */
  micLive: boolean;
  /** Přání čekající na moderátora (pro studio). */
  moderationPending: number;
  breakState: BreakState;
  bed: string;
  bedLevelDb: number;
  /** Jméno moderátora (null = nezobrazovat). */
  moderator: string | null;
  /** Moderátor se nedávno ozval — jinak posluchači vidí AutoDJ. */
  moderatorOnAir: boolean;
  /** AI moderátor(ři) se směnou — null = AutoDJ. */
  aiHost: string | null;
  /** Vlastní texty do běžícího pruhu. */
  tickerMessages: string[];
  /** Kvíz na webu, když ho moderátor vyhlásil. */
  quiz: PublicQuiz | null;
  play: () => void;
  pause: () => void;
  toggle: () => void;
  reconnect: () => void;
};

const RadioContext = createContext<RadioContextValue | null>(null);

type StatusPayload = {
  nowPlaying?: RadioNowPlaying | null;
  trackStartedAt?: string | null;
  recentlyPlayed?: RadioNowPlaying[];
  listeners?: number;
  broadcasting?: boolean;
  queueRemaining?: number;
  sessionId?: string | null;
  upcoming?: RadioNowPlaying[];
  schedule?: ScheduledTrack[];
  nextUp?: ScheduledTrack | null;
  segment?: PlaybackSegment;
  crossfadeSec?: number;
  streamEpoch?: number;
  songsUntilMidsong?: number;
  midsongDurationSec?: number;
  midsongConfigured?: boolean;
  midsongMinTracks?: number;
  midsongMaxTracks?: number;
  formats?: { mp3: number; aac: number | null; lo?: number | null; hi?: number | null };
  micLive?: boolean;
  moderationPending?: number;
  breakState?: BreakState;
  bed?: string;
  bedLevelDb?: number;
  moderator?: string | null;
  moderatorOnAir?: boolean;
  aiHost?: string | null;
  tickerMessages?: string[];
  quiz?: PublicQuiz | null;
};

const CONNECTION_DEBOUNCE_MS = 800;

export function RadioProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** Hlasitost přímo na <audio> (0–1 gain). */
  const applyGain = useCallback((gain: number) => {
    if (audioRef.current) audioRef.current.volume = gain;
  }, []);
  /** Uživatel chce poslouchat (nastavuje jen play/pause z UI, ne systémové pauzy). */
  const wantPlayRef = useRef(false);
  /** Automatický start po přepnutí stanice (posluchač předtím poslouchal) — viz takeResumeAfterSwitch. */
  const autoResumeRef = useRef(false);
  const [resumeOffer, setResumeOffer] = useState(false);
  const recentKeyRef = useRef("");
  const trackUuidRef = useRef<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const [statusReady, setStatusReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [nowPlaying, setNowPlaying] = useState<RadioNowPlaying | null>(null);
  const [trackStartedAt, setTrackStartedAt] = useState<string | null>(null);
  const [recentlyPlayed, setRecentlyPlayed] = useState<RadioNowPlaying[]>([]);
  const [listeners, setListeners] = useState(0);
  const [broadcasting, setBroadcasting] = useState(false);
  const [stationOnline, setStationOnline] = useState(false);
  const [queueRemaining, setQueueRemaining] = useState(0);
  const [upcoming, setUpcoming] = useState<RadioNowPlaying[]>([]);
  const [schedule, setSchedule] = useState<ScheduledTrack[]>([]);
  const [nextUp, setNextUp] = useState<ScheduledTrack | null>(null);
  const [segment, setSegment] = useState<PlaybackSegment>("song");
  const [crossfadeSec, setCrossfadeSec] = useState(6);
  const [songsUntilMidsong, setSongsUntilMidsong] = useState(4);
  const [midsongDurationSec, setMidsongDurationSec] = useState(6);
  const [midsongConfigured, setMidsongConfigured] = useState(false);
  const [midsongMinTracks, setMidsongMinTracks] = useState(3);
  const [midsongMaxTracks, setMidsongMaxTracks] = useState(6);
  const [streamUrl, setStreamUrl] = useState("");
  const [shareUrl, setShareUrl] = useState("");
  const [connection, setConnection] = useState<ConnectionState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [volume, setVolumeState] = useState(DEFAULT_VOLUME);
  const [micLive, setMicLive] = useState(false);
  const [moderationPending, setModerationPending] = useState(0);
  const [breakState, setBreakState] = useState<BreakState>("none");
  const [bed, setBed] = useState("builtin");
  const [bedLevelDb, setBedLevelDb] = useState(-10);
  const [moderator, setModerator] = useState<string | null>(null);
  const [moderatorOnAir, setModeratorOnAir] = useState(false);
  const [aiHost, setAiHost] = useState<string | null>(null);
  const [quiz, setQuiz] = useState<PublicQuiz | null>(null);
  const [tickerMessages, setTickerMessages] = useState<string[]>([]);
  const [quality, setQualityState] = useState<StreamQuality>("auto");
  const [formats, setFormats] = useState<Formats>({ mp3: 0, aac: null, lo: null, hi: null });
  const [format, setFormatState] = useState<StreamFormat>("mp3");

  const setVolume = useCallback((value: number) => {
    const next = Math.min(1, Math.max(0, value));
    setVolumeState(next);
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(VOLUME_KEY, String(next));
        // Poslední nenulová hlasitost — na ni se vrátí odtlumení.
        if (next > 0) localStorage.setItem(`${VOLUME_KEY}-last`, String(next));
      } catch {
        // storage nedostupný — hlasitost platí aspoň do zavření stránky
      }
    }
    if (audioRef.current) {
      applyGain(toGain(next));
    }
  }, [applyGain]);

  const setVolumeTransient = useCallback((value: number) => {
    applyGain(toGain(Math.min(1, Math.max(0, value))));
  }, [applyGain]);

  // Hlasitost z posuvníku platí vždy — i po načtení uložené hodnoty a před startem.
  useEffect(() => {
    if (audioRef.current) applyGain(toGain(volume));
  }, [volume, applyGain]);

  const applyStatus = useCallback((data: StatusPayload) => {
    if (data.sessionId !== undefined && data.sessionId !== sessionIdRef.current) {
      const hadSession = sessionIdRef.current !== null;
      sessionIdRef.current = data.sessionId;
      if (hadSession && data.sessionId) {
        setError("Stanice restartovala — připojuji znovu…");
        const el = audioRef.current;
        if (el && !el.paused) {
          void resolveStreamUrl().then((url) => {
            el.src = withStreamCacheBust(url);
            el.load();
            void el.play().catch(() => {});
          });
        }
      }
    } else if (data.sessionId !== undefined) {
      sessionIdRef.current = data.sessionId;
    }

    if (data.nowPlaying !== undefined) {
      const nextUuid = data.nowPlaying?.uuid ?? null;
      if (nextUuid !== trackUuidRef.current) {
        trackUuidRef.current = nextUuid;
        setNowPlaying(data.nowPlaying);
      }
    }

    if (data.trackStartedAt !== undefined) {
      setTrackStartedAt((prev) =>
        data.trackStartedAt === prev ? prev : data.trackStartedAt ?? null,
      );
    }

    const recent = data.recentlyPlayed ?? [];
    const key = recentKey(recent);
    if (key !== recentKeyRef.current) {
      recentKeyRef.current = key;
      setRecentlyPlayed(recent);
    }

    if (data.listeners !== undefined) setListeners(data.listeners);
    if (data.broadcasting !== undefined) setBroadcasting(data.broadcasting);
    if (data.queueRemaining !== undefined) setQueueRemaining(data.queueRemaining);
    // Pole/objekty z každé SSE zprávy jsou nové reference — při stejném obsahu
    // ponechat starou, ať se context (a celé UI) zbytečně nepřekresluje.
    if (data.upcoming !== undefined) setUpcoming((prev) => keepIfSame(prev, data.upcoming!));
    // Obálky nejbližších skladeb se načtou dopředu, ať se po přepnutí objeví hned.
    for (const t of (data.upcoming ?? []).slice(0, 2)) {
      if (t.thumbnail) prefetchCover(t.thumbnail);
    }
    if (data.segment !== undefined) setSegment(data.segment);
    if (data.crossfadeSec !== undefined) setCrossfadeSec(data.crossfadeSec);
    if (data.songsUntilMidsong !== undefined) {
      setSongsUntilMidsong(data.songsUntilMidsong);
    }
    if (data.midsongDurationSec !== undefined) {
      setMidsongDurationSec(data.midsongDurationSec);
    }
    if (data.midsongConfigured !== undefined) {
      setMidsongConfigured(data.midsongConfigured);
    }
    if (data.midsongMinTracks !== undefined) {
      setMidsongMinTracks(data.midsongMinTracks);
    }
    if (data.midsongMaxTracks !== undefined) {
      setMidsongMaxTracks(data.midsongMaxTracks);
    }
    if (data.micLive !== undefined) setMicLive(data.micLive);
    if (data.moderationPending !== undefined) setModerationPending(data.moderationPending);
    if (data.breakState !== undefined) setBreakState(data.breakState);
    if (data.bed !== undefined) setBed(data.bed);
    if (data.bedLevelDb !== undefined) setBedLevelDb(data.bedLevelDb);
    if (data.moderator !== undefined) setModerator(data.moderator);
    if (data.moderatorOnAir !== undefined) setModeratorOnAir(data.moderatorOnAir);
    if (data.aiHost !== undefined) setAiHost(data.aiHost);
    if (data.tickerMessages !== undefined) {
      setTickerMessages((prev) => keepIfSame(prev, data.tickerMessages!));
    }
    if (data.quiz !== undefined) setQuiz((prev) => keepIfSame(prev, data.quiz ?? null));
    if (data.formats) {
      const f = { mp3: data.formats.mp3, aac: data.formats.aac, lo: data.formats.lo ?? null, hi: data.formats.hi ?? null };
      setFormats((prev) =>
        prev.mp3 === f.mp3 && prev.aac === f.aac && prev.lo === f.lo && prev.hi === f.hi ? prev : f,
      );
    }
  }, []);

  useEffect(() => {
    // Až po mountu — localStorage na serveru není (a hydratace musí sedět).
    const restore = setTimeout(() => {
      setVolumeState(readStoredVolume());
      setQualityState(readStoredQuality());
      setShareUrl(`${window.location.origin}/player`);
    }, 0);

    void resolveStreamUrl().then((url) => {
      setStreamUrl(url);
    });

    void fetch(withStationParam("/api/radio/status"), { cache: "no-store" })
      .then((r) => r.json())
      .then((data) => {
        applyStatus(data as StatusPayload);
        setStatusReady(true);
      })
      .catch(() => setStatusReady(true));
    return () => clearTimeout(restore);
  }, [applyStatus]);

  // Program se přepočítá jen při změně vstupů. Dřív se přepočítával každou sekundu
  // (kvůli startsInSec) → nový context každou sekundu → re-render celého přehrávače
  // i studia. Odpočty si komponenty počítají samy ze startsAtMs.
  useEffect(() => {
    const t = setTimeout(() => {
      const live = buildProgramSchedule({
        nowPlaying,
        trackStartedAt,
        upcoming,
        crossfadeSec,
        songsUntilMidsong,
        stingerEveryAvg: (midsongMinTracks + midsongMaxTracks) / 2,
        stingerSec: midsongDurationSec,
        showStingers: midsongConfigured,
        stingerLabel: "Jingle",
      });
      setSchedule(sliceScheduleForDisplay(live, 5));
      setNextUp(pickNextScheduleTrack(live));
    }, 0);
    return () => clearTimeout(t);
  }, [
    nowPlaying,
    trackStartedAt,
    upcoming,
    crossfadeSec,
    songsUntilMidsong,
    midsongDurationSec,
    midsongConfigured,
    midsongMinTracks,
    midsongMaxTracks,
  ]);

  useEffect(() => {
    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let disposed = false;

    const clearTimer = () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
    };

    const connect = () => {
      clearTimer();
      if (disposed) return;
      es?.close();
      es = new EventSource(withStationParam("/api/radio/events"));

      es.onopen = () => {
        attempt = 0;
        setStationOnline(true);
        setError(null);
      };

      es.onmessage = (event) => {
        try {
          applyStatus(JSON.parse(event.data) as StatusPayload);
        } catch {
          // ignore malformed
        }
      };

      es.onerror = () => {
        setStationOnline(false);
        es?.close();
        es = null;
        // Skrytá záložka nereconnectuje — obnoví se při návratu (visibilitychange).
        if (document.visibilityState === "hidden") return;
        reconnectTimer = setTimeout(connect, backoffDelayMs(attempt++));
      };
    };

    const onVisibility = () => {
      if (document.visibilityState !== "visible" || disposed) return;
      if (!es && !reconnectTimer) {
        attempt = 0;
        connect();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    connect();
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      es?.close();
      clearTimer();
    };
  }, [applyStatus]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;

    let connectionTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;

    const setConnectionSoon = (state: ConnectionState) => {
      if (connectionTimer) clearTimeout(connectionTimer);
      if (state === "live" || state === "idle") {
        setConnection(state);
        return;
      }
      connectionTimer = setTimeout(() => setConnection(state), CONNECTION_DEBOUNCE_MS);
    };

    const scheduleRetry = () => {
      if (retryTimer) return;
      const delay = Math.min(30_000, 2000 * 2 ** retryAttempt);
      retryAttempt += 1;
      setConnectionSoon("reconnecting");
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (el.paused) return;
        void resolveStreamUrl().then((url) => {
          el.src = withStreamCacheBust(url);
          el.load();
          void el.play().catch(() => scheduleRetry());
        });
      }, delay);
    };

    const onPlay = () => {
      setPlaying(true);
      setConnection("live");
      setError(null);
      retryAttempt = 0;
    };
    const onPause = () => {
      setPlaying(false);
      setConnection("idle");
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (connectionTimer) {
        clearTimeout(connectionTimer);
        connectionTimer = null;
      }
    };
    const onWaiting = () => setConnectionSoon("connecting");
    const onPlaying = () => {
      setConnection("live");
      setError(null);
      setResumeOffer(false);
      retryAttempt = 0;
      if (connectionTimer) {
        clearTimeout(connectionTimer);
        connectionTimer = null;
      }
    };
    const onStalled = () => setConnectionSoon("reconnecting");
    const onError = () => {
      setError("Stream offline — zkouším znovu…");
      scheduleRetry();
    };

    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("waiting", onWaiting);
    el.addEventListener("playing", onPlaying);
    el.addEventListener("stalled", onStalled);
    el.addEventListener("error", onError);
    return () => {
      if (retryTimer) clearTimeout(retryTimer);
      if (connectionTimer) clearTimeout(connectionTimer);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("waiting", onWaiting);
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("stalled", onStalled);
      el.removeEventListener("error", onError);
    };
  }, []);

  const connectStream = useCallback(async () => {
    const el = audioRef.current;
    if (!el) return false;
    setConnection("connecting");
    const url = await resolveStreamUrl();
    setStreamUrl(url);
    el.src = withStreamCacheBust(url);
    el.load();
    return true;
  }, []);

  const play = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    wantPlayRef.current = true;
    // Start s ztlumeným posuvníkem by vypadal jako nefunkční rádio.
    if (volume < 0.05) setVolume(DEFAULT_VOLUME);
    applyGain(toGain(volume < 0.05 ? DEFAULT_VOLUME : volume));
    void connectStream().then((ok) => {
      if (!ok) return;
      void el.play().catch(() => {
        if (autoResumeRef.current) {
          // Po přepnutí stanice prohlížeč (Safari / iOS) nedovolil start bez kliknutí → tlačítko.
          autoResumeRef.current = false;
          wantPlayRef.current = false;
          setResumeOffer(true);
          setConnection("idle");
          return;
        }
        setError("Přehrávání zablokováno prohlížečem. Klikni znovu.");
        setConnection("idle");
      });
    });
  }, [connectStream, volume, setVolume, applyGain]);

  // Přepnutí stanice během poslechu (StationSwitcher) → nová stanice rovnou pokračuje v přehrávání.
  const playRef = useRef(play);
  useEffect(() => {
    playRef.current = play;
  });
  useEffect(() => {
    if (!takeResumeAfterSwitch(document.documentElement.dataset.station ?? null)) return;
    // Až po obnovení hlasitosti z localStorage (setTimeout 0 výše).
    const t = setTimeout(() => {
      autoResumeRef.current = true;
      playRef.current();
    }, 30);
    return () => clearTimeout(t);
  }, []);

  /**
   * Přepne kvalitu (nebo jen znovu připojí). `burstSec` = kolik sekund si přehrávač
   * řekne hned — při změně kvality tolik, kolik má v zásobě, ať hudba navazuje.
   */
  const switchFormat = useCallback((next: StreamFormat, burstSec?: number) => {
    activeFormat = next;
    setFormatState(next);
    const el = audioRef.current;
    if (!el || el.paused) return;
    void resolveStreamUrl().then((url) => {
      setStreamUrl(url);
      const burst =
        burstSec !== undefined ? `&burst=${Math.max(1, Math.min(burstSec, 20)).toFixed(1)}` : "";
      el.src = `${withStreamCacheBust(url)}${burst}`;
      el.load();
      void el.play().catch(() => {});
    });
  }, []);

  // Kvalita podle nastavení a toho, co stanice umí (auto: start podle připojení).
  const formatsReady = formats.mp3 > 0;
  useEffect(() => {
    if (!formatsReady) return;
    const levels = ladder(formats);
    const target =
      quality === "high"
        ? "mp3"
        : quality === "low"
          ? levels[0]!
          : levels.includes(activeFormat) && audioRef.current && !audioRef.current.paused
            ? activeFormat
            : initialFormat(levels);
    if (target !== activeFormat) switchFormat(target);
    else setFormatState(target);
  }, [formatsReady, formats, quality, switchFormat]);

  // Automatika za běhu: hlídá zásobu přehrávače a zaseknutí.
  //  - zásoba dlouho pod 2,5 s nebo zaseknutí > 1,5 s → nižší kvalita,
  //  - zaseknuté víc než 8 s (spojení umřelo) → znovu připojit,
  //  - pár minut bez problémů → zkusit vyšší kvalitu.
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !playing) return;
    const levels = ladder(formats);
    const auto = quality === "auto";
    let lastSwitch = Date.now();
    let lastUpgrade = 0;
    let goodSince = Date.now();
    let lowSince = 0;
    let stallStart = 0;
    let bufferedWorks = false;

    const ahead = () => {
      const b = el.buffered;
      return b.length ? b.end(b.length - 1) - el.currentTime : 0;
    };
    const step = (dir: -1 | 1, by = 1) => {
      const i = levels.indexOf(activeFormat);
      const next = levels[Math.max(0, Math.min(levels.length - 1, i + dir * by))];
      if (next === activeFormat) return false;
      if (!auto || i < 0 || !next) return false;
      if (dir < 0 && Date.now() - lastUpgrade < 90_000) {
        // Vyšší kvalita nevydržela → příště čekat déle (max. 30 min).
        upgradeWaitMs = Math.min(upgradeWaitMs * 2, 30 * 60_000);
      }
      if (dir > 0) lastUpgrade = Date.now();
      switchFormat(next, ahead());
      lastSwitch = Date.now();
      goodSince = Date.now();
      lowSince = 0;
      return true;
    };
    const reconnectNow = () => {
      stallStart = 0;
      lastSwitch = Date.now();
      switchFormat(activeFormat);
    };

    const onWaiting = () => {
      if (!stallStart) stallStart = Date.now();
    };
    const onPlaying = () => {
      const stalled = stallStart ? Date.now() - stallStart : 0;
      stallStart = 0;
      if (stalled > 1500 && Date.now() - lastSwitch > 10_000) step(-1);
    };
    const onOnline = () => {
      if (stallStart) reconnectNow();
    };

    const timer = setInterval(() => {
      if (el.paused) return;
      const now = Date.now();
      if (stallStart && now - stallStart > 8_000) {
        // Spojení se po výpadku samo neobnoví — připojit znovu (a radši níž).
        if (!step(-1)) reconnectNow();
        return;
      }
      const a = ahead();
      if (a > 3) bufferedWorks = true;
      if (!bufferedWorks || now - lastSwitch < 12_000) return;
      if (a < 2.5) {
        lowSince ||= now;
        // Skoro prázdná zásoba = špatný signál → rovnou o dva stupně níž.
        if (a < 1 && now - lowSince > 2_500) step(-1, 2);
        else if (now - lowSince > 4_000) step(-1);
      } else {
        lowSince = 0;
      }
      if (a < 5) goodSince = now;
      if (now - goodSince > upgradeWaitMs && !netInfo()?.saveData) step(1);
    }, 2_000);

    el.addEventListener("waiting", onWaiting);
    el.addEventListener("playing", onPlaying);
    window.addEventListener("online", onOnline);
    return () => {
      clearInterval(timer);
      el.removeEventListener("waiting", onWaiting);
      el.removeEventListener("playing", onPlaying);
      window.removeEventListener("online", onOnline);
    };
  }, [playing, formats, quality, switchFormat]);

  const setQuality = useCallback((value: StreamQuality) => {
    setQualityState(value);
    try {
      localStorage.setItem(QUALITY_KEY, value);
    } catch {
      // storage nedostupný
    }
  }, []);

  const streamLabel =
    format === "lo" && formats.lo
      ? `AAC ${formats.lo} kbps`
      : format === "hi" && formats.hi
        ? `AAC ${formats.hi} kbps`
      : format === "aac" && formats.aac
        ? `AAC ${formats.aac} kbps`
        : formats.mp3
          ? `MP3 ${formats.mp3} kbps`
          : "";

  const pause = useCallback(() => {
    wantPlayRef.current = false;
    audioRef.current?.pause();
  }, []);

  const toggle = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    if (!el.paused) {
      wantPlayRef.current = false;
      el.pause();
      return;
    }
    play();
  }, [play]);

  const reconnect = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    wantPlayRef.current = true;
    setError(null);
    setConnection("reconnecting");
    el.pause();
    invalidateStreamUrls();
    void resolveStreamUrl().then((url) => {
      setStreamUrl(url);
      el.src = withStreamCacheBust(url);
      el.load();
      void el.play().catch(() => {
        setError("Broadcaster neběží. Spusť start.bat.");
        setConnection("offline");
      });
    });
  }, []);

  const aacAvailable = formats.aac !== null;
  // Obnova po návratu do stránky / sítě (iOS a Android audio na pozadí rády pozastaví).
  const reconnectRef = useRef(reconnect);
  useEffect(() => {
    reconnectRef.current = reconnect;
  });
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    let lastRecover = 0;
    let lastProgress = Date.now();
    const onTime = () => {
      lastProgress = Date.now();
    };
    el.addEventListener("timeupdate", onTime);
    // Obnova běží i se zhasnutou obrazovkou / na pozadí: zamčený telefon stream často ukončí
    // (ended / systémová pauza) a posluchač chce, aby se po chvíli sám připojil.
    const recover = (opts?: { skipPaused?: boolean }) => {
      if (!wantPlayRef.current) return;
      // Pozastavený stream (hovor, budík, systém) pojistka neoživuje — jen události níž.
      if (opts?.skipPaused && el.paused) return;
      const now = Date.now();
      if (now - lastRecover < 5_000) return; // debounce proti dvojitému reconnectu
      const stale = !el.paused && now - lastProgress > 10_000;
      if (el.paused || el.readyState < 2 || stale) {
        lastRecover = now;
        lastProgress = now;
        reconnectRef.current();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") recover();
    };
    // Stream skončil (ended) → obnovit rychle. Systémová pauza (hovor, budík) → jeden pokus po 15 s,
    // ať rádio nepřekřikuje hovor. Vlastní reconnect přes pause() se tím nezdvojí (po čekání už hraje).
    let gapTimer: ReturnType<typeof setTimeout> | null = null;
    const onGap = () => {
      if (!wantPlayRef.current) return;
      if (gapTimer) clearTimeout(gapTimer);
      gapTimer = setTimeout(
        () => {
          gapTimer = null;
          recover();
        },
        el.ended ? 1_500 : 15_000,
      );
    };
    // Pojistka: zamrzlý (ne pozastavený) stream na pozadí se obnoví do pár sekund.
    const watchdog = setInterval(() => recover({ skipPaused: true }), 5_000);
    el.addEventListener("pause", onGap);
    el.addEventListener("ended", onGap);
    document.addEventListener("visibilitychange", onVisible);
    const onBack = () => recover();
    window.addEventListener("pageshow", onBack);
    window.addEventListener("online", onBack);
    return () => {
      if (gapTimer) clearTimeout(gapTimer);
      clearInterval(watchdog);
      el.removeEventListener("pause", onGap);
      el.removeEventListener("ended", onGap);
      el.removeEventListener("timeupdate", onTime);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onBack);
      window.removeEventListener("online", onBack);
    };
  }, []);

  // Wake lock jen když hraje a stránka je vidět (best effort).
  useEffect(() => {
    if (!playing || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let cancelled = false;
    const acquire = async () => {
      try {
        if (document.visibilityState !== "visible" || lock) return;
        const l = await navigator.wakeLock.request("screen");
        if (cancelled) {
          void l.release().catch(() => {});
          return;
        }
        lock = l;
        l.addEventListener("release", () => {
          if (lock === l) lock = null;
        });
      } catch {
        // nepodporováno / zamítnuto
      }
    };
    const onVis = () => void acquire();
    void acquire();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVis);
      void lock?.release().catch(() => {});
      lock = null;
    };
  }, [playing]);
  // Bez memo by každý render provideru (např. tick hlasitosti) vytvořil nový objekt
  // a překreslil všechny useRadio() komponenty.
  const value = useMemo<RadioContextValue>(
    () => ({
      playing,
      nowPlaying,
      trackStartedAt,
      recentlyPlayed,
      listeners,
      broadcasting,
      stationOnline,
      queueRemaining,
      upcoming,
      schedule,
      nextUp,
      segment,
      crossfadeSec,
      streamUrl,
      shareUrl,
      connection,
      error,
      statusReady,
      volume,
      setVolume,
      setVolumeTransient,
      quality,
      setQuality,
      streamLabel,
      aacAvailable,
      micLive,
      moderationPending,
      breakState,
      bed,
      bedLevelDb,
      moderator,
      moderatorOnAir,
      aiHost,
      tickerMessages,
      quiz,
      play,
      pause,
      toggle,
      reconnect,
    }),
    [
      playing,
      nowPlaying,
      trackStartedAt,
      recentlyPlayed,
      listeners,
      broadcasting,
      stationOnline,
      queueRemaining,
      upcoming,
      schedule,
      nextUp,
      segment,
      crossfadeSec,
      streamUrl,
      shareUrl,
      connection,
      error,
      statusReady,
      volume,
      setVolume,
      setVolumeTransient,
      quality,
      setQuality,
      streamLabel,
      aacAvailable,
      micLive,
      moderationPending,
      breakState,
      bed,
      bedLevelDb,
      moderator,
      moderatorOnAir,
      aiHost,
      tickerMessages,
      quiz,
      play,
      pause,
      toggle,
      reconnect,
    ],
  );

  return (
    <RadioContext.Provider value={value}>
      {children}
      <audio ref={audioRef} preload="none" />
      {resumeOffer ? (
        <button
          type="button"
          onClick={() => {
            setResumeOffer(false);
            play();
          }}
          className="fixed bottom-6 left-1/2 z-[60] flex -translate-x-1/2 items-center gap-2 rounded-full bg-[var(--accent)] px-5 py-3 text-sm font-bold text-white shadow-2xl outline-none focus-visible:ring-2 focus-visible:ring-white"
          style={{ marginBottom: "env(safe-area-inset-bottom)" }}
        >
          <svg aria-hidden viewBox="0 0 12 12" className="h-3.5 w-3.5" fill="currentColor">
            <path d="M3 1.8v8.4L10.2 6z" />
          </svg>
          Poslouchat živě
        </button>
      ) : null}
    </RadioContext.Provider>
  );
}

/** Jako useRadio, ale mimo RadioProvider vrátí null (náhled /dev/quiz-preview). */
export function useRadioOptional(): RadioContextValue | null {
  return useContext(RadioContext);
}

export function useRadio(): RadioContextValue {
  const ctx = useContext(RadioContext);
  if (!ctx) {
    throw new Error("useRadio must be used within RadioProvider");
  }
  return ctx;
}
