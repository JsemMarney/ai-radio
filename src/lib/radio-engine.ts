import { execFile } from "node:child_process";
import { warmCover } from "@/lib/cover-cache";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { prunePreviewDir } from "@/lib/prune";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import {
  buildTransitionPreviewFilterGraph,
  getMidsongConfig,
  getTransitionPreviewTiming,
  pickMidsongPath,
  probePlayableDuration,
  randomMidsongInterval,
  type MidsongConfig,
} from "@/lib/audio-process";
import {
  getCrossfadeSec,
  getRadioTransition,
  getStreamBitrate,
  mp3EncodeArgs,
  probeDuration,
  resolveFfmpeg,
} from "@/lib/ffmpeg";
import { c, dec, radioLog, radioLogBlock, radioLogMore } from "@/lib/radio-log";
import {
  envOn,
  healthLines,
  kindLabel,
  listenerRecordLine,
  listenersLine,
  nextLine,
  startupBlock,
  tempoPctText,
  trackLine,
  transitionText,
  type StartupInfo,
  type TransitionInfo,
} from "@/lib/console-report";
import { getBackupConfig, getLastBackup } from "@/lib/backup-scheduler";
import { ListenerStats, type ListenerStatsSummary } from "@/lib/listener-stats";
import {
  AiDj,
  CHAT_SHIFT_QUIET_MIN,
  czechTime,
  isNightHour,
  pickFocus,
  spokenArtist,
  spokenTitle,
  type AiDjFocus,
  type AiDjState,
  type DjContext,
  type QuizKind,
  type QuizResult,
} from "@/lib/ai-dj";
import { stationClock } from "@/lib/station-time";
import { sendAlert } from "@/lib/alerts";
import {
  genreOf,
  genrePrompt,
  loadGenres,
  parseGenreReply,
  saveGenres,
  type GenreInfo,
} from "@/lib/genres";
import { listMessages } from "@/lib/messages";
import { getStationConfig } from "@/lib/station-config";
import {
  dueEntries,
  loadSchedule,
  sanitizeSchedule,
  saveSchedule,
  type ScheduleEntry,
} from "@/lib/scheduler";
import {
  getDataDir,
  getTrack,
  libraryLeasePath,
  listTracks,
  listTracksWithAudio,
  readTrackInfo,
  trackMatchKey,
} from "@/lib/library";
import { tryLease } from "@/lib/file-lock";
import { currentStationId } from "@/lib/stations";
import { stationMembership } from "@/lib/station-library";
import {
  airplayExclusions,
  airplayUntil,
  blockedByOtherStations,
  isAirplayGuardEnabled,
  publishAirplay,
  readOtherAirplay,
  type AirplayEntry,
} from "@/lib/station-airplay";
import {
  getMixAnalysis,
  loudnessGain,
  planTransition,
  planBeatMix,
  scaleAnalysis,
  type MixAnalysis,
} from "@/lib/mix-analysis";
import { MicInput } from "@/lib/mic-input";
import {
  cleanupVoiceNotes,
  removeVoiceNote,
  saveVoiceNote,
  voiceNotePath,
  VoiceNoteError,
} from "@/lib/voice-notes";
import { listMessageIdsStrict } from "@/lib/messages";
import { listBedOptions, pickVoiceBedPath, resolveBedPath, type BedOption } from "@/lib/talk-bed";
import { BassSwap } from "@/lib/bass-swap";
import { ENERGY_VERSION } from "@/lib/energy";
import { EchoOut, FilterSweep, echoDelaySec } from "@/lib/tail-fx";
import { keyClash } from "@/lib/tempo";
import { PcmDeck, SAMPLE_RATE } from "@/lib/pcm-deck";
import {
  buildProgramSchedule,
  sliceScheduleForDisplay,
} from "@/lib/program-schedule";
import {
  explainRotationPick,
  fillRotationQueue,
  getCatalog,
  getCatalogStats,
  invalidateTrackCache,
  isCatalogFromSnapshot,
  QUEUE_DISPLAY_SIZE,
  QUEUE_TARGET_SIZE,
  type CatalogEntry,
} from "@/lib/radio-playlist";
import { buildQueueSnapshot, isSnapshotEnabled, readQueueSnapshot, SnapshotWriter } from "@/lib/queue-snapshot";
import { checkTrackHealth, healthSummary, setHealthOverride } from "@/lib/track-health";
import { getWatchdogConfig, type WatchdogIssueKind, type WatchdogProbe, type WatchdogTarget } from "@/lib/watchdog";
import {
  setBroadcasting,
  updateNowPlaying,
  writeRotationState,
  type BrokenTrackInfo,
  type RadioNowPlaying,
  type TrackPlayStats,
} from "@/lib/radio-state";
import { ensureBroadcastFile } from "@/lib/remaster";
import { censor, cleanInput, containsLink, isAirSafe } from "@/lib/profanity";
import { artistGuessMatches } from "@/lib/quiz-match";
import {
  Activities,
  airSafe,
  type ActivityModeration,
  type BoardRow,
  type PublicQuestion,
} from "@/lib/activities";
import { WebPush } from "@/lib/web-push";
import {
  areSongRequestsEnabled,
  getMaxRequestQueue,
  getLibraryList,
  getRequestableTracks,
  isRequestModerationEnabled,
} from "@/lib/song-requests";
import {
  getAacBitrateKbps,
  isAacEnabled,
  isAacLowEnabled,
  isAacHiEnabled,
  getAacHiBitrateKbps,
  getAacLowBitrateKbps,
  getLazyEncoderIdleMs,
  isLazyEncodersEnabled,
  StreamEncoder,
  type StreamFormat,
} from "@/lib/stream-encoder";
import type {
  BreakState,
  DuplicateTrack,
  LibraryStats,
  LibraryStatsRow,
  ListenerRequest,
  PlaybackSegment,
  RequestStatus,
  RequestStatusView,
  QueueItemSource,
  ScheduledTrack,
  StudioQueueItem,
} from "@/lib/types";

const execFileAsync = promisify(execFile);

/** Kvíz pro posluchače na webu (otevře se, když ho moderátor vyhlásí). */
export type PublicQuiz = {
  id: string;
  /** year = hádá se rok, artist = hádá se interpret (do odhalení je všude „????“). */
  kind: QuizKind;
  /** open = sbírají se tipy, closed = uzavřeno (odpověď za chvíli), revealed = odpověď zazněla. */
  phase: "open" | "closed" | "revealed";
  artist: string;
  title: string;
  answers: number;
  result: {
    /** Správná odpověď (rok, nebo interpret). */
    answer: string;
    winners: string[];
    right: number;
    total: number;
    closest: { name: string; year: number } | null;
  } | null;
};

type QuizRound = {
  id: string;
  kind: QuizKind;
  artist: string;
  title: string;
  year: string;
  forUuid: string;
  phase: "pending" | "open" | "closed" | "revealed";
  /** Posluchači otázku slyší (status je zpožděný stejně jako stream). */
  visible: boolean;
  revealUuid?: string;
  /** Body do týdenního žebříčku už rozdané. */
  awarded?: boolean;
  answers: Map<
    string,
    {
      name: string;
      flagged: boolean;
      /** Skryto ve studiu — jméno nezazní a nedostane bod. */
      hidden?: boolean;
      year: number | null;
      guess: string;
      at: number;
      net: string;
    }
  >;
  result?: QuizResult;
};

const QUIZ_MAX_ANSWERS = 5000;
/** Schovaný interpret (kvíz na interpreta) — všude místo jména. */
const QUIZ_HIDDEN = "????";

/** Víc zařízení na jedné síti (rodina na Wi-Fi) smí tipovat, ale ne neomezeně. */
const QUIZ_PER_NETWORK = 8;
/** Kvíz nejvýš jednou za tolik minut. */
const QUIZ_GAP_MIN = 30;

export type RadioStatus = {
  nowPlaying: RadioNowPlaying | null;
  trackStartedAt: string | null;
  recentlyPlayed: RadioNowPlaying[];
  listeners: number;
  broadcasting: boolean;
  queueRemaining: number;
  sessionId: string | null;
  upcoming: RadioNowPlaying[];
  schedule: ScheduledTrack[];
  nextUp: ScheduledTrack | null;
  segment: PlaybackSegment;
  crossfadeSec: number;
  /** Stream je jeden souvislý proud — klient nemusí nic obnovovat. */
  streamEpoch: number;
  songsUntilMidsong: number;
  midsongDurationSec: number;
  midsongConfigured: boolean;
  midsongMinTracks: number;
  midsongMaxTracks: number;
  requestsEnabled: boolean;
  requestsPending: number;
  formats: { mp3: number; aac: number | null; lo?: number | null; hi?: number | null };
  /** Moderátor je ve vysílání s mikrofonem. */
  micLive: boolean;
  /** Přání čekající na schválení moderátorem. */
  moderationPending: number;
  /** Pauza na mluvené slovo. */
  breakState: BreakState;
  /** Jméno moderátora pro posluchače. */
  moderator: string | null;
  /** Moderátor se nedávno ozval (mikrofon / nastavil jméno) — jinak posluchači vidí AutoDJ. */
  moderatorOnAir: boolean;
  /** AI moderátor(ři), kteří mají teď směnu („Anna & Petr“) — null = AutoDJ. */
  aiHost: string | null;
  /** Vlastní texty do běžícího pruhu. */
  tickerMessages: string[];
  /** Kvíz na webu (null = žádný neběží). */
  quiz: PublicQuiz | null;
  bed: string;
  bedLevelDb: number;
};

type BroadcastSink = (chunk: Uint8Array) => void;

type Subscriber = {
  enqueue: (chunk: Uint8Array) => void;
  /** Přímý zápis bez kontroly pomalého klienta (burst při připojení). */
  push: (chunk: Uint8Array) => void;
  close: () => void;
};

type Output = {
  format: StreamFormat;
  encoder: StreamEncoder;
  subscribers: Set<Subscriber>;
  burst: Buffer[];
  burstBytes: number;
  bytesPerSec: number;
  /** Kdy enkodér naposledy poslal data (ms) — pro hlídač vysílání. */
  lastBytesAt: number;
  /** Líný výstup: enkodér běží jen když má posluchače (+ dobíhá RADIO_LAZY_ENCODER_IDLE_SEC). */
  lazy: boolean;
  /** Enkodér běží (u nelíného vždy true). */
  running: boolean;
  /** Líný enkodér právě nastartoval a kóduje předplněné PCM — noví posluchači čekají v `pending`. */
  warming: boolean;
  /** Kolik bajtů v burstu stačí, aby se čekající posluchači pustili. */
  warmBytes: number;
  /** Čekající posluchači → kolik sekund burstu chtějí. */
  pending: Map<Subscriber, number>;
  warmTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

/** Kolik vteřin posledního mixu (PCM) se drží pro předplnění líného enkodéru (pod limitem fronty enkodéru 30 s). */
const LAZY_PREFILL_SEC = 20;
/** Nejdéle tak dlouho čeká první posluchač na zahřátí líného enkodéru, pak dostane, co je. */
const LAZY_WARM_MAX_MS = 3000;
/** Max. skladeb k doplnění analýzy na jeden start skladby (2 vCPU — vysílání má přednost). */
const TEMPO_SCAN_PER_TRACK = 2;
/** Prodleva skenu po startu skladby — AI vstup / hlasovka na začátku skladby se tak stihne rozjet a sken ji uvidí. */
const TEMPO_SCAN_DELAY_MS = 15_000;

let lowPrioFfmpeg: { base: string; path: Promise<string> } | null = null;

/**
 * ffmpeg s nízkou prioritou pro analýzy na pozadí. Linux/macOS: wrapper skript přes `nice -n 10`
 * (exec → stejné PID, kill funguje). Windows / bez `nice` / nefunkční wrapper → obyčejný ffmpeg.
 * RADIO_ANALYSIS_NICE=0 vypne.
 */
function lowPriorityFfmpeg(ffmpeg: string): Promise<string> {
  if (lowPrioFfmpeg?.base === ffmpeg) return lowPrioFfmpeg.path;
  const resolved = (async (): Promise<string> => {
    if (process.platform === "win32" || process.env.RADIO_ANALYSIS_NICE === "0") return ffmpeg;
    const nice = ["/usr/bin/nice", "/bin/nice"].find((p) => existsSync(p));
    if (!nice) return ffmpeg;
    try {
      const dir = await mkdtemp(path.join(os.tmpdir(), "ai-radio-nice-"));
      const script = path.join(dir, "ffmpeg-nice");
      const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
      await writeFile(script, `#!/bin/sh\nexec ${q(nice)} -n 10 ${q(ffmpeg)} "$@"\n`, { mode: 0o755 });
      await chmod(script, 0o755);
      // Ověřit, že jde spustit (tmp může být noexec) — jinak zpět na obyčejný ffmpeg.
      await execFileAsync(script, ["-hide_banner", "-version"], { timeout: 10_000 });
      return script;
    } catch {
      return ffmpeg;
    }
  })();
  lowPrioFfmpeg = { base: ffmpeg, path: resolved };
  return resolved;
}

/** Výstupní vzorek nad touto úrovní (~ −60 dBFS) = ve vysílání je slyšet zvuk (hlídač). */
const AUDIBLE_PEAK = 33;
/** Příprava další skladby visí déle než toto → hlídač ji zahodí a začne znovu. */
const PREPARE_STUCK_MS = 45_000;

type TrackSource = "rotation" | "request" | "studio";

type PreparedStinger = {
  path: string;
  durationSec: number;
  deck: PcmDeck;
  gain: number;
  /** Doznívání jinglu (s) — skladba nastoupí už pod ním, ne až po tichu. */
  tailSec?: number;
};

/** Delší AI vstup na podkresu: hlas se načítá → hraje → hotovo (pak jingle a skladba). */
type TalkState = {
  /** Délka vstupu (s). */
  clipSec: number;
  stage: "loading" | "playing" | "done";
  /** Mixer frame, kdy vstup začal (pojistka na načítání hlasu). */
  since: number;
  /** Mixer frame, kdy začal znít hlas. */
  clipStart: number;
  jingle: PreparedStinger;
};

type PreparedTrack = {
  uuid: string;
  meta: RadioNowPlaying;
  path: string;
  durationSec: number;
  offsetSec: number;
  deck: PcmDeck;
  source: TrackSource;
  stinger: PreparedStinger | null;
  analysis: MixAnalysis | null;
  gain: number;
  /** Přeskočené úvodní ticho (s) — skladba nastoupí rovnou zvukem. */
  leadSec?: number;
  /** Sladění tempa: o kolik % je skladba rychlejší (+) / pomalejší (−) než originál (pro řádek v konzoli). */
  tempoPct?: number;
};

type Voice = {
  /** talk = tichý podkres pod delším vstupem AI moderátora (po něm jingle a skladba). */
  kind: "track" | "stinger" | "bed" | "talk";
  uuid: string | null;
  meta: RadioNowPlaying | null;
  path: string;
  durationSec: number;
  deck: PcmDeck;
  analysis: MixAnalysis | null;
  gain: number;
  /** Mixer frame, kterému odpovídá čas 0 v souboru. */
  startFrame: number;
  endFrame: number;
  fadeInStart: number;
  fadeInFrames: number;
  fadeOutStart: number | null;
  fadeOutFrames: number;
  /** Záložní jingle — ustoupí, jakmile je připravená skladba. */
  filler?: boolean;
  /** U jinglu: kolik sekund před koncem smí nastoupit skladba. */
  tailSec?: number;
  /** Bass-swap v přechodu (basy jen z jedné skladby). */
  bass?: BassSwap | null;
  /** Lowpass sweep na dojezdu (přechod „hard-end“). */
  sweep?: FilterSweep | null;
  /** Ozvěna posledních úderů (přechod „hard-end“); hlas se kvůli ní drží při životě. */
  echo?: EchoOut | null;
};

const KEY_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "H"];
const keyLabel = (k: { pc: number; minor: boolean }) => `${KEY_NAMES[k.pc]}${k.minor ? "m" : ""}`;

/** Mixer krok — ~23 ms. */
const BLOCK_FRAMES = 1024;
/** O kolik je mixer napřed před reálným časem (rezerva na jitter timeru). */
const LEAD_SEC = 0.2;
const HISTORY_LIMIT = 500;
/** Přechodně nepřehratelnou skladbu rotace zkusí znovu nejdřív za 30 min. */
const RETRY_LATER_MS = 30 * 60_000;
const REQUEST_COOLDOWN = 8;
const MAX_PENDING_REQUESTS = 30;
const REQUEST_LOG_LIMIT = 200;
const PENDING_REQUEST_TTL_MS = 30 * 60 * 1000;

/** Po kolika minutách se nevyřízené přání schválí samo (0 = nikdy, jen propadne). */
function getAutoApproveMs(): number {
  const raw = Number(process.env.RADIO_REQUEST_AUTO_APPROVE_MIN ?? 15);
  return Number.isFinite(raw) && raw > 0 ? raw * 60 * 1000 : 0;
}
const STINGER_TAIL_SEC = 0.15;
const SKIP_FADE_SEC = 0.8;
/** Hlas nad touto úrovní (RMS) ztlumí hudbu. ~ -42 dBFS */
const VAD_THRESHOLD = 0.008;
/** Jak dlouho po posledním slovu držet hudbu ztlumenou. */
const DUCK_HOLD_SEC = 1.2;
const DUCK_ATTACK_SEC = 0.15;
const DUCK_RELEASE_SEC = 0.9;

/** Po kolika sekundách ticha pustit záložní jingle. */
const FALLBACK_AFTER_SEC = 3;

/**
 * Delší vstup AI moderátora (> RADIO_VOICE_BED_MIN_SEC, výchozí 5 s): hlas na tichém podkresu,
 * po něm jingle a teprve pak skladba. Výchozí je vypnuto; RADIO_VOICE_BED=1 zapne.
 */
function voiceBedOn(): boolean {
  return process.env.RADIO_VOICE_BED?.trim() === "1";
}
function voiceBedMinSec(): number {
  const raw = Number(process.env.RADIO_VOICE_BED_MIN_SEC ?? 5);
  return Number.isFinite(raw) && raw >= 0 ? raw : 5;
}
/** Výsledná hlasitost podkresu pod hlasem vůči hudbě (dB, po ztlumení duckingem). RADIO_VOICE_BED_DB. */
function voiceBedDb(): number {
  const raw = Number(process.env.RADIO_VOICE_BED_DB ?? -24);
  return Number.isFinite(raw) ? Math.min(-12, Math.max(-40, raw)) : -24;
}
const VOICE_BED_FADE_IN_SEC = 0.4;
const VOICE_BED_FADE_OUT_SEC = 0.6;
/** Kolik sekund před koncem skladby začne hlas (dohrávající skladba doběhne pod ním). */
const TALK_LEAD_SEC = 1.2;
const TALK_LEAD_MAX_SEC = 2.5;
/** Od kolika sekund před koncem skladby se rozhoduje (delší než nejdelší přechod, ať ho nepředběhne). */
const TALK_DECIDE_SEC = 20;

/**
 * Kolik sekund zvuku dostane posluchač hned po připojení. Přehrávač pak hraje
 * tolik sekund „za živým vysíláním“ a má stejně velkou zásobu — krátký výpadek
 * signálu (tunel, výtah, přepnutí Wi-Fi → data) tak přečká bez ticha.
 */
function getBurstSec(): number {
  const raw = Number(process.env.RADIO_BURST_SEC ?? 8);
  return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 20) : 8;
}

/** Kolik vteřin zvuku drží server pro každou kvalitu (pro burst i přepnutí kvality). */
const RING_SEC = 25;

/** Co hrát, když není co hrát (prázdná fronta, chyba přípravy). */
function getFallbackPaths(midsongPaths: string[]): string[] {
  const raw = process.env.RADIO_FALLBACK_PATH?.trim();
  const out: string[] = [];
  if (raw) {
    for (const part of raw.split(",")) {
      const p = part.trim();
      if (!p) continue;
      const resolved = existsSync(p)
        ? path.resolve(p)
        : path.join(process.cwd(), p);
      if (existsSync(resolved)) out.push(resolved);
    }
    return out;
  }
  const station = path.join(process.cwd(), "public", "jingle.mp3");
  if (existsSync(station)) out.push(station);
  return out.length ? out : midsongPaths;
}

const secToFrames = (sec: number) => Math.max(0, Math.round(sec * SAMPLE_RATE));

function toPublic(entry: CatalogEntry, requested = false): RadioNowPlaying {
  return {
    uuid: entry.uuid,
    title: entry.title,
    artist: entry.artist,
    album: entry.album,
    year: entry.year,
    thumbnail: entry.thumbnail,
    durationSec: entry.durationSec,
    ...(requested ? { requested: true } : {}),
  };
}

/**
 * Rádiový engine postavený jako vysílací pult:
 *
 *   dekodéry (PcmDeck) → mixer (chytrý crossfade / jingle / skip fade, gain) → enkodéry (MP3, AAC) → posluchači
 *
 * Mixer běží na hodinách podle počtu vzorků, takže tempo je přesné a stream je
 * jeden souvislý proud bez mezer mezi skladbami.
 */
/** Kolik minut před předávkou směny AI mlčí (běžné vstupy, zprávy). */
const HANDOVER_QUIET_MIN = 15;

/** Zprávy v celou jen každou N-tou hodinu (AI_DJ_NEWS_EVERY_H, výchozí 3). */
function newsEveryH(): number {
  return Math.max(1, Number(process.env.AI_DJ_NEWS_EVERY_H ?? 3) || 3);
}

export class RadioEngine implements WatchdogTarget {
  private outputs = new Map<StreamFormat, Output>();
  /** Hlídač vysílání: kdy byl ve výstupu zvuk, kdy hrál program, kdy engine nastartoval. */
  private lastAudibleAt = 0;
  private lastProgramAt = 0;
  /**
   * Knihovna stanice je prázdná (nová stanice, čeká na první import) — záložní jingle je pak
   * očekávaný stav: hlídač nerestartuje, alert ani varování se neopakují.
   */
  private libraryEmpty = false;
  private libraryEmptyLoggedAt = 0;
  private broadcastStartedAt = 0;
  private wdDeck: PcmDeck | null = null;
  private wdUnderruns = 0;
  /** Dekodér hrající skladby od minulé sondy podtekl (nedodává data). */
  private wdMainStalled = false;
  private prepareGen = 0;
  private preparingStartedAt = 0;
  /** Záchranná fronta na disku (queue-snapshot.ts). */
  private snapshotWriter = new SnapshotWriter(() => this.buildSnapshot());
  private sinks = new Set<BroadcastSink>();
  private ffmpegPath: string | null = null;
  private pumpTimer: ReturnType<typeof setInterval> | null = null;
  private requestTimer: ReturnType<typeof setInterval> | null = null;
  /** Plánovač + vzorkování posluchačů (každých 20 s). */
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private clockTicks = 0;
  private listenerStats = new ListenerStats();
  /** AI moderátor — vstup připravený dopředu pro začátek další skladby. */
  private aiDj = new AiDj();
  private djTracks = 0;
  /** Po kolika skladbách přijde další AI vstup (losuje se v rozsahu z nastavení). */
  private djGap: number | null = null;
  /** Předem vylosované další rozestupy AI vstupů — fronta ve studiu ukazuje přesný plán. */
  private djPlan: number[] = [];
  private djRound = 0;
  private djClip: {
    id: string;
    forUuid: string;
    outroSec?: number;
    /** Délka namluveného vstupu (s) — delší dostane podkres a po něm jingle. */
    durationSec?: number;
  } | null = null;
  /** Připravený podkres + jingle pro delší AI vstup (hlas → jingle → skladba). */
  private talkKit: { bed: PreparedStinger | null; jingle: PreparedStinger | null } = {
    bed: null,
    jingle: null,
  };
  private talkKitPreparing = false;
  private talkKitFailedAt = 0;
  /** Právě běžící vstup na podkresu. */
  private talk: TalkState | null = null;
  /** Vstup, u kterého už padlo „bez podkresu“ (zalogováno jednou, dál starý průběh). */
  private talkSkipId: string | null = null;
  /** Vstup už zazněl přes konec předchozí skladby (clip je pryč) — kvíz u téhle skladby se má otevřít. */
  private djAiredEarlyFor: string | null = null;
  /** Kvíz: otázka zazní na začátku písničky, tipy z webu během ní, odpověď hned po ní. */
  private quiz: QuizRound | null = null;
  private lastQuizAt = 0;
  /** Týdenní žebříček kvízu a otázka dne. */
  private activities = new Activities();
  /** Upozornění „kvíz právě začal“ (Web Push do nainstalované aplikace / prohlížeče). */
  readonly push = new WebPush();
  /** Hodina, ve které už zazněly zprávy v celou („2026-11-06 20“). */
  private djHourlyKey: string | null = null;
  /** Kdy naposled zazněly zprávy (běžné i v celou) — aby nešly dvoje za sebou. */
  private lastNewsAt = 0;
  /** Kdy naposled zazněl sport (nejdřív zase za 90 min). */
  private lastSportAt = 0;
  /** Od kdy čeká předávka směny, než bude moct AI mluvit. */
  private shiftPendingSince: number | null = null;
  private handoverRetries = 0;
  private djUsedNotes = new Set<string>();
  private djClipLabel: string | null = null;
  private schedule: ScheduleEntry[] = [];
  private clockStart = 0;
  private frame = 0;
  private started = false;

  private main: Voice | null = null;
  private tails: Voice[] = [];
  private next: PreparedTrack | null = null;
  private preparing: Promise<void> | null = null;
  private preparingUuid: string | null = null;
  private nextFadeInSec = 0.02;
  private silentSince = 0;
  private fallbackPaths: string[] = [];

  private queue: string[] = [];
  private requests: string[] = [];
  private history: string[] = [];
  private lastPlayedUuid: string | null = null;
  private playStats: Record<string, TrackPlayStats> = {};
  private requestLog: ListenerRequest[] = [];

  // Pauza na mluvené slovo + podkres
  private breakState: BreakState = "none";
  private breakNow = false;
  private breakResume = false;
  private bedChoice = "builtin";
  private bedLevelDb = -10;
  private bedPrepared: PreparedStinger | null = null;
  /** Rozběhnutá příprava podkresu (souběžná volání čekají na ni). */
  private bedPreparing: Promise<void> | null = null;
  private brokenInfo: Record<string, BrokenTrackInfo> = {};
  /** Skladby, které nejde přehrát — rotace je přeskočí až do restartu. */
  private broken = new Set<string>();
  /** Přechodně nepřehratelné (dekodér nenaběhl, sonda selhala) — rotace je přeskočí jen do uvedeného času. */
  private retryLater = new Map<string, number>();
  /** Časovače na pozadí ze start() (žánry, úklid hlasovek) — stop() je ruší. */
  private bgTimers: ReturnType<typeof setTimeout>[] = [];
  /** Chyby v časovači mixeru (místo pádu procesu ticho, log jen občas). */
  private pumpErrors = 0;
  private pumpErrorLoggedAt = 0;

  private announceTimers = new Set<ReturnType<typeof setTimeout>>();
  private mixedSegment: PlaybackSegment = "song";

  // Mikrofon moderátora + ducking hudby
  private mic: MicInput | null = null;
  private duckGain = 1;
  private duckHoldUntil = 0;
  private duckLevel = Math.pow(10, -14 / 20);
  private micGain = 1;
  private micMixedLive = false;
  private micLive = false;
  private voiceClip: PcmDeck | null = null;
  /** Hlasitost a ztlumení hudby pro aktuální klip (AI v noci tišeji, hudba níž). */
  private clipGain = 1;
  private clipNight = false;
  /**
   * Přání s hlasovkou: skladba počká — nejdřív hlasovka, pak odpověď AI a skladba
   * pomalu naběhne pod konec odpovědi.
   */
  private voiceIntro: {
    uuid: string;
    requestId: string;
    stage: "wait" | "voice" | "reply";
    busy: boolean;
    since: number;
    voiceEndedAt: number | null;
    replyEndFrame: number | null;
  } | null = null;
  /** Připravené odpovědi AI na hlasovky přání (id přání → vstup). */
  private voiceReplies = new Map<
    string,
    {
      done: boolean;
      seg: { id: string; label: string; durationSec: number } | null;
    }
  >();
  /** Hlasovky, které už zazněly před skladbou (nepouštět znovu na začátku). */
  private introHandled = new Set<string>();
  private moderator: string | null = null;
  /** Kdy moderátor naposledy mluvil nebo se přihlásil jménem (0 = od startu ne). */
  private hostActiveAt = 0;
  /** Konzole: posluchači (poslední zalogovaná hodnota a čas), špička dne, podtečení dekodéru, zdraví. */
  private logListeners = 0;
  private logListenersAt = 0;
  private logPeak: { date: string; n: number } = { date: "", n: 0 };
  private logUnderruns = 0;
  private logUnderrunDeck: PcmDeck | null = null;
  private logUnderrunBase = 0;
  private logHealthAt = 0;
  /** Přímý odposlech pro studio (mono PCM bez mikrofonu — moderátor se neslyší s ozvěnou). */
  private monitors = new Set<(pcm: Int16Array) => void>();
  private tickerMessages: string[] = [];

  private durationCache = new Map<string, number>();
  private midsongConfig: MidsongConfig = {
    paths: [],
    minTracks: 3,
    maxTracks: 6,
    chance: 1,
    fadeSec: 4,
  };
  private midsongCountdown = 0;
  /** Předem vylosované další rozestupy jinglů. */
  private midsongPlan: number[] = [];
  private midsongDurationSec = 6;

  private upcomingCache: RadioNowPlaying[] = [];
  private scheduleCache: ScheduledTrack[] = [];
  private currentSegment: PlaybackSegment = "song";
  private lastStatusKey = "";

  nowPlaying: RadioNowPlaying | null = null;
  trackStartedAt: string | null = null;
  recentlyPlayed: RadioNowPlaying[] = [];
  sessionId: string | null = null;

  onStatusChange: ((status: RadioStatus) => void) | null = null;

  get listenerCount(): number {
    let n = 0;
    for (const out of this.outputs.values()) n += out.subscribers.size + out.pending.size;
    return n;
  }

  // ───────────────────────── status ─────────────────────────

  private upcomingIds(): string[] {
    const ids: string[] = [];
    const push = (id: string | null | undefined) => {
      if (id && !ids.includes(id)) ids.push(id);
    };
    push(this.next?.uuid ?? this.preparingUuid);
    for (const id of this.requests) push(id);
    for (const id of this.queue) push(id);
    return ids;
  }

  get queueRemaining(): number {
    return this.upcomingIds().length;
  }

  /** Stejná sémantika jako buildProgramSchedule: 1 = stinger před další skladbou. */
  private get songsUntilMidsong(): number {
    if (this.next) return this.next.stinger ? 1 : this.midsongCountdown + 1;
    return Math.max(1, this.midsongCountdown);
  }

  /** Kvíz na interpreta běží → skladba, jejíž interpret je schovaný. */
  private hiddenArtistUuid(): string | null {
    const q = this.quiz;
    return q && q.kind === "artist" && q.phase !== "revealed" ? q.forUuid : null;
  }

  /** Kvíz na rok běží → skladba, jejíž rok se nesmí prozradit (stav ani knihovna). */
  private hiddenYearUuid(): string | null {
    const q = this.quiz;
    return q && q.kind === "year" && q.phase !== "revealed" ? q.forUuid : null;
  }

  private masked<T extends { uuid: string; artist: string; thumbnail?: string | null; album?: string | null; year?: string | null }>(
    t: T,
  ): T {
    const hide = this.hiddenArtistUuid();
    // Obal často nese jméno interpreta → taky pryč (přehrávač ukáže logo).
    if (hide && t.uuid === hide) return { ...t, artist: QUIZ_HIDDEN, thumbnail: null, album: null };
    if (t.year && t.uuid === this.hiddenYearUuid()) return { ...t, year: null };
    return t;
  }

  getStatus(): RadioStatus {
    const st = this.rawStatus();
    if (!this.hiddenArtistUuid() && !this.hiddenYearUuid()) return st;
    return {
      ...st,
      nowPlaying: st.nowPlaying && this.masked(st.nowPlaying),
      recentlyPlayed: st.recentlyPlayed.map((t) => this.masked(t)),
      upcoming: st.upcoming.map((t) => this.masked(t)),
      schedule: st.schedule.map((t) => this.masked(t)),
      nextUp: st.nextUp && this.masked(st.nextUp),
    };
  }

  private rawStatus(): RadioStatus {
    return {
      nowPlaying: this.nowPlaying,
      trackStartedAt: this.trackStartedAt,
      recentlyPlayed: this.recentlyPlayed.filter(
        (t) => t.uuid !== this.nowPlaying?.uuid,
      ),
      listeners: this.listenerCount,
      broadcasting: this.started,
      queueRemaining: this.queueRemaining,
      sessionId: this.sessionId,
      upcoming: this.upcomingCache.slice(0, QUEUE_DISPLAY_SIZE),
      schedule: sliceScheduleForDisplay(this.scheduleCache, QUEUE_DISPLAY_SIZE),
      nextUp: this.scheduleCache[0] ?? null,
      segment: this.currentSegment,
      crossfadeSec: getCrossfadeSec(),
      streamEpoch: 0,
      songsUntilMidsong: this.songsUntilMidsong,
      midsongDurationSec: this.midsongDurationSec,
      midsongConfigured: this.midsongConfig.paths.length > 0,
      midsongMinTracks: this.midsongConfig.minTracks,
      midsongMaxTracks: this.midsongConfig.maxTracks,
      requestsEnabled: areSongRequestsEnabled(),
      requestsPending: this.requests.length,
      micLive: this.micLive,
      moderationPending: this.pendingRequests.length,
      breakState: this.breakState,
      moderator: this.moderator,
      moderatorOnAir: this.isModeratorOnAir(),
      aiHost: this.currentAiHost(),
      tickerMessages: this.tickerMessages,
      quiz: this.publicQuiz(),
      bed: this.bedChoice,
      bedLevelDb: this.bedLevelDb,
      formats: {
        mp3: Math.floor(getStreamBitrate() / 1000),
        aac: this.outputs.has("aac") ? getAacBitrateKbps() : null,
        lo: this.outputs.has("aac-lo") ? getAacLowBitrateKbps() : null,
        hi: this.outputs.has("aac-hi") ? getAacHiBitrateKbps() : null,
      },
    };
  }

  private async refreshProgramCache(): Promise<void> {
    const catalog = await getCatalog();
    const requested = new Set(this.requests);
    this.upcomingCache = this.upcomingIds()
      .map((id) => {
        const entry = catalog.get(id);
        if (!entry) return null;
        const isRequest =
          requested.has(id) ||
          (this.next?.uuid === id && this.next.source === "request");
        const pub = toPublic(entry, isRequest);
        if (this.next?.uuid === id) pub.durationSec = this.next.durationSec;
        return pub;
      })
      .filter((t): t is RadioNowPlaying => t !== null);

    this.scheduleCache = buildProgramSchedule({
      nowPlaying: this.nowPlaying,
      trackStartedAt: this.trackStartedAt,
      upcoming: this.upcomingCache,
      crossfadeSec: getCrossfadeSec(),
      songsUntilMidsong: this.songsUntilMidsong,
      stingerEveryAvg:
        (this.midsongConfig.minTracks + this.midsongConfig.maxTracks) / 2,
      stingerSec: this.midsongDurationSec,
      showStingers: this.midsongConfig.paths.length > 0,
      stingerLabel: "Jingle",
    });
  }

  private emitStatus(force = false): void {
    const key = [
      this.nowPlaying?.uuid ?? "",
      this.trackStartedAt ?? "",
      this.upcomingIds().join(","),
      this.currentSegment,
      String(this.songsUntilMidsong),
      String(this.micLive),
      String(this.pendingRequests.length),
      this.breakState,
      this.currentAiHost() ?? "",
      this.quiz?.visible ? this.quiz.phase : "",
    ].join("|");
    if (!force && key === this.lastStatusKey) return;
    this.lastStatusKey = key;

    void this.refreshProgramCache()
      .catch(() => {})
      .then(() => this.onStatusChange?.(this.getStatus()))
      // Chyba v posluchači stavu nesmí skončit jako unhandled rejection (shodí proces).
      .catch((err: unknown) => console.warn("[radio] Rozeslání stavu selhalo:", err));
  }

  /** Škrcení rozesílání počtu posluchačů — max. 1× za sekundu a jen při změně počtu. */
  private listenersEmitTimer: ReturnType<typeof setTimeout> | null = null;
  private listenersEmittedAt = 0;
  private listenersEmittedCount = -1;

  private emitListeners(): void {
    if (this.listenersEmitTimer) return;
    const wait = Math.max(0, this.listenersEmittedAt + 1000 - Date.now());
    this.listenersEmitTimer = setTimeout(() => {
      this.listenersEmitTimer = null;
      const n = this.listenerCount;
      if (n === this.listenersEmittedCount) return;
      this.listenersEmittedAt = Date.now();
      this.listenersEmittedCount = n;
      try {
        this.onStatusChange?.(this.getStatus());
      } catch (err) {
        console.warn("[radio] Rozeslání počtu posluchačů selhalo:", err);
      }
    }, wait);
    this.listenersEmitTimer.unref?.();
  }

  /**
   * Posluchači slyší mixer se zpožděním (burst + buffer přehrávače),
   * takže změny "právě hraje" posíláme o stejnou dobu později.
   */
  private announce(fn: () => void | Promise<void>): void {
    // Text a obálka nesmí zaostávat za zvukem: o ANNOUNCE_TRIM_SEC dřív než plná zásoba přehrávače
    // (přehrávač po přepnutí kvality má zásobu menší, takže plné zpoždění se pak jevilo jako pozdní titulek).
    const trim = Math.max(0, Number(process.env.RADIO_ANNOUNCE_TRIM_SEC ?? 3) || 0);
    const delay = Math.max(1000, (getBurstSec() - trim) * 1000 + LEAD_SEC * 1000 + 300);
    const timer = setTimeout(() => {
      this.announceTimers.delete(timer);
      void Promise.resolve(fn()).catch((err: unknown) =>
        console.warn("[radio] announce selhal:", err),
      );
    }, delay);
    this.announceTimers.add(timer);
  }

  getIcyArt(): string {
    const t = this.nowPlaying?.thumbnail;
    return typeof t === "string" ? t : "";
  }

  getIcyTitle(): string {
    if (!this.nowPlaying) return "";
    return `${this.masked(this.nowPlaying).artist} - ${this.nowPlaying.title}`;
  }

  // ───────────────────────── posluchači ─────────────────────────

  hasFormat(format: StreamFormat): boolean {
    return this.outputs.has(format);
  }

  /**
   * @param burstSec kolik sekund z bufferu poslat hned (výchozí RADIO_BURST_SEC) —
   *   přehrávač při změně kvality pošle, kolik má zrovna v zásobě, ať navazuje plynule.
   */
  subscribe(
    format: StreamFormat = "mp3",
    burstSec: number = getBurstSec(),
  ): ReadableStream<Uint8Array> {
    const out =
      this.outputs.get(format) ??
      (format === "aac-lo" || format === "aac-hi" ? this.outputs.get("aac") : undefined) ??
      this.outputs.get("mp3");
    let subscriber!: Subscriber;

    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          let closed = false;
          subscriber = {
            enqueue: (chunk) => {
              if (closed) return;
              // Pomalý klient (desítky sekund pozadu) — odpojit, ať nežere paměť.
              if (
                controller.desiredSize !== null &&
                controller.desiredSize < -1500
              ) {
                this.unsubscribe(subscriber);
                return;
              }
              try {
                controller.enqueue(chunk);
              } catch {
                this.unsubscribe(subscriber);
              }
            },
            push: (chunk) => {
              if (closed) return;
              try {
                controller.enqueue(chunk);
              } catch {
                this.unsubscribe(subscriber);
              }
            },
            close: () => {
              if (closed) return;
              closed = true;
              try {
                controller.close();
              } catch {
                // already closed
              }
            },
          };
          if (!out) {
            subscriber.close();
            return;
          }
          // Líný výstup: posluchač ruší odpočet vypnutí, případně enkodér probudí.
          this.cancelIdle(out);
          if (out.lazy && !out.running) this.wakeOutput(out);
          if (out.warming) {
            // Enkodér ještě dohání předplněné PCM — posluchač počká (spojení otevřené, žádná chyba),
            // burst dostane, až ho bude dost (nejdéle LAZY_WARM_MAX_MS).
            out.pending.set(subscriber, burstSec);
          } else {
            this.attachSubscriber(out, subscriber, burstSec);
          }
          this.emitListeners();
        },
        cancel: () => {
          this.unsubscribe(subscriber);
        },
      },
      { highWaterMark: 64 },
    );
  }

  private unsubscribe(subscriber: Subscriber): void {
    subscriber.close();
    for (const out of this.outputs.values()) {
      const a = out.subscribers.delete(subscriber);
      const b = out.pending.delete(subscriber);
      if (a || b) {
        this.emitListeners();
        this.scheduleIdle(out);
      }
    }
  }

  /** Burst-on-connect + zařazení mezi živé posluchače. */
  private attachSubscriber(out: Output, subscriber: Subscriber, burstSec: number): void {
    // Pár sekund z bufferu → přehrávání startuje hned a přehrávač má zásobu na krátké výpadky signálu.
    const want = Math.max(0, Math.min(burstSec, RING_SEC)) * out.bytesPerSec;
    let from = out.burst.length;
    let bytes = 0;
    while (from > 0 && bytes < want) {
      from -= 1;
      bytes += out.burst[from]!.length;
    }
    for (let i = from; i < out.burst.length; i++) {
      subscriber.push(new Uint8Array(out.burst[i]!));
    }
    out.subscribers.add(subscriber);
  }

  private cancelIdle(out: Output): void {
    if (out.idleTimer) clearTimeout(out.idleTimer);
    out.idleTimer = null;
  }

  /** Líný výstup bez posluchačů → po RADIO_LAZY_ENCODER_IDLE_SEC enkodér zastavit. */
  private scheduleIdle(out: Output): void {
    if (!out.lazy || !out.running || out.idleTimer) return;
    if (out.subscribers.size || out.pending.size) return;
    out.idleTimer = setTimeout(() => {
      out.idleTimer = null;
      // Mezitím se někdo připojil, nebo výstup už neplatí (stop / nový start).
      if (out.subscribers.size || out.pending.size) return;
      if (this.outputs.get(out.format) !== out) return;
      this.sleepOutput(out);
    }, getLazyEncoderIdleMs());
    out.idleTimer.unref?.();
  }

  private newEncoder(out: Output): StreamEncoder {
    // Rámce jen od aktuálního enkodéru výstupu — dobíhající starý (po stop) se zahodí.
    const enc: StreamEncoder = new StreamEncoder(
      this.ffmpegPath!,
      (frames) => {
        if (out.encoder === enc && out.running) this.onEncodedFrames(out.format, frames);
      },
      out.format,
    );
    return enc;
  }

  /** Probudit líný enkodér: spustit a předplnit posledními vteřinami mixu (burst pro prvního posluchače). */
  private wakeOutput(out: Output): void {
    if (!this.ffmpegPath || out.running) return;
    this.cancelIdle(out);
    out.burst = [];
    out.burstBytes = 0;
    out.encoder = this.newEncoder(out);
    out.running = true;
    out.lastBytesAt = Date.now();
    out.encoder.start();
    // Předplnění: PCM, které už slyší ostatní kvality → první posluchač má hned burst
    // a stejné zpoždění vůči „právě hraje“ jako u běžících enkodérů.
    let frames = 0;
    for (const pcm of this.pcmRing) {
      out.encoder.write(pcm);
      frames += pcm.length / 2;
    }
    out.warmBytes = Math.floor((frames / SAMPLE_RATE) * out.bytesPerSec * 0.85);
    out.warming = true;
    if (out.warmTimer) clearTimeout(out.warmTimer);
    out.warmTimer = setTimeout(() => this.finishWarmup(out), LAZY_WARM_MAX_MS);
    radioLog("◉", c.dim(`enkodér ${out.format.toUpperCase()} spuštěn (posluchač)`));
  }

  /** Zahřátí hotové (nebo vypršelo) → čekající posluchači dostanou burst a jdou živě. */
  private finishWarmup(out: Output): void {
    if (out.warmTimer) clearTimeout(out.warmTimer);
    out.warmTimer = null;
    if (!out.warming) return;
    out.warming = false;
    const waiting = [...out.pending];
    out.pending.clear();
    for (const [sub, burstSec] of waiting) this.attachSubscriber(out, sub, burstSec);
  }

  /** Uspat líný enkodér (žádný posluchač). Buffer se zahodí — příští probuzení předplní čerstvý. */
  private sleepOutput(out: Output): void {
    if (!out.lazy || !out.running) return;
    this.cancelIdle(out);
    if (out.warmTimer) clearTimeout(out.warmTimer);
    out.warmTimer = null;
    out.warming = false;
    out.running = false;
    out.encoder.stop();
    out.burst = [];
    out.burstBytes = 0;
    radioLog("◌", c.dim(`enkodér ${out.format.toUpperCase()} uspán (bez posluchačů)`));
  }

  /** Posledních LAZY_PREFILL_SEC mixu — jen když existuje líný výstup. */
  private pcmRing: Int16Array[] = [];
  private pcmRingFrames = 0;
  private hasLazyOutputs = false;

  private pushPcmRing(pcm: Int16Array): void {
    this.pcmRing.push(pcm);
    this.pcmRingFrames += pcm.length / 2;
    const limit = LAZY_PREFILL_SEC * SAMPLE_RATE;
    while (this.pcmRing.length > 1 && this.pcmRingFrames - this.pcmRing[0]!.length / 2 >= limit) {
      this.pcmRingFrames -= this.pcmRing.shift()!.length / 2;
    }
  }

  /** Trvalý výstup (Icecast source, MP3) — nepočítá se jako HTTP posluchač. */
  attachSink(sink: BroadcastSink): () => void {
    this.sinks.add(sink);
    return () => {
      this.sinks.delete(sink);
    };
  }

  private onEncodedFrames(format: StreamFormat, frames: Buffer): void {
    const out = this.outputs.get(format);
    if (!out) return;
    out.lastBytesAt = Date.now();
    const data = new Uint8Array(frames);
    for (const sub of out.subscribers) sub.enqueue(data);
    if (format === "mp3") {
      for (const sink of this.sinks) {
        try {
          sink(data);
        } catch {
          // rozbitý sink (např. zavřený Icecast pipe)
        }
      }
    }

    const limit = Math.floor(out.bytesPerSec * Math.max(RING_SEC, getBurstSec()));
    out.burst.push(Buffer.from(frames));
    out.burstBytes += frames.length;
    while (
      out.burst.length > 1 &&
      out.burstBytes - out.burst[0]!.length >= limit
    ) {
      out.burstBytes -= out.burst.shift()!.length;
    }
    // Líný enkodér dokódoval předplnění → pustit čekající posluchače.
    if (out.warming && out.burstBytes >= out.warmBytes) this.finishWarmup(out);
  }

  /** @param lazy true = enkodér se spustí až s prvním posluchačem (AAC kvality). */
  private startOutput(format: StreamFormat, lazy = false): void {
    const out: Output = {
      format,
      encoder: null as unknown as StreamEncoder,
      subscribers: new Set(),
      burst: [],
      burstBytes: 0,
      bytesPerSec: 0,
      lastBytesAt: Date.now(),
      lazy,
      running: false,
      warming: false,
      warmBytes: 0,
      pending: new Map(),
      warmTimer: null,
      idleTimer: null,
    };
    out.encoder = this.newEncoder(out);
    out.bytesPerSec = (out.encoder.bitrateKbps * 1000) / 8;
    this.outputs.set(format, out);
    if (lazy) {
      this.hasLazyOutputs = true;
      return;
    }
    out.running = true;
    out.encoder.start();
  }

  /** Hlídač: zabít a znovu spustit enkodér jedné kvality (posluchači i buffer zůstávají). Uspaný líný se nechá spát. */
  private restartOutput(format: StreamFormat): void {
    const out = this.outputs.get(format);
    if (!out || !this.ffmpegPath || !out.running) return;
    out.encoder.stop();
    out.encoder = this.newEncoder(out);
    out.lastBytesAt = Date.now();
    out.encoder.start();
  }

  // ───────────────────────── start / stop ─────────────────────────

  async start(): Promise<void> {
    this.ffmpegPath = await resolveFfmpeg();
    if (!this.ffmpegPath) {
      throw new Error("ffmpeg nenalezen — rádio bez něj nemůže vysílat.");
    }

    const boot = await setBroadcasting(true);
    this.sessionId = boot.sessionId;
    this.nowPlaying = boot.nowPlaying;
    this.trackStartedAt = boot.trackStartedAt;
    this.recentlyPlayed = boot.recentlyPlayed ?? [];
    this.lastPlayedUuid = boot.lastPlayedUuid ?? null;
    this.playStats = boot.playStats ?? {};
    this.brokenInfo = boot.brokenTracks ?? {};
    this.requestLog = boot.requestLog ?? [];
    this.moderator = boot.moderator ?? null;
    await this.listenerStats.load();
    this.aiDj.listenedShare = (hour) => this.listenerStats.listenedShare(hour);
    await this.aiDj.load();
    await this.activities.load();
    await loadGenres();
    // Žánry: první dávka po minutě, pak každých 10 minut, dokud knihovna nemá všechno.
    this.clearBgTimers();
    this.bgTimers.push(setTimeout(() => void this.classifyGenresTick(), 60_000));
    const genreTimer = setInterval(() => void this.classifyGenresTick(), 10 * 60_000);
    genreTimer.unref?.();
    this.bgTimers.push(genreTimer);
    this.schedule = await loadSchedule();
    this.tickerMessages = boot.tickerMessages ?? [];
    // Úklid hlasovek při startu a pak každou hodinu (stáří, strop složky, sirotci mimo seznam).
    void this.cleanupVoice();
    const voiceTimer = setInterval(() => void this.cleanupVoice(), 60 * 60_000);
    voiceTimer.unref?.();
    this.bgTimers.push(voiceTimer);

    // Knihovna se nenačte ani ze snapshotu → start i tak (prázdný katalog), rotace to zkusí znovu.
    const catalog = await getCatalog().catch((err: unknown) => {
      radioLog.err("Knihovnu nejde načíst", `${(err instanceof Error ? err.message : String(err)).slice(0, 140)} · zkusím znovu při další skladbě`);
      return new Map<string, CatalogEntry>();
    });
    this.libraryEmpty = catalog.size === 0;
    if (this.libraryEmpty && getCatalogStats().stationExcluded > 0) {
      radioLog.warn(
        `Žádné skladby pro tuto stanici (${getCatalogStats().stationExcluded} ve sdílené knihovně jsou pro jiné stanice)`,
        "hraje záložní program — označ skladby ve studiu nebo importuj",
      );
    }
    // Záchranná fronta: radio-state.json je prázdný/poškozený nebo knihovna nejde → poslední známé pořadí.
    // RADIO_QUEUE_SNAPSHOT=0 vypíná zápis i čtení — starý soubor z dřívějška pak nesmí nic vracet.
    const snap = isSnapshotEnabled() ? await readQueueSnapshot() : null;
    const fromSnapshot = isCatalogFromSnapshot();
    this.requests = (
      boot.listenerRequests?.length ? boot.listenerRequests : (snap?.requests ?? [])
    ).filter((id) => catalog.has(id));
    this.history = (
      boot.rotationHistory?.length
        ? boot.rotationHistory
        : this.recentlyPlayed.length
          ? this.recentlyPlayed.map((t) => t.uuid)
          : (snap?.history ?? [])
    ).slice(0, HISTORY_LIMIT);
    // Frontu plánujeme vždy znovu — uložená může být ze starší relace a
    // nevěděla by, co hrálo mezitím (rozestupy interpretů). Výjimka: knihovna nejde načíst,
    // pak hraje poslední známé pořadí ze snapshotu.
    this.queue = fromSnapshot && snap ? snap.queue.filter((id) => catalog.has(id)) : [];
    if (fromSnapshot) {
      radioLog(
        "⚠",
        c.yellow(`Knihovna nejde načíst — hraji záchrannou frontu (${catalog.size} skladeb, fronta ${this.queue.length})`),
      );
    }

    this.midsongConfig = getMidsongConfig();
    this.midsongCountdown = randomMidsongInterval(this.midsongConfig);
    const firstMidsong = this.midsongConfig.paths[0];
    if (firstMidsong) {
      const a = await getMixAnalysis(this.ffmpegPath, firstMidsong);
      this.midsongDurationSec = a?.playEnd || 6;
    }
    this.fallbackPaths = getFallbackPaths(this.midsongConfig.paths);

    // MP3 (Icecast / FiveM / výchozí) běží vždy; AAC kvality líně — až s prvním posluchačem
    // (2 vCPU: každý ffmpeg enkodér stojí CPU). RADIO_LAZY_ENCODERS=0 = všechny trvale jako dřív.
    const lazy = isLazyEncodersEnabled();
    this.hasLazyOutputs = false;
    this.pcmRing = [];
    this.pcmRingFrames = 0;
    try {
      this.startOutput("mp3");
      if (isAacEnabled()) this.startOutput("aac", lazy);
      if (isAacLowEnabled()) this.startOutput("aac-lo", lazy);
      if (isAacHiEnabled()) this.startOutput("aac-hi", lazy);
      this.started = true;
      this.broadcastStartedAt = Date.now();
      this.lastAudibleAt = this.broadcastStartedAt;
      this.lastProgramAt = this.broadcastStartedAt;
      this.startPump();
    } catch (err) {
      // Nevysílá se — nenechat běžet rozjeté enkodéry / časovače (volající start zopakuje restartem).
      await this.stop().catch(() => {});
      throw err;
    }

    // Od teď mixer vysílá — chyba navázání ani výpisu nesmí start shodit (hraje se dál od nové skladby).
    // Navázat tam, kde rádio skončilo (když restart přišel uprostřed skladby).
    const resumed = await this.tryResume(
      boot.nowPlaying?.uuid,
      boot.trackStartedAt,
    ).catch((err: unknown) => {
      console.warn("[radio] Navázání po restartu selhalo:", err instanceof Error ? err.message : err);
      return false;
    });
    if (!resumed) this.nowPlaying = null;

    await this.refillQueue();
    await this.logStartup().catch((err: unknown) => {
      console.warn("[radio] Výpis startu selhal:", err instanceof Error ? err.message : err);
    });
    void this.prepareNext();
    this.emitStatus(true);
  }

  private async tryResume(
    uuid: string | undefined,
    startedAt: string | null,
  ): Promise<boolean> {
    if (!uuid || !startedAt) return false;
    const startedMs = Date.parse(startedAt);
    if (!Number.isFinite(startedMs)) return false;
    const elapsed = (Date.now() - startedMs) / 1000;
    if (elapsed < 0 || elapsed > 30 * 60) return false;

    const prepared = await this.prepareTrack(uuid, "rotation", elapsed);
    if (!prepared) return false;
    if (elapsed > prepared.durationSec - 20) {
      this.disposePrepared(prepared);
      return false;
    }
    this.next = prepared;
    this.nextFadeInSec = 1.5;
    return true;
  }

  private clearBgTimers(): void {
    for (const t of this.bgTimers) clearTimeout(t);
    this.bgTimers = [];
  }

  async stop(): Promise<void> {
    this.started = false;
    this.clearBgTimers();
    if (this.pumpTimer) clearInterval(this.pumpTimer);
    this.pumpTimer = null;
    if (this.requestTimer) clearInterval(this.requestTimer);
    this.requestTimer = null;
    if (this.clockTimer) clearInterval(this.clockTimer);
    this.clockTimer = null;
    void this.listenerStats.save().catch(() => {});
    for (const t of this.announceTimers) clearTimeout(t);
    this.announceTimers.clear();
    for (const out of this.outputs.values()) {
      this.cancelIdle(out);
      if (out.warmTimer) clearTimeout(out.warmTimer);
      out.warmTimer = null;
      out.warming = false;
      out.running = false;
      out.encoder.stop();
    }
    this.outputs.clear();
    this.pcmRing = [];
    this.pcmRingFrames = 0;
    for (const v of [this.main, ...this.tails]) v?.deck.dispose();
    this.main = null;
    this.tails = [];
    if (this.next) this.disposePrepared(this.next);
    this.next = null;
    this.talk?.jingle.deck.dispose();
    this.talk = null;
    this.talkKit.bed?.deck.dispose();
    this.talkKit.jingle?.deck.dispose();
    this.talkKit = { bed: null, jingle: null };
    await setBroadcasting(false);
    this.emitStatus(true);
  }

  // ───────────────────────── mixer ─────────────────────────

  private startPump(): void {
    // Přání čekající na moderátora hlídat i bez dotazů z webu (automatické schválení).
    if (this.requestTimer) clearInterval(this.requestTimer);
    this.requestTimer = setInterval(() => this.expireRequests(), 30_000);
    if (this.clockTimer) clearInterval(this.clockTimer);
    this.clockTimer = setInterval(() => this.clockTick(), 20_000);
    this.clockStart = performance.now();
    this.frame = 0;
    this.silentSince = 0;
    this.armPump();
  }

  /** Časovač mixeru (bez nulování hodin — hlídač ho tak může nahodit znovu za běhu). */
  private armPump(): void {
    if (this.pumpTimer) clearInterval(this.pumpTimer);
    const lead = secToFrames(LEAD_SEC);

    this.pumpTimer = setInterval(() => {
      if (!this.started) return;
      const now = performance.now();
      let due =
        Math.floor(((now - this.clockStart) / 1000) * SAMPLE_RATE) +
        lead -
        this.frame;

      // Proces stál (uspání PC, GC) — nedohánět, jen přenastavit hodiny.
      if (due > SAMPLE_RATE * 2) {
        this.clockStart =
          now - ((this.frame - lead + BLOCK_FRAMES) / SAMPLE_RATE) * 1000;
        due = BLOCK_FRAMES;
      }

      // Dohánění je shora omezené (nad 2 s se hodiny přenastaví) → max. ~86 bloků na tik.
      while (due >= BLOCK_FRAMES) {
        const f0 = this.frame;
        try {
          this.mixBlock(BLOCK_FRAMES);
        } catch (err) {
          // Výjimka v časovači by shodila celý proces. Místo toho blok ticha (časování drží),
          // log jen občas; trvalou chybu (ticho) pozná a řeší hlídač (watchdog: ticho → oživení → restart).
          this.onPumpError(err, f0);
        }
        due -= BLOCK_FRAMES;
      }
    }, 20);
  }

  private onPumpError(err: unknown, f0: number): void {
    this.pumpErrors += 1;
    const now = Date.now();
    if (now - this.pumpErrorLoggedAt > 10_000) {
      this.pumpErrorLoggedAt = now;
      console.error(
        `[radio] Chyba mixeru (${this.pumpErrors}× celkem) — blok nahrazen tichem:`,
        err instanceof Error ? (err.stack ?? err.message).slice(0, 600) : err,
      );
    }
    // Blok se nedomíchal (snímek neposunut) → poslat ticho, ať enkodéry i posluchači drží tempo.
    if (this.frame !== f0) return;
    try {
      const out = new Int16Array(BLOCK_FRAMES * 2);
      this.frame += BLOCK_FRAMES;
      for (const o of this.outputs.values()) if (o.running) o.encoder.write(out);
      if (this.hasLazyOutputs) this.pushPcmRing(out);
    } catch {
      // ani ticho nejde zapsat — hlídač enkodéry nahodí znovu
    }
  }

  private envelope(v: Voice, f: number): number {
    let g = 1;
    if (v.fadeInFrames > 0) {
      const x = (f - v.fadeInStart) / v.fadeInFrames;
      if (x < 1) g *= x <= 0 ? 0 : Math.sin((x * Math.PI) / 2);
    }
    if (v.fadeOutStart !== null) {
      const x = (f - v.fadeOutStart) / v.fadeOutFrames;
      if (x >= 1) return 0;
      if (x > 0) g *= Math.cos((x * Math.PI) / 2);
    }
    return g;
  }

  private mixBlock(n: number): void {
    const f0 = this.frame;
    this.runCues(f0);

    const acc = new Float32Array(n * 2);
    const voices = this.main ? [this.main, ...this.tails] : this.tails;
    for (const v of voices) {
      let pcm: Int16Array | Float32Array = v.deck.read(n);
      if (v.bass) {
        pcm = v.bass.process(pcm as Int16Array, n, f0);
        if (v.bass.finished(f0 + n)) v.bass = null;
      }
      if (v.sweep) pcm = v.sweep.process(pcm, n, f0);
      // Ozvěna: vstup je signál před obálkou, mokrý výstup se přičte bez ní (dozní po fade-outu).
      const wet = v.echo ? v.echo.process(pcm, n, f0) : null;
      for (let i = 0; i < n; i++) {
        const g = this.envelope(v, f0 + i) * v.gain;
        if (g !== 0) {
          acc[i * 2] += pcm[i * 2]! * g;
          acc[i * 2 + 1] += pcm[i * 2 + 1]! * g;
        }
        if (wet) {
          acc[i * 2] += wet[i * 2]! * v.gain;
          acc[i * 2 + 1] += wet[i * 2 + 1]! * v.gain;
        }
      }
    }

    const monitor = this.monitors.size ? new Float32Array(n) : null;
    this.mixMic(acc, n, f0, monitor);
    if (monitor) {
      const mono = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        const s = monitor[i]!;
        mono[i] = s > 32767 ? 32767 : s < -32768 ? -32768 : s;
      }
      for (const send of this.monitors) send(mono);
    }

    const out = new Int16Array(n * 2);
    let peak = 0;
    for (let i = 0; i < acc.length; i++) {
      const s = acc[i]!;
      out[i] = s > 32767 ? 32767 : s < -32768 ? -32768 : s;
      if (s > peak) peak = s;
      else if (-s > peak) peak = -s;
    }
    // Hlídač: je ve vysílání zvuk a hraje skutečný program (ne záložní jingle)?
    if (peak >= AUDIBLE_PEAK || (this.main && !this.main.filler)) {
      const nowMs = Date.now();
      if (peak >= AUDIBLE_PEAK) this.lastAudibleAt = nowMs;
      if (this.main && !this.main.filler) this.lastProgramAt = nowMs;
    }
    this.frame += n;
    for (const o of this.outputs.values()) if (o.running) o.encoder.write(out);
    if (this.hasLazyOutputs) this.pushPcmRing(out);

    const fEnd = this.frame;
    this.tails = this.tails.filter((v) => {
      const faded =
        v.fadeOutStart !== null && fEnd >= v.fadeOutStart + v.fadeOutFrames;
      const over = faded || v.deck.ended || fEnd >= v.endFrame + SAMPLE_RATE;
      // Ozvěna musí dozvučet i po konci skladby.
      const done = over && (!v.echo || fEnd >= v.echo.holdUntil);
      if (done) v.deck.dispose();
      return !done;
    });

    const segment: PlaybackSegment =
      this.main?.kind === "bed" || this.main?.kind === "talk"
        ? "talk"
        : this.main?.kind === "stinger"
          ? "stinger"
          : this.tails.some((v) => v.kind === "track")
            ? "crossfade"
            : "song";
    if (segment !== this.mixedSegment) {
      this.mixedSegment = segment;
      this.announce(() => {
        this.currentSegment = segment;
        this.emitStatus();
      });
    }
  }

  /**
   * Přimíchá mikrofon a ztlumí pod ním hudbu, když moderátor mluví
   * (detekce hlasu s krátkým podržením, plynulý náběh i návrat).
   */
  private mixMic(
    acc: Float32Array,
    n: number,
    f0: number,
    monitor: Float32Array | null,
  ): void {
    const mic = this.mic?.active ? this.mic : null;
    const live = Boolean(mic);
    if (live !== this.micMixedLive) {
      this.micMixedLive = live;
      this.hostActiveAt = Date.now();
      if (live)
        radioLog(
          "🎙",
          c.boldRed("MIKROFON ZAPNUT") +
            (this.moderator ? c.red(` — ${this.moderator}`) : ""),
        );
      else radioLog("🎙", c.dim("mikrofon vypnut"));
      this.announce(() => {
        this.micLive = live;
        this.emitStatus(true);
      });
    }
    // Hlasovka posluchače puštěná do éteru — chová se jako druhý mikrofon.
    const clip = this.voiceClip;
    if (clip && clip.ended) {
      clip.dispose();
      this.voiceClip = null;
    }
    const clipPcm = this.voiceClip ? this.voiceClip.read(n) : null;

    if (!mic && !clipPcm && this.duckGain > 0.999) {
      if (monitor)
        for (let i = 0; i < n; i++)
          monitor[i] = (acc[i * 2]! + acc[i * 2 + 1]!) / 2;
      return;
    }

    const voice = mic ? mic.read(n) : null;
    if (voice) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += voice[i]! * voice[i]!;
      if (Math.sqrt(sum / n) > VAD_THRESHOLD) {
        this.duckHoldUntil = f0 + n + secToFrames(DUCK_HOLD_SEC);
      }
    }
    if (clipPcm) this.duckHoldUntil = f0 + n + secToFrames(DUCK_HOLD_SEC);
    const duck =
      clipPcm && !voice && this.clipNight
        ? this.duckLevel * 0.5
        : this.duckLevel;
    const target = (voice || clipPcm) && f0 < this.duckHoldUntil ? duck : 1;
    const attack = 1 - Math.exp(-1 / (DUCK_ATTACK_SEC * SAMPLE_RATE));
    const release = 1 - Math.exp(-1 / (DUCK_RELEASE_SEC * SAMPLE_RATE));
    const micScale = 32767 * this.micGain;

    for (let i = 0; i < n; i++) {
      this.duckGain +=
        (target - this.duckGain) * (target < this.duckGain ? attack : release);
      const clipSample = clipPcm ? clipPcm[i * 2]! * this.clipGain : 0;
      const v = (voice ? voice[i]! * micScale : 0) + clipSample;
      if (monitor) {
        monitor[i] =
          ((acc[i * 2]! + acc[i * 2 + 1]!) / 2) * this.duckGain + clipSample;
      }
      acc[i * 2] = acc[i * 2]! * this.duckGain + v;
      acc[i * 2 + 1] = acc[i * 2 + 1]! * this.duckGain + v;
    }
  }

  // ───────────────────────── plánovač + statistika posluchačů ─────────────────────────

  private clockTick(): void {
    this.clockTicks++;
    // Posluchači: vzorek jednou za minutu, na disk každých 10 minut.
    if (this.clockTicks % 3 === 0)
      this.listenerStats.record(this.listenerCount);
    if (this.clockTicks % 30 === 0) {
      void this.listenerStats
        .save()
        .catch((err: unknown) => console.warn("[stats] Uložení selhalo:", err));
    }
    void this.runSchedule().catch((err: unknown) =>
      console.warn("[radio] Plán vysílání selhal:", err instanceof Error ? err.message : err),
    );
    this.consoleTick();
    // Začátek / konec směny AI moderátora → posluchači hned vidí, kdo moderuje.
    this.emitStatus();
  }

  // ───────────────────────── konzole: posluchači, zdraví, start ─────────────────────────
  // Vše se děje na událostech / v clockTicku (20 s), nikdy v mixeru po blocích; žádné await, žádná síť.

  /** Co hlásit do konzole: změna posluchačů (nejvýš 1× / 30 s), rekord dne, podtečení dekodéru, zdraví po N min. */
  private consoleTick(): void {
    try {
      const now = Date.now();
      // Podtečení dekodéru hrající skladby — vzorek po 20 s (počítadlo je u každého decku zvlášť).
      const m = this.main;
      if (m && (m.kind === "track" || m.kind === "bed") && !m.deck.ended) {
        if (this.logUnderrunDeck === m.deck) this.logUnderruns += Math.max(0, m.deck.underruns - this.logUnderrunBase);
        this.logUnderrunDeck = m.deck;
        this.logUnderrunBase = m.deck.underruns;
      } else {
        this.logUnderrunDeck = null;
      }

      // Posluchači.
      const n = this.listenerCount;
      if (n > 0) this.lastListenerAt = Date.now();
      const day = stationClock().date;
      if (this.logPeak.date !== day) this.logPeak = { date: day, n };
      else if (n > this.logPeak.n) {
        const before = this.logPeak.n;
        this.logPeak.n = n;
        if (before > 0 && n >= 2) {
          const r = listenerRecordLine(n);
          radioLog("🏆", r.text);
        }
      }
      if (n !== this.logListeners && now - this.logListenersAt >= 30_000) {
        const l = listenersLine(this.logListeners, n, this.logPeak.n);
        radioLog("👥", l.text, l.detail);
        this.logListeners = n;
        this.logListenersAt = now;
      }

      // Zdraví každých RADIO_LOG_STATUS_MIN minut (výchozí 10, 0 vypne).
      const raw = Number(process.env.RADIO_LOG_STATUS_MIN?.trim());
      const min = process.env.RADIO_LOG_STATUS_MIN?.trim() && Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 24 * 60) : 10;
      if (min > 0) {
        if (!this.logHealthAt) this.logHealthAt = now;
        else if (now - this.logHealthAt >= min * 60_000 - 1_000) {
          this.logHealthAt = now;
          this.logHealth(min);
        }
      }
    } catch {
      // konzole nesmí zdržet vysílání
    }
  }

  /** Souhrn „zdraví“ — jen z hotových stavů (watchdog, záloha, AI rozpočet), bez sítě a bez těžkých výpočtů. */
  private logHealth(windowMin: number): void {
    const ai = this.aiDj.consoleSummary();
    const bk = getBackupConfig();
    const last = getLastBackup();
    const h = healthLines({
      startedAt: this.broadcastStartedAt || Date.now(),
      now: Date.now(),
      listeners: this.listenerCount,
      peakToday: this.logPeak.n,
      queue: this.queueRemaining,
      rssMb: Math.round(process.memoryUsage.rss() / 1024 / 1024),
      underruns: this.logUnderruns,
      windowMin,
      nowPlaying: this.main?.kind === "track" && this.main.meta ? `${this.main.meta.artist} — ${this.main.meta.title}` : null,
      ai: {
        enabled: ai.enabled,
        textModel: ai.textModel,
        creditsRemaining: ai.creditsRemaining,
        creditsTotal: ai.creditsTotal,
        inputsLeftToday: ai.inputsLeftToday,
        inputsToday: ai.inputsToday,
        lastError: ai.lastError,
      },
      backup: { enabled: bk.enabled, name: last?.name ?? null, bytes: last?.bytes ?? null, at: last?.at ?? null },
    });
    this.logUnderruns = 0;
    radioLog("💓", h.text, h.detail);
    if (h.more) radioLogMore(c.dim(h.more));
  }

  /** Startovní „okno“ v konzoli — jednou po nastartování enginu. */
  private async logStartup(): Promise<void> {
    try {
      const catalog = await getCatalog().catch(() => new Map<string, CatalogEntry>());
      let version: string | null = null;
      try {
        const pkg = JSON.parse(await readFile(path.join(process.cwd(), "package.json"), "utf8")) as { version?: unknown };
        version = typeof pkg.version === "string" ? pkg.version : null;
      } catch {
        version = null;
      }
      let tempo = 0;
      let energy = 0;
      let key = 0;
      for (const e of catalog.values()) {
        if (e.bpm != null) tempo++;
        if (e.energy != null) energy++;
        if (e.key) key++;
      }
      const stats = getCatalogStats();
      const ai = this.aiDj.consoleSummary();
      const bk = getBackupConfig();
      const rawStatus = Number(process.env.RADIO_LOG_STATUS_MIN?.trim());
      const info: StartupInfo = {
        station: getStationConfig().name,
        version,
        nodeVersion: process.version,
        startedAt: new Date(),
        library: {
          total: catalog.size,
          tempo,
          energy,
          key,
          health: stats.healthChecked,
          healthBlocked: stats.healthBlocked,
          fromSnapshot: isCatalogFromSnapshot(),
        },
        streams: [...this.outputs].map(([format, o]) => ({ format, kbps: o.encoder.bitrateKbps })),
        features: {
          beatMix: envOn("RADIO_BEATMIX"),
          bassSwap: envOn("RADIO_BASSSWAP"),
          tempoSync: envOn("RADIO_TEMPO_SYNC"),
          octave: envOn("RADIO_BEATMIX_OCTAVE"),
          tailSweep: envOn("RADIO_TAILFX_SWEEP"),
          tailEcho: envOn("RADIO_TAILFX_ECHO"),
          speechXfade: envOn("RADIO_SPEECH_XFADE"),
          flow: envOn("RADIO_FLOW"),
          flowEnergyBlocks: envOn("RADIO_ENERGY_BLOCKS"),
          flowWaves: envOn("RADIO_ENERGY_WAVES"),
          flowStyle: envOn("RADIO_STYLE_REPEAT"),
          flowAudioEnergy: envOn("RADIO_AUDIO_ENERGY"),
          watchdog: getWatchdogConfig().enabled,
          snapshot: isSnapshotEnabled(),
          backup: bk,
          trackHealth: envOn("RADIO_TRACK_HEALTH"),
          healthBlock: envOn("RADIO_HEALTH_BLOCK"),
          statusMin:
            process.env.RADIO_LOG_STATUS_MIN?.trim() && Number.isFinite(rawStatus) && rawStatus >= 0 ? Math.min(rawStatus, 24 * 60) : 10,
        },
        ai: {
          enabled: ai.enabled,
          textProvider: ai.textProvider,
          textModel: ai.textModel,
          textKey: ai.textKey,
          voiceKey: ai.voiceKey,
          voiceModel: ai.voiceModel,
          hosts: ai.hosts,
        },
        shift: this.aiDj.shiftOverview(this.djFallbackName()),
        queue: this.queueRemaining,
        requests: this.requests.length,
      };
      radioLogBlock(startupBlock(info));
    } catch (err) {
      radioLog.warn("Startovní shrnutí se nepodařilo sestavit", err instanceof Error ? err.message.slice(0, 120) : undefined);
    }
  }

  /** Jména AI moderátorů se směnou, když AI moderátor běží (jinak null = AutoDJ). */
  private currentAiHost(): string | null {
    if (!this.aiDj.config.enabled || !this.aiDj.isConfigured()) return null;
    const names = this.aiDj
      .hostsAt(new Date(), this.djFallbackName())
      .map((h) => h.name);
    return names.length ? names.join(" & ") : null;
  }

  private djFallbackName(): string {
    return process.env.AI_DJ_NAME?.trim() || this.moderator || "AI moderátor";
  }

  private async runSchedule(): Promise<void> {
    const due = dueEntries(this.schedule);
    if (!due.length) return;
    await saveSchedule(this.schedule).catch(() => {});
    for (const e of due) {
      const label = e.label ? ` — ${e.label}` : "";
      if (e.action === "track" && e.trackUuid) {
        const ok = await this.playNext(e.trackUuid);
        radioLog(
          "⏰",
          c.blue(`Plán ${e.time}: skladba jako další${label}`),
          ok ? undefined : "nepodařilo se",
        );
      } else {
        const res = await this.controlBreak(
          e.action === "break-now" ? "now" : "arm",
        );
        radioLog(
          "⏰",
          c.blue(
            `Plán ${e.time}: ${e.action === "break-now" ? "pauza hned" : "pauza po skladbě"}${label}`,
          ),
          res.ok ? undefined : res.error,
        );
      }
    }
  }

  getListenerStats(): ListenerStatsSummary {
    return this.listenerStats.summary();
  }

  getSchedule(): ScheduleEntry[] {
    return this.schedule;
  }

  async setSchedule(
    input: unknown,
  ): Promise<{ ok: boolean; error?: string; entries?: ScheduleEntry[] }> {
    const clean = sanitizeSchedule(input, this.schedule);
    if (typeof clean === "string") return { ok: false, error: clean };
    this.schedule = clean;
    await saveSchedule(clean);
    return { ok: true, entries: clean };
  }

  /** Přihlásí přímý odposlech; vrací funkci pro odhlášení. */
  addMonitor(send: (pcm: Int16Array) => void): () => void {
    this.monitors.add(send);
    return () => this.monitors.delete(send);
  }

  /** O kolik později slyší posluchači to, co jde do odposlechu (sekundy). */
  getListenerDelaySec(): number {
    return getBurstSec() + LEAD_SEC + 0.3;
  }

  /** Pustí hlasovku posluchače do éteru (přes hudbu, ta se ztlumí). */
  async playVoiceNote(
    requestId: string,
    label?: string,
    opts?: { noReply?: boolean },
  ): Promise<{ ok: boolean; error?: string }> {
    const request = this.requestLog.find((r) => r.id === requestId);
    // Bez přání = hlasovka ze vzkazu do studia (stejná složka _voice).
    const file = !request || request.hasVoice ? voiceNotePath(requestId) : null;
    if (!file || !this.ffmpegPath)
      return { ok: false, error: "Hlasovka nenalezena." };
    const deck = new PcmDeck(this.ffmpegPath, file).start();
    await deck.waitReady();
    this.voiceClip?.dispose();
    this.voiceClip = deck;
    // Hlas teprve teď opravdu začal → otázka dne se otevře na webu, odpovědi se označí za přečtené apod.
    const after = this.pendingAfter.get(requestId);
    if (after) {
      this.pendingAfter.delete(requestId);
      this.afterSegment(after);
    }
    // AI v noci: hlas o 2,5 dB tišší a hudba pod ním ztlumená o dalších 6 dB.
    this.clipNight = !!label && isNightHour(stationClock().hour);
    this.clipGain = this.clipNight ? Math.pow(10, -2.5 / 20) : 1;
    // Hlasovka posluchače → započítat do hodinového stropu (RADIO_VOICE_AIR_MAX_PER_HOUR).
    if (!label) this.voiceAirTimes.push(Date.now());
    if (label) radioLog("🤖", c.cyan(`${label} mluví`));
    else
      radioLog(
        "🔊",
        c.magenta(`Hlasovka do éteru — ${request?.from ?? "posluchač"}`),
        request ? `k „${request.title}“` : "vzkaz do studia",
      );
    // Hlasovka posluchače → AI na ni po přehrání krátce odpoví.
    if (!label && !opts?.noReply)
      void this.replyToVoice(
        file,
        request?.from ?? null,
        request ? undefined : requestId,
      );
    return { ok: true };
  }

  private async replyToVoice(
    file: string,
    from: string | null,
    messageId?: string,
  ): Promise<void> {
    const s = this.aiDj.config;
    const ffmpegPath = this.ffmpegPath;
    if (
      !s.enabled ||
      s.voiceReplies === false ||
      !ffmpegPath ||
      !this.aiDj.isConfigured() ||
      this.aiDj.isBusy ||
      !this.aiDj.budget().canSpeak
    )
      return;
    if (!this.aiDj.hostsAt(new Date(), this.djFallbackName()).length) return;
    if (!this.hasListeners()) return;
    try {
      const text = await this.transcribeCapped(file);
      if (!text) return;
      const ctx = await this.buildDjContext(
        this.nowPlaying,
        null,
        "voice-reply",
        { id: messageId, from, text },
      );
      // Odpověď se počítá do dnešního přídělu jako běžný vstup — po vyčerpání se nevolá.
      if (!this.aiDj.budget().canSpeak) return;
      const seg = await this.aiDj.createSegment(ctx, ffmpegPath, true);
      // Počkat, až hlasovka dohraje (max. minuta).
      for (let i = 0; i < 120 && this.voiceClip; i++)
        await new Promise((r) => setTimeout(r, 500));
      if (
        !this.started ||
        this.voiceClip ||
        !this.canDjSpeak() ||
        !this.hasListeners()
      )
        return;
      const played = await this.playVoiceNote(
        seg.id,
        seg.hosts.join(" & ") || "AI moderátor",
      );
      // Odpověď je vstup jako každý jiný → mezera se počítá znovu od ní.
      if (played.ok) this.resetDjGap();
    } catch (err) {
      console.warn(
        "[ai-dj] odpověď na hlasovku:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  stopVoiceNote(): void {
    this.voiceClip?.dispose();
    this.voiceClip = null;
  }

  /** Úklid složky _voice; sirotky (hlasovky mimo přání / vzkazy) maže jen při spolehlivém seznamu. */
  private async cleanupVoice(): Promise<void> {
    try {
      let keep: Set<string> | undefined;
      try {
        keep = new Set([
          ...this.requestLog.map((r) => r.id),
          ...this.reservedRequests.keys(),
          ...(await listMessageIdsStrict()),
        ]);
      } catch {
        keep = undefined; // seznam vzkazů nejde přečíst → jen stáří a strop
      }
      await cleanupVoiceNotes(keep);
    } catch (err) {
      console.warn("[radio] Úklid hlasovek selhal:", err instanceof Error ? err.message : err);
    }
  }

  /** Kdy zazněly hlasovky posluchačů (posledních 60 min) — strop pro celé rádio. */
  private voiceAirTimes: number[] = [];

  /** Smí teď automaticky zaznít další hlasovka posluchače? (RADIO_VOICE_AIR_MAX_PER_HOUR, výchozí 4) */
  private voiceAirAllowed(): boolean {
    const raw = Number(process.env.RADIO_VOICE_AIR_MAX_PER_HOUR ?? 4);
    const max = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 4;
    const cutoff = Date.now() - 3600_000;
    this.voiceAirTimes = this.voiceAirTimes.filter((t) => t > cutoff);
    return this.voiceAirTimes.length < max;
  }

  /** Přepisy hlasovek (STT) za den stanice — strop RADIO_STT_MAX_PER_DAY (výchozí 60). */
  private sttUsage = { date: "", n: 0 };

  /** Přepis hlasovky se započtením do denního stropu; po překročení null (nepřepisuje se). */
  private async transcribeCapped(file: string): Promise<string | null> {
    const raw = Number(process.env.RADIO_STT_MAX_PER_DAY ?? 60);
    const max = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 60;
    const day = stationClock().date;
    if (this.sttUsage.date !== day) this.sttUsage = { date: day, n: 0 };
    if (this.sttUsage.n >= max) {
      console.warn("[ai-dj] Denní strop přepisů hlasovek vyčerpán (RADIO_STT_MAX_PER_DAY).");
      return null;
    }
    this.sttUsage.n++;
    return this.aiDj.transcribe(file).catch(() => null);
  }

  /**
   * Moderátor je „ve studiu“, když mluví nebo mluvil před méně než RADIO_MODERATOR_IDLE_MIN
   * (výchozí 30 min). Jinak posluchači místo jména vidí AutoDJ.
   */
  private isModeratorOnAir(): boolean {
    if (!this.moderator) return false;
    if (this.micLive || this.mic?.active) return true;
    const raw = Number(process.env.RADIO_MODERATOR_IDLE_MIN ?? 30);
    const idleMin = Number.isFinite(raw) && raw > 0 ? raw : 30;
    return (
      this.hostActiveAt > 0 && Date.now() - this.hostActiveAt < idleMin * 60_000
    );
  }

  /** Jméno moderátora, které vidí posluchači (prázdné = skrýt). */
  setModerator(name: unknown): { ok: boolean; error?: string } {
    const clean = cleanInput(name, 40);
    if (containsLink(clean))
      return { ok: false, error: "Odkaz do jména nepatří." };
    this.moderator = censor(clean).text || null;
    this.hostActiveAt = this.moderator ? Date.now() : 0;
    void this.persistRotation();
    this.emitStatus(true);
    return { ok: true };
  }

  /** Vlastní texty do běžícího pruhu (max 5 řádků po 140 znacích). */
  setTickerMessages(messages: unknown): { ok: boolean; error?: string } {
    const list = Array.isArray(messages) ? messages : [];
    const clean = list
      .map((m) => cleanInput(m, 140))
      .filter(Boolean)
      .slice(0, 5);
    if (clean.some(containsLink))
      return { ok: false, error: "Odkazy do pruhu nepatří." };
    this.tickerMessages = clean.map((m) => censor(m).text);
    void this.persistRotation();
    this.emitStatus(true);
    return { ok: true };
  }

  /** Nový mikrofon ze studia (starý se odpojí — vysílá vždy jen jeden). */
  attachMic(): MicInput {
    if (this.mic) this.mic.connected = false;
    this.mic = new MicInput();
    return this.mic;
  }

  detachMic(mic: MicInput): void {
    mic.connected = false;
    if (this.mic === mic) this.mic = null;
  }

  setMicSettings(settings: { duckDb?: unknown; micGainDb?: unknown }): void {
    const duck = Number(settings.duckDb);
    if (Number.isFinite(duck)) {
      this.duckLevel =
        duck <= -60 ? 0 : Math.pow(10, Math.min(0, Math.max(-60, duck)) / 20);
    }
    const gain = Number(settings.micGainDb);
    if (Number.isFinite(gain)) {
      this.micGain = Math.pow(10, Math.min(12, Math.max(-12, gain)) / 20);
    }
  }

  private fadeOut(v: Voice, startFrame: number, frames: number): void {
    if (v.fadeOutStart !== null) return;
    v.fadeOutStart = startFrame;
    v.fadeOutFrames = Math.max(1, frames);
  }

  /** Je další skladba přání s hlasovkou, která má zaznít před ní? */
  private voiceIntroFor(nxt: PreparedTrack): boolean {
    if (this.voiceIntro?.uuid === nxt.uuid) return true;
    if (nxt.source !== "request" || this.breakState !== "none") return false;
    const req = [...this.requestLog]
      .reverse()
      .find((r) => r.uuid === nxt.uuid && r.status === "approved");
    // Jen přání schválené člověkem (automaticky schválené hlasovku nemá) a pod hodinovým stropem.
    // Mluví-li moderátor živě, nechá se hlasovka na něm.
    if (
      !req?.hasVoice ||
      req.autoApproved ||
      this.mic?.active ||
      this.introHandled.has(req.id) ||
      !this.voiceAirAllowed()
    )
      return false;
    this.voiceIntro = {
      uuid: nxt.uuid,
      requestId: req.id,
      stage: "wait",
      busy: false,
      since: Date.now(),
      voiceEndedAt: null,
      replyEndFrame: null,
    };
    return true;
  }

  /**
   * Hlasovka před přáním: ticho → hlasovka → odpověď AI a s ní naběhne skladba
   * (pod hlasem ztlumená). Bez odpovědi naběhne hned po hlasovce. Vrací true, dokud skladba čeká.
   */
  private runVoiceIntro(nxt: PreparedTrack, f: number): boolean {
    const intro = this.voiceIntro;
    if (!intro || intro.uuid !== nxt.uuid) return false;
    const start = (fadeSec: number) => {
      this.introHandled.add(intro.requestId);
      this.voiceIntro = null;
      this.startTrack(nxt, f, fadeSec);
      return true;
    };
    // Pojistka: nic nesmí držet vysílání v tichu déle než 3 minuty.
    if (Date.now() - intro.since > 3 * 60_000) return start(1);
    if (intro.busy) return true;
    if (intro.stage === "wait") {
      intro.busy = true;
      this.introHandled.add(intro.requestId);
      void this.playVoiceNote(intro.requestId, undefined, { noReply: true })
        .then((r) => {
          intro.stage = "voice";
          if (!r.ok) intro.voiceEndedAt = Date.now();
        })
        .catch(() => {
          intro.stage = "voice";
        })
        .finally(() => (intro.busy = false));
      return true;
    }
    if (intro.stage === "voice") {
      if (this.voiceClip) return true;
      intro.voiceEndedAt ??= Date.now();
      const reply = this.voiceReplies.get(intro.requestId);
      // Odpověď se ještě píše → počkat nejvýš 10 s, pak radši hudba.
      if (reply && !reply.done && Date.now() - intro.voiceEndedAt < 10_000)
        return true;
      this.voiceReplies.delete(intro.requestId);
      const seg = reply?.seg;
      if (!seg || !this.canDjSpeak()) return start(2.5);
      intro.busy = true;
      void this.playVoiceNote(seg.id, seg.label)
        .then((r) => {
          intro.stage = "reply";
          if (r.ok) this.resetDjGap();
          intro.replyEndFrame = r.ok
            ? this.frame + secToFrames(seg.durationSec)
            : this.frame;
        })
        .catch(() => {
          intro.stage = "reply";
          intro.replyEndFrame = this.frame;
        })
        .finally(() => (intro.busy = false));
      return true;
    }
    // Moderátor začal odpovídat → v tu chvíli naběhne i přání (pod jeho hlasem ztlumené).
    return start(2.5);
  }

  /** Hned po schválení přání s hlasovkou: přepis + odpověď AI, ať je hotová, než přání pojede. */
  private prepareVoiceReply(
    req: ListenerRequest,
    transcript: string | null,
  ): void {
    const s = this.aiDj.config;
    const ffmpegPath = this.ffmpegPath;
    if (
      !req.hasVoice ||
      !s.enabled ||
      s.voiceReplies === false ||
      !ffmpegPath ||
      !this.aiDj.isConfigured() ||
      !this.aiDj.budget().canSpeak ||
      !this.hasListeners() ||
      !this.aiDj.hostsAt(new Date(), this.djFallbackName()).length
    )
      return;
    const slot: {
      done: boolean;
      seg: { id: string; label: string; durationSec: number } | null;
    } = { done: false, seg: null };
    this.voiceReplies.set(req.id, slot);
    void (async () => {
      try {
        const file = voiceNotePath(req.id);
        const text = transcript ?? (file ? await this.transcribeCapped(file) : null);
        if (!text) return;
        // Počkat, až AI dokončí rozpracovaný vstup (jeden hlas najednou).
        for (let i = 0; i < 90 && this.aiDj.isBusy; i++)
          await new Promise((r) => setTimeout(r, 1000));
        const ctx = await this.buildDjContext(
          this.nowPlaying,
          null,
          "voice-reply",
          {
            from: req.from,
            text: `${text}
(Posluchač si k tomu přeje: ${req.artist} — ${req.title}. Ta písnička začne hned po tvé odpovědi — na konci ji krátce uveď.)`,
          },
        );
        // Odpověď se počítá do dnešního přídělu jako běžný vstup — po vyčerpání se nevolá.
        if (!this.aiDj.budget().canSpeak) return;
        const seg = await this.aiDj.createSegment(ctx, ffmpegPath, true);
        slot.seg = {
          id: seg.id,
          label: seg.hosts.join(" & ") || "AI moderátor",
          durationSec: seg.durationSec,
        };
      } catch (err) {
        console.warn(
          "[ai-dj] odpověď na hlasovku přání:",
          err instanceof Error ? err.message : err,
        );
      } finally {
        slot.done = true;
      }
    })();
  }

  private retireMain(f: number, fadeSec: number): void {
    const m = this.main;
    if (!m) return;
    this.fadeOut(m, f, secToFrames(fadeSec));
    this.tails.push(m);
    this.main = null;
    this.silentSince = f;
  }

  /** Podkres: smyčka s prolnutím, a po „Pokračovat“ návrat ke skladbě. */
  private runBedCues(m: Voice, f: number, remaining: number): void {
    const nxt = this.next;
    if (this.breakResume && nxt) {
      this.breakResume = false;
      this.breakState = "none";
      this.fadeOut(m, f, secToFrames(2));
      if (nxt.stinger) {
        nxt.stinger.deck.dispose();
        nxt.stinger = null;
      }
      radioLog("⏵", c.yellow("Konec pauzy — zpátky hudba"));
      this.startTrack(nxt, f, 0.4);
      this.emitStatus(true);
      return;
    }
    const loopFade = secToFrames(2.5);
    if ((remaining <= loopFade || m.deck.ended) && this.bedPrepared) {
      this.fadeOut(
        m,
        f,
        Math.max(secToFrames(0.3), Math.min(remaining, loopFade)),
      );
      this.startBed(f, 2.5);
    } else if (m.deck.ended && !this.bedPrepared) {
      void this.prepareBed();
    }
  }

  private startBed(f: number, fadeInSec: number): void {
    const bed = this.bedPrepared!;
    this.bedPrepared = null;
    if (this.main) this.tails.push(this.main);
    this.main = {
      kind: "bed",
      uuid: null,
      meta: null,
      path: bed.path,
      durationSec: bed.durationSec,
      deck: bed.deck,
      analysis: null,
      gain: bed.gain,
      startFrame: f,
      endFrame: f + secToFrames(bed.durationSec),
      fadeInStart: f,
      fadeInFrames: secToFrames(fadeInSec),
      fadeOutStart: null,
      fadeOutFrames: 1,
    };
    // Další kolo smyčky připravit dopředu.
    void this.prepareBed();
  }

  private prepareBed(): Promise<void> {
    const ffmpegPath = this.ffmpegPath;
    if (this.bedPrepared || !ffmpegPath) return Promise.resolve();
    // Příprava už běží → počkat na ni. Dřív se hned vrátilo a controlBreak (dvojklik „pauza“,
    // plán) ohlásil „podkres nejde připravit“ a zrušil pauzu, kterou první volání právě chystalo.
    if (this.bedPreparing) return this.bedPreparing;
    this.bedPreparing = (async () => {
      try {
        const file = await resolveBedPath(this.bedChoice, ffmpegPath);
        if (!file) return;
        const analysis = await getMixAnalysis(ffmpegPath, file);
        const dur = analysis?.playEnd || ((await probeDuration(file)) ?? 0);
        if (dur < 5) return;
        const deck = new PcmDeck(ffmpegPath, file).start();
        await deck.waitReady();
        if (this.bedPrepared) {
          deck.dispose();
          return;
        }
        this.bedPrepared = {
          path: file,
          durationSec: dur,
          deck,
          gain: loudnessGain(analysis?.lufs) * Math.pow(10, this.bedLevelDb / 20),
        };
      } catch (err) {
        console.warn("[radio] Podkres nejde připravit:", err);
      }
    })().finally(() => {
      this.bedPreparing = null;
    });
    return this.bedPreparing;
  }

  getBedOptions(): BedOption[] {
    return listBedOptions();
  }

  // ───────────────────────── delší AI vstup: podkres → jingle → skladba ─────────────────────────

  /** Je připravený podkres i jingle (vlastní, nebo naplánovaný jingle před další skladbou)? */
  private talkKitReady(nxt: PreparedTrack): boolean {
    return Boolean(this.talkKit.bed && (this.talkKit.jingle || nxt.stinger));
  }

  /** Proč delší vstup nedostane podkres + jingle (null = může). */
  private talkBlocked(nxt: PreparedTrack): string | null {
    if (!this.canDjSpeak()) return "mluví moderátor / pauza na slovo";
    if (!this.hasListeners()) return "nikdo neposlouchá";
    if (this.voiceClip) return "zrovna hraje jiný hlas";
    if (nxt.offsetSec > 0) return "skladba navazuje uprostřed";
    if (this.voiceIntro?.uuid === nxt.uuid) return "přání s hlasovkou";
    if (nxt.source === "request") {
      const req = [...this.requestLog]
        .reverse()
        .find((r) => r.uuid === nxt.uuid && r.status === "approved");
      if (req?.hasVoice) return "přání s hlasovkou";
    }
    if (!this.talkKit.bed) return "podkres není připravený";
    if (!this.talkKit.jingle && !nxt.stinger)
      return this.midsongConfig.paths.length ? "jingle není připravený" : "žádný jingle (MIDSONGS)";
    return null;
  }

  /** Připraví dopředu podkres (střídavě z vestavěných variant) a jingle z MIDSONGS. */
  private async prepareTalkKit(): Promise<void> {
    if (this.talkKitPreparing || !this.ffmpegPath) return;
    if (this.talkKit.bed && (this.talkKit.jingle || !this.midsongConfig.paths.length)) return;
    // Po chybě (ffmpeg, prázdný adresář) to zkusit znovu nejdřív za minutu.
    if (Date.now() - this.talkKitFailedAt < 60_000) return;
    this.talkKitPreparing = true;
    const ffmpegPath = this.ffmpegPath;
    let failed = false;
    try {
      if (!this.talkKit.bed) {
        const file = await pickVoiceBedPath(ffmpegPath);
        if (file) {
          const analysis = await getMixAnalysis(ffmpegPath, file);
          const dur = analysis?.playEnd || ((await probeDuration(file)) ?? 0);
          if (dur >= 5 && this.started) {
            const deck = new PcmDeck(ffmpegPath, file).start();
            await deck.waitReady();
            if (this.talkKit.bed || !this.started) deck.dispose();
            else
              this.talkKit.bed = {
                path: file,
                durationSec: dur,
                deck,
                gain: loudnessGain(analysis?.lufs),
              };
          } else failed = true;
        } else failed = true;
      }
      if (!this.talkKit.jingle && this.midsongConfig.paths.length && this.started) {
        const st = await this.prepareStinger();
        if (this.talkKit.jingle || !this.started) st?.deck.dispose();
        else this.talkKit.jingle = st;
        if (!st) failed = true;
      }
    } catch (err) {
      failed = true;
      console.warn("[radio] Podkres / jingle pro vstup nejde připravit:", err instanceof Error ? err.message : err);
    } finally {
      if (failed) this.talkKitFailedAt = Date.now();
      this.talkKitPreparing = false;
    }
  }

  /** Začátek vstupu: skladba doběhne pod hlasem, místo ní naběhne tichý podkres. */
  private startTalk(
    m: Voice,
    nxt: PreparedTrack,
    dj: { id: string; forUuid: string; durationSec?: number },
    f: number,
    remaining: number,
  ): void {
    const bed = this.talkKit.bed!;
    this.talkKit.bed = null;
    let jingle: PreparedStinger;
    if (nxt.stinger) {
      // Naplánovaný jingle před skladbou poslouží i jako jingle po hlasu (ne dva za sebou).
      jingle = nxt.stinger;
      nxt.stinger = null;
    } else {
      jingle = this.talkKit.jingle!;
      this.talkKit.jingle = null;
    }
    const clipSec = dj.durationSec ?? 0;
    this.djClip = null;
    // Kvíz u téhle skladby se otevře stejně jako u vstupu přes přechod.
    this.djAiredEarlyFor = dj.forUuid;
    this.fadeOut(m, f, Math.max(remaining, secToFrames(0.5)));
    this.tails.push(m);
    // Pod hlasem se podkres ještě ztlumí duckingem — hlasitost tak, aby výsledek byl voiceBedDb() vůči hudbě.
    const level = Math.min(1, Math.pow(10, voiceBedDb() / 20) / Math.max(this.duckLevel, 0.01));
    this.main = {
      kind: "talk",
      uuid: null,
      meta: null,
      path: bed.path,
      durationSec: bed.durationSec,
      deck: bed.deck,
      analysis: null,
      gain: bed.gain * level,
      startFrame: f,
      endFrame: f + secToFrames(bed.durationSec),
      // Nafade až s hlasem (do té doby ticho) — viz runTalkCues.
      fadeInStart: Number.MAX_SAFE_INTEGER,
      fadeInFrames: secToFrames(VOICE_BED_FADE_IN_SEC),
      fadeOutStart: null,
      fadeOutFrames: 1,
    };
    const talk: TalkState = {
      clipSec,
      stage: "loading",
      since: f,
      clipStart: 0,
      jingle,
    };
    this.talk = talk;
    radioLog(
      "🎙",
      c.cyan(`vstup ${dec(clipSec)} s → podkres + jingle`),
      `${path.basename(bed.path, path.extname(bed.path))} · ${path.basename(jingle.path)}`,
    );
    void this.playVoiceNote(dj.id, this.djClipLabel ?? "AI moderátor")
      .then((r) => {
        if (this.talk !== talk) return;
        if (r.ok && this.voiceClip) {
          talk.stage = "playing";
          talk.clipStart = this.frame;
          if (this.main?.kind === "talk") this.main.fadeInStart = this.frame;
          return;
        }
        talk.stage = "done";
        // Hlas nezazněl → kvíz u téhle skladby se neotevře.
        if (this.djAiredEarlyFor === dj.forUuid) this.djAiredEarlyFor = null;
      })
      .catch(() => {
        if (this.talk !== talk) return;
        talk.stage = "done";
        if (this.djAiredEarlyFor === dj.forUuid) this.djAiredEarlyFor = null;
      });
    // Další kolo (jiná varianta podkresu) připravit dopředu.
    void this.prepareTalkKit();
  }

  /** Během vstupu: podkres drží, ~0,6 s před koncem hlasu se stáhne; po hlasu jingle. */
  private runTalkCues(m: Voice, f: number): void {
    const t = this.talk;
    if (!t) {
      // Pojistka (stav ztracen) — rovnou hudba, nebo dohrát a záložní jingle.
      if (this.next) {
        this.fadeOut(m, f, secToFrames(VOICE_BED_FADE_OUT_SEC));
        this.startTrack(this.next, f, 1);
      } else this.retireMain(f, VOICE_BED_FADE_OUT_SEC);
      return;
    }
    if (t.stage === "loading") {
      // Hlas se nenačetl do 8 s → nečekat, jingle a hudba.
      if (f - t.since < secToFrames(8)) return;
      t.stage = "done";
    }
    if (t.stage === "playing") {
      const end = t.clipStart + secToFrames(t.clipSec);
      if (f >= end - secToFrames(VOICE_BED_FADE_OUT_SEC))
        this.fadeOut(m, f, secToFrames(VOICE_BED_FADE_OUT_SEC));
      // Pojistka: hlas hraje o 20 s déle, než měl → utnout, ať vysílání nestojí.
      const overdue = f > end + secToFrames(20);
      if (this.voiceClip && !overdue) return;
      if (overdue) this.stopVoiceNote();
    }
    this.finishTalk(m, t, f);
  }

  /** Hlas dozněl → podkres pryč, jingle; skladba nastoupí do jeho doznívání (větev „stinger“ v runCues). */
  private finishTalk(m: Voice, t: TalkState, f: number): void {
    this.talk = null;
    // Ztlumení pod hlasem zrušit hned, ať jingle zazní naplno (podkres si ztlumení ponechá, plynule dozní).
    if (!this.mic?.active) {
      m.gain *= this.duckGain;
      this.duckGain = 1;
      this.duckHoldUntil = 0;
    }
    this.fadeOut(m, f, secToFrames(VOICE_BED_FADE_OUT_SEC));
    this.tails.push(m);
    this.main = this.stingerVoice(t.jingle, f);
    radioLog("♪", c.dim(`jingle ${path.basename(t.jingle.path)} · po vstupu`));
  }

  /**
   * Ovládání pauzy ze studia:
   *  arm    — pauza po této skladbě,  now — pauza hned,
   *  cancel — zrušit naplánovanou,     resume — konec pauzy, hraje další skladba.
   */
  async controlBreak(
    action: string,
    options: { bed?: unknown; bedLevelDb?: unknown } = {},
  ): Promise<{ ok: boolean; error?: string }> {
    if (
      typeof options.bed === "string" &&
      options.bed &&
      options.bed !== this.bedChoice
    ) {
      this.bedChoice = options.bed.slice(0, 80);
      this.bedPrepared?.deck.dispose();
      this.bedPrepared = null;
    }
    const level = Number(options.bedLevelDb);
    if (Number.isFinite(level)) {
      const db = Math.min(0, Math.max(-30, level));
      const ratio = Math.pow(10, (db - this.bedLevelDb) / 20);
      this.bedLevelDb = db;
      // Hlasitost změnit i u právě hrajícího podkresu.
      if (this.main?.kind === "bed") this.main.gain *= ratio;
      if (this.bedPrepared) this.bedPrepared.gain *= ratio;
    }

    switch (action) {
      case "arm":
      case "now":
        if (this.breakState === "on") return { ok: true };
        this.breakState = "armed";
        this.breakNow = action === "now";
        await this.prepareBed();
        if (!this.bedPrepared) {
          this.breakState = "none";
          this.breakNow = false;
          return {
            ok: false,
            error: "Podkres se nepodařilo připravit (ffmpeg?).",
          };
        }
        break;
      case "cancel":
        if (this.breakState === "armed") {
          this.breakState = "none";
          this.breakNow = false;
        }
        break;
      case "resume":
        if (this.breakState !== "on")
          return { ok: false, error: "Pauza neběží." };
        this.breakResume = true;
        if (!this.next) void this.prepareNext();
        break;
      case "settings":
        break;
      default:
        return { ok: false, error: "Neznámá akce." };
    }
    this.emitStatus(true);
    return { ok: true };
  }

  /** Rozhodnutí o přechodech — volá se na začátku každého bloku. */
  private runCues(f: number): void {
    const nxt = this.next;
    const m = this.main;

    if (!m) {
      if (nxt) {
        if (this.runVoiceIntro(nxt, f)) return;
        this.startTrack(nxt, f, this.nextFadeInSec);
      } else if (f - this.silentSince > secToFrames(FALLBACK_AFTER_SEC)) {
        this.startFallback(f);
      }
      return;
    }

    const remaining = m.endFrame - f;
    const ended = m.deck.ended || remaining <= 0;

    if (m.kind === "bed") {
      this.runBedCues(m, f, remaining);
      return;
    }
    if (m.kind === "talk") {
      this.runTalkCues(m, f);
      return;
    }

    // Pauza po této skladbě (nebo hned): místo další skladby naběhne podkres.
    if (m.kind === "track" && this.breakState === "armed" && this.bedPrepared) {
      const fade = secToFrames(this.breakNow ? 1.5 : 3);
      if (this.breakNow || remaining <= fade || ended) {
        this.fadeOut(m, f, this.breakNow ? fade : Math.max(remaining, 1));
        this.startBed(f, this.breakNow ? 1.5 : 2.5);
        this.breakState = "on";
        this.breakNow = false;
        radioLog(
          "⏸",
          c.boldYellow("PAUZA NA SLOVO") + c.yellow(" — hraje podkres"),
        );
        this.emitStatus(true);
      }
      return;
    }

    if (!nxt) {
      // Nic připraveno (prázdná knihovna / chyba) — dohrát; pak záložní jingle.
      if (ended) this.retireMain(f, 0.05);
      return;
    }

    const dj = this.djClip;
    // Delší AI vstup: skladba dohraje pod začátkem hlasu, hlas na tichém podkresu → jingle → další skladba.
    // Když něco chybí (podkres, jingle, mluví někdo jiný…), jede vstup postaru (níž).
    if (
      dj &&
      dj.forUuid === nxt.uuid &&
      m.kind === "track" &&
      voiceBedOn() &&
      (dj.durationSec ?? 0) > voiceBedMinSec() &&
      this.talkSkipId !== dj.id
    ) {
      if (!this.talkKitReady(nxt)) void this.prepareTalkKit();
      if (remaining <= secToFrames(TALK_DECIDE_SEC) || ended) {
        const why = this.talkBlocked(nxt);
        if (why) {
          this.talkSkipId = dj.id;
          radioLog("🎙", c.dim(`vstup ${dec(dj.durationSec ?? 0)} s bez podkresu — ${why}`));
        } else {
          const lead = secToFrames(
            dj.outroSec ? Math.min(dj.outroSec, TALK_LEAD_MAX_SEC) : TALK_LEAD_SEC,
          );
          if (remaining <= lead || ended) this.startTalk(m, nxt, dj, f, remaining);
          return;
        }
      }
    }

    // AI vstup přes konec dohrávající skladby (hudba se pod hlasem ztlumí, přechod proběhne pod ním).
    if (
      dj?.outroSec &&
      dj.forUuid === nxt.uuid &&
      m.kind === "track" &&
      !this.voiceClip &&
      remaining <= secToFrames(dj.outroSec)
    ) {
      this.djClip = null;
      if (this.canDjSpeak() && this.hasListeners()) {
        this.djAiredEarlyFor = dj.forUuid;
        void this.playVoiceNote(dj.id, this.djClipLabel ?? "AI moderátor");
      }
    }

    // Další je přání s hlasovkou → skladba dohraje do ticha a další počká na hlasovku.
    if (
      (m.kind === "track" || m.filler) &&
      !nxt.stinger &&
      this.voiceIntroFor(nxt)
    ) {
      const fade = secToFrames(m.filler ? 1 : 3);
      if (m.filler || remaining <= fade || ended)
        this.retireMain(
          f,
          Math.max(0.05, Math.min(remaining, fade) / SAMPLE_RATE),
        );
      return;
    }

    if (m.filler) {
      this.fadeOut(m, f, secToFrames(1));
      this.startTrack(nxt, f, 0.5);
      return;
    }

    if (m.kind === "stinger") {
      // Skladba nastoupí do doznívání jinglu (krátký náběh, ať to necvakne).
      if (remaining <= secToFrames(m.tailSec ?? STINGER_TAIL_SEC) || m.deck.ended) {
        this.startTrack(nxt, f, 0.08);
      }
      return;
    }

    if (nxt.stinger) {
      const fade = secToFrames(
        Math.min(this.midsongConfig.fadeSec, m.durationSec * 0.3),
      );
      if (remaining <= fade) this.fadeOut(m, f, Math.max(remaining, 1));
      if (remaining <= fade * 0.5 || ended) this.startStinger(nxt, f);
      return;
    }

    let plan: { overlapSec: number; fadeOutSec: number; fadeInSec: number; kind: string } =
      getRadioTransition() === "cut"
        ? { overlapSec: 0.05, fadeOutSec: 0.05, fadeInSec: 0.02, kind: "cut" }
        : planTransition(
            m.analysis,
            nxt.offsetSec > 0 ? null : nxt.analysis,
            m.durationSec,
            getCrossfadeSec(),
          );
    // Tvrdý nesoulad tónin (např. moll pod durem): krátký přechod, ať se dlouho „nemlátí“.
    let shortenedByKey = false;
    if (
      plan.kind !== "cut" &&
      plan.overlapSec > 2.5 &&
      m.kind === "track" &&
      nxt.offsetSec === 0 &&
      keyClash(m.analysis?.tempo, nxt.analysis?.tempo)
    ) {
      plan = { ...plan, overlapSec: 2.5, fadeOutSec: 2.5, fadeInSec: 1.2 };
      shortenedByKey = true;
    }
    // Moderátor mluví přes přechod (AI vstup / hlasovka / mikrofon): krátký, čistý dojezd (≤ ~4 s)
    // a bez dlouhého beat-mixu, ať hlas nebojuje se dvěma skladbami najednou. RADIO_SPEECH_XFADE=0 vypne.
    const speechOver =
      process.env.RADIO_SPEECH_XFADE !== "0" &&
      plan.kind !== "cut" &&
      m.kind === "track" &&
      nxt.offsetSec === 0 &&
      (Boolean(this.voiceClip) ||
        Boolean(this.mic?.active) ||
        Boolean(
          dj?.outroSec && dj.forUuid === nxt.uuid && this.canDjSpeak() && this.hasListeners(),
        ));
    if (speechOver && plan.overlapSec > 4) {
      plan = {
        ...plan,
        overlapSec: 4,
        fadeOutSec: 4,
        fadeInSec: Math.min(plan.fadeInSec, 2),
      };
    }
    // Obě skladby mají jisté a podobné tempo → přechod „na beat“ (doby na dobu, celé takty).
    const beatKey = `${m.startFrame}:${nxt.uuid}`;
    if (this.beatKey !== beatKey) {
      this.beatKey = beatKey;
      this.beatMix =
        m.kind === "track" && getRadioTransition() !== "cut" && nxt.offsetSec === 0
          ? planBeatMix(m.analysis, nxt.analysis, m.durationSec, nxt.leadSec ?? 0, plan.overlapSec)
          : null;
    }
    const beat = speechOver ? null : this.beatMix;
    const overlap = secToFrames(beat ? beat.overlapSec : plan.overlapSec);
    const due = beat
      ? f >= m.startFrame + secToFrames(beat.startSec)
      : remaining <= overlap;
    if (due || ended) {
      const fadeFrames = secToFrames(beat ? beat.overlapSec : plan.fadeOutSec);
      const fadeStart = Math.max(f, m.endFrame - fadeFrames);
      this.fadeOut(
        m,
        fadeStart,
        Math.max(secToFrames(0.05), m.endFrame - fadeStart),
      );
      this.startTrack(nxt, f, beat ? beat.fadeInSec : plan.fadeInSec);
      if (plan.kind !== "cut") this.armBassSwap(m, this.main, f, beat?.bpm ?? null);
      if (plan.kind === "hard-end") this.armTailFx(m, f);
      // Jeden řádek o přechodu (po ▶ nové skladby): typ, délka, BPM, efekty, důvod.
      try {
        const info: TransitionInfo = {
          kind: beat ? "beat" : plan.kind,
          overlapSec: beat ? beat.overlapSec : plan.overlapSec,
          bpm: beat?.bpm ?? null,
          effects: [
            ...(m.bass ? ["bass-swap"] : []),
            ...(m.sweep ? ["sweep"] : []),
            ...(m.echo ? ["echo-out"] : []),
          ],
          tempoPct: nxt.tempoPct ?? null,
          reasons: [
            ...(shortenedByKey ? ["nesoulad tónin → kratší"] : []),
            ...(speechOver ? ["hlas přes přechod → krátký dojezd"] : []),
            ...(plan.kind === "cut" ? ["nastaven střih"] : []),
          ],
        };
        radioLogMore(c.dim("↳ ") + transitionText(info));
      } catch {
        // konzole nesmí zdržet vysílání
      }
    }
  }

  /**
   * Ostrý konec skladby (hard-end): odcházející skladba se místo holého fade-outu zavře
   * lowpass sweepem (12 kHz → 250 Hz) a poslední údery dozní s ozvěnou (zpoždění = čtvrťová nota,
   * jinak 375 ms). RADIO_TAILFX_SWEEP=0 / RADIO_TAILFX_ECHO=0 vypnou jednotlivé efekty.
   */
  private armTailFx(old: Voice, f: number): void {
    if (old.kind !== "track" || old.fadeOutStart === null) return;
    const start = Math.max(f, old.fadeOutStart);
    const frames = old.fadeOutStart + old.fadeOutFrames - start;
    if (frames < secToFrames(1.5)) return;
    if (process.env.RADIO_TAILFX_SWEEP !== "0") {
      old.sweep = new FilterSweep({ startFrame: start, frames }, SAMPLE_RATE);
    }
    if (process.env.RADIO_TAILFX_ECHO !== "0") {
      const t = old.analysis?.tempo;
      const bpm = t && t.conf >= 1.5 ? t.bpm : null;
      old.echo = new EchoOut(
        {
          startFrame: start,
          endFrame: start + frames,
          delayFrames: secToFrames(echoDelaySec(bpm)),
          feedback: 0.4,
          wet: 0.35,
        },
        SAMPLE_RATE,
      );
    }
  }

  /**
   * Bass-swap: v půlce přechodu odcházející skladba o basy přijde a příchozí je dostane
   * (u přechodu na beat přesně na dobu). RADIO_BASSSWAP=0 vypne.
   */
  private armBassSwap(old: Voice, nw: Voice | null, f: number, bpm: number | null): void {
    if (process.env.RADIO_BASSSWAP === "0") return;
    if (!nw || nw.kind !== "track" || old.kind !== "track") return;
    const overlap = old.endFrame - f;
    if (overlap < secToFrames(3)) return;
    const beat = bpm ? secToFrames(60 / bpm) : 0;
    const mid = overlap * 0.5;
    const swapFrame = f + (beat ? Math.round(mid / beat) * beat : Math.round(mid));
    const rampFrames = beat ? Math.min(beat, secToFrames(0.6)) : secToFrames(0.5);
    old.bass = new BassSwap({ dir: "out", swapFrame, rampFrames }, SAMPLE_RATE);
    nw.bass = new BassSwap({ dir: "in", swapFrame, rampFrames }, SAMPLE_RATE);
  }

  private beatKey = "";
  private beatMix: ReturnType<typeof planBeatMix> = null;

  private startStinger(item: PreparedTrack, f: number): void {
    const st = item.stinger!;
    item.stinger = null;
    if (this.main) {
      this.fadeOut(this.main, f, secToFrames(0.5));
      this.tails.push(this.main);
    }
    this.main = this.stingerVoice(st, f);
    radioLog("♪", c.dim(`jingle ${path.basename(st.path)}`));
  }

  private stingerVoice(st: PreparedStinger, f: number): Voice {
    return {
      kind: "stinger",
      uuid: null,
      meta: null,
      path: st.path,
      durationSec: st.durationSec,
      deck: st.deck,
      analysis: null,
      gain: st.gain,
      startFrame: f,
      endFrame: f + secToFrames(st.durationSec),
      fadeInStart: f,
      fadeInFrames: secToFrames(0.02),
      fadeOutStart: null,
      fadeOutFrames: 1,
      tailSec: st.tailSec,
    };
  }

  /** Station ID místo ticha. Mixer pak hned naváže, jakmile je skladba připravená. */
  private startFallback(f: number): void {
    // Prázdná knihovna se ověří znovu (import mohl mezitím přidat skladby).
    void getCatalog()
      .then((cat) => {
        this.libraryEmpty = cat.size === 0;
      })
      .catch(() => {});
    if (!this.libraryEmpty) {
      void sendAlert(
        "fallback",
        "⚠️ Rádio nemá co hrát (prázdná fronta / chyba knihovny) — hraje záložní jingle nebo ticho.",
      );
    }
    if (!this.ffmpegPath || !this.fallbackPaths.length) {
      this.silentSince = f;
      return;
    }
    const file =
      this.fallbackPaths[
        Math.floor(Math.random() * this.fallbackPaths.length)
      ]!;
    const deck = new PcmDeck(this.ffmpegPath, file).start();
    // Délku neznáme synchronně — konec určí dekodér (deck.ended).
    this.main = {
      ...this.stingerVoice({ path: file, durationSec: 3600, deck, gain: 1 }, f),
      filler: true,
    };
    if (!this.libraryEmpty) {
      radioLog(
        "⚠",
        c.yellow(`Není co hrát — záložní jingle ${path.basename(file)}`),
      );
    } else if (Date.now() - this.libraryEmptyLoggedAt > 10 * 60_000) {
      this.libraryEmptyLoggedAt = Date.now();
      radioLog("⏳", c.yellow("Knihovna je prázdná — čekám na první skladby (hraje záložní jingle)"), "import ve studiu");
    }
    if (!this.preparing && !this.next) void this.prepareNext();
  }

  private startTrack(item: PreparedTrack, f: number, fadeInSec: number): void {
    this.next = null;
    this.nextFadeInSec = 0.02;
    if (item.stinger) {
      item.stinger.deck.dispose();
      item.stinger = null;
    }
    if (this.main) {
      // Stinger necháme dozvučet přirozeně, skladba už má fade nastavený.
      this.tails.push(this.main);
    }

    const startFrame = f - secToFrames(item.offsetSec + (item.leadSec ?? 0));
    this.main = {
      kind: "track",
      uuid: item.uuid,
      meta: item.meta,
      path: item.path,
      durationSec: item.durationSec,
      deck: item.deck,
      analysis: item.analysis,
      gain: item.gain,
      startFrame,
      endFrame: startFrame + secToFrames(item.durationSec),
      fadeInStart: f,
      fadeInFrames: secToFrames(fadeInSec),
      fadeOutStart: null,
      fadeOutFrames: 1,
    };
    this.onTrackStarted(item);
  }

  private tempoScanning = false;
  private tempoScanDone = new Set<string>();

  /**
   * Po troškách doplní tempo, tóninu, energii a kontrolu zdraví knihovně: při každém startu
   * skladby nejvýš TEMPO_SCAN_PER_TRACK skladeb, ffmpeg s nízkou prioritou a ne během
   * mluveného slova (nezatíží vysílání na 2 vCPU). Rychleji jde `npm run analyze` na tvém PC
   * a výsledek se na server dostane přes downloads/analysis-import.json.
   * RADIO_TEMPO_SCAN=0 vypne.
   */
  private async scanTempos(): Promise<void> {
    if (this.tempoScanning || !this.ffmpegPath || process.env.RADIO_TEMPO_SCAN === "0") return;
    if (!this.started || this.isVoiceOnAir()) return;
    this.tempoScanning = true;
    // Sdílená knihovna: sken (ffmpeg) dělá jen jedna stanice — výsledek jde do info.json a druhá
    // stanice ho jen čte. Když držitel zmizí, po 15 min sken převezme jiný broadcaster.
    if (!(await tryLease(libraryLeasePath("tempo-scan"), 15 * 60_000, currentStationId()).catch(() => false))) {
      this.tempoScanning = false;
      return;
    }
    const healthOn = process.env.RADIO_TRACK_HEALTH !== "0";
    try {
      const ffmpeg = await lowPriorityFfmpeg(this.ffmpegPath);
      // Hotové výsledky z PC (npm run analyze → analysis-import.json) se vezmou nejdřív.
      const { importAnalysisFile } = await import("@/lib/analysis-import");
      if ((await importAnalysisFile()) > 0) invalidateTrackCache();
      const tracks = await listTracksWithAudio({ readyOnly: true });
      let done = 0;
      for (const t of tracks) {
        if (done >= TEMPO_SCAN_PER_TRACK) break;
        // Mezitím začal hlas (mikrofon, AI vstup, hlasovka) → zbytek až příště.
        if (!this.started || this.isVoiceOnAir()) break;
        if (this.tempoScanDone.has(t.uuid)) continue;
        if (!t.processedAt) continue; // jen skladby s hotovým vysílacím souborem
        const m = t.mixAnalysis;
        const complete =
          m && m.tempo !== undefined && !(m.tempo && m.tempo.v < 2) && m.energy !== undefined && m.energyV === ENERGY_VERSION && (!healthOn || t.health);
        if (complete) {
          this.tempoScanDone.add(t.uuid);
          continue;
        }
        this.tempoScanDone.add(t.uuid);
        const fp = await ensureBroadcastFile(t.uuid);
        if (!fp) continue;
        await getMixAnalysis(ffmpeg, fp, t.uuid);
        if (healthOn) await checkTrackHealth(t.uuid, { ffmpegPath: ffmpeg });
        done++;
      }
      if (done) invalidateTrackCache();
    } catch {
      // nevadí, příště
    } finally {
      this.tempoScanning = false;
    }
  }

  /** Ve vysílání je hlas (mikrofon, hlasovka, AI vstup na podkresu, pauza na slovo). */
  private isVoiceOnAir(): boolean {
    return (
      Boolean(this.mic?.active) ||
      this.voiceClip !== null ||
      this.talk !== null ||
      this.voiceIntro !== null ||
      this.breakState !== "none" ||
      this.main?.kind === "talk" ||
      this.main?.kind === "bed"
    );
  }

  private onTrackStarted(item: PreparedTrack): void {
    // Se zpožděním: AI vstup / hlasovka na začátku skladby se mezitím rozjede a sken ji uvidí.
    setTimeout(() => void this.scanTempos(), TEMPO_SCAN_DELAY_MS).unref?.();
    if (this.history[0] !== item.uuid) {
      this.history.unshift(item.uuid);
      if (this.history.length > HISTORY_LIMIT)
        this.history.length = HISTORY_LIMIT;
    }
    this.lastPlayedUuid = item.uuid;
    if (item.offsetSec === 0) {
      const prev = this.playStats[item.uuid];
      this.playStats[item.uuid] = {
        ...prev,
        plays: (prev?.plays ?? 0) + 1,
        lastPlayedAt: new Date().toISOString(),
      };
    }
    delete this.brokenInfo[item.uuid];
    try {
      const tempo = item.analysis?.tempo;
      const req =
        item.source === "request"
          ? [...this.requestLog].reverse().find((r) => r.uuid === item.uuid)
          : undefined;
      const l = trackLine({
        artist: item.meta.artist,
        title: item.meta.title,
        durationSec: item.durationSec,
        bpm: tempo?.bpm ?? null,
        bpmConf: tempo?.conf ?? null,
        key: tempo?.key ?? null,
        energy: item.analysis?.energy ?? null,
        source: item.source,
        requestedBy: req?.from ?? null,
        resumedAtSec: item.offsetSec,
      });
      radioLog(c.green("▶"), l.text, l.detail);
    } catch {
      // konzole nesmí zdržet vysílání
    }

    // Schválené přání → věnování, které moderátor přečte a posluchači uvidí.
    let dedication: RadioNowPlaying["dedication"];
    let voiceQueued = false;
    if (item.source === "request") {
      const req = [...this.requestLog]
        .reverse()
        .find((r) => r.uuid === item.uuid && r.status === "approved");
      if (req) {
        req.status = "played";
        req.playedAt = new Date().toISOString();
        // Připravená odpověď na hlasovku patří jen před skladbu — teď už ji nikdo nepoužije (jinak by mapa rostla).
        this.voiceReplies.delete(req.id);
        // Hlasovka sama do éteru nikdy (jen intro u přání schváleného člověkem, viz voiceIntroFor).
        if (this.introHandled.has(req.id)) {
          // Hlasovka i odpověď už zazněly před skladbou — teď jen hudba.
          this.introHandled.delete(req.id);
          voiceQueued = true;
        }
        const humanVoice = !!req.hasVoice && !req.autoApproved;
        if (req.from || req.message || humanVoice) {
          dedication = {
            from: req.from,
            message: req.message,
            ...(humanVoice ? { voiceId: req.id } : {}),
          };
        }
      }
    }
    const meta: RadioNowPlaying = {
      ...item.meta,
      durationSec: item.durationSec,
      ...(item.source === "request" ? { requested: true } : {}),
      ...(dedication ? { dedication } : {}),
    };
    const offsetMs = item.offsetSec * 1000;
    this.announce(async () => {
      const previous = this.nowPlaying;
      this.trackStartedAt = new Date(Date.now() - offsetMs).toISOString();
      meta.startedAt = this.trackStartedAt;
      this.nowPlaying = meta;
      const written = await updateNowPlaying(meta, {
        addPreviousToRecent:
          previous && previous.uuid !== meta.uuid ? previous : undefined,
        trackStartedAt: this.trackStartedAt,
      });
      this.recentlyPlayed = written.recentlyPlayed ?? [];
      this.emitStatus(true);
    });

    if (item.meta.artist)
      this.aiDj.recordPlay(item.meta.artist, item.meta.title);
    this.onTrackStartedDj(item, voiceQueued);

    void this.refillQueue()
      .then(() => this.persistRotation())
      .catch((err: unknown) =>
        console.warn("[radio] Doplnění fronty po startu skladby selhalo:", err instanceof Error ? err.message : err),
      )
      .finally(() => void this.prepareNext());
  }

  // ───────────────────────── AI moderátor ─────────────────────────

  /** Mluví živý moderátor / je pauza na slovo → AI mlčí. */
  private canDjSpeak(): boolean {
    return !this.mic?.active && this.breakState === "none";
  }

  /** Nikdo neposlouchá → AI moderátor mlčí (nic negeneruje ani nepouští, šetří kredity). */
  /** Někdo poslouchá — nebo moderátor smí mluvit i do prázdna (studio: „Jen když někdo poslouchá“ vypnuto). */
  private lastListenerAt = 0;
  private hasListeners(): boolean {
    if (this.aiDj.config.onlyWithListeners === false) return true;
    if (this.listenerCount > 0) {
      this.lastListenerAt = Date.now();
      return true;
    }
    // Přepnutí kvality streamu v přehrávači na chvíli odpojí posluchače (stará spojení pryč, nová ještě ne) —
    // krátká „díra“ nesmí zrušit předávku směny ani vstup. 90 s tolerance.
    return Date.now() - this.lastListenerAt < 90_000;
  }

  private onTrackStartedDj(item: PreparedTrack, voiceQueued: boolean): void {
    const label = this.djClipLabel;
    const clip = this.djClip;
    this.djClip = null;
    // Vstup mohl zaznít už přes konec předchozí skladby (clip se tím uvolnil) — i to je „zaznělo“.
    const airedEarly = this.djAiredEarlyFor === item.uuid;
    this.djAiredEarlyFor = null;
    this.advanceQuiz(item, (!!clip && clip.forUuid === item.uuid && !voiceQueued) || airedEarly);
    // Vstup připravený pro tuhle skladbu → přes její začátek (po přechodu).
    if (clip && clip.forUuid === item.uuid && !voiceQueued) {
      setTimeout(() => {
        if (
          this.started &&
          this.main?.uuid === item.uuid &&
          !this.voiceClip &&
          this.canDjSpeak() &&
          this.hasListeners()
        ) {
          void this.playVoiceNote(clip.id, label ?? "AI moderátor");
        }
      }, 1500);
    }

    this.djTracks++;
    const s = this.aiDj.config;
    this.djGap ??= this.aiDj.nextGap();
    // Předávka směny: na začátku první skladby po změně směny se moderátoři rozloučí / představí.
    if (
      s.enabled &&
      s.handover !== false &&
      this.aiDj.isConfigured() &&
      this.handleShiftChange(item)
    )
      return;
    // Zprávy v celou: skladba začala chvíli před celou → vstup se zprávami k začátku té další.
    const airAt = this.nextTrackStartsAt();
    const clk = stationClock(airAt);
    // Další je přání posluchače (s věnováním) → jeho uvedení má přednost; zprávy a souhrny počkají na další místo,
    // jinak by přání zaniklo bez uvedení a posluchač by se ho nedočkal.
    const reqNext = this.next?.source === "request";
    // Kolem celé: zazní mezi :56 a :07 (hodina = ta celá, ke které patří).
    const nearHour = clk.minute >= 56 || clk.minute <= 7;
    const hourOf = stationClock(new Date(airAt.getTime() + 10 * 60_000));
    const hourKey = `${hourOf.date} ${hourOf.hour}`;
    const everyH = newsEveryH();
    if (
      s.enabled &&
      s.news &&
      s.hourlyNews !== false &&
      nearHour &&
      hourOf.hour % everyH === 0 &&
      this.djHourlyKey !== hourKey &&
      !reqNext &&
      this.quiz?.phase !== "open" &&
      !this.aiDj.shiftChangeWithin(airAt, HANDOVER_QUIET_MIN) &&
      this.aiDj.isConfigured() &&
      this.canDjSpeak() &&
      !this.aiDj.isBusy &&
      this.aiDj.budget().canSpeak &&
      this.hasListeners() &&
      this.aiDj.hostsAt(new Date(), this.djFallbackName()).length
    ) {
      this.djHourlyKey = hourKey;
      this.resetDjGap();
      void this.prepareDjFor(item, "hourly-news");
      return;
    }
    // Denní shrnutí: jednou za den, vstup k první skladbě po AI_DJ_SUMMARY_HOUR (výchozí 20 h).
    const sumHour = Number(process.env.AI_DJ_SUMMARY_HOUR ?? 20);
    if (
      s.enabled &&
      s.dailySummary !== false &&
      Number.isFinite(sumHour) &&
      clk.hour === sumHour &&
      this.aiDj.summarySaidOn !== clk.date &&
      !reqNext &&
      this.quiz?.phase !== "open" &&
      this.aiDj.isConfigured() &&
      this.canDjSpeak() &&
      !this.aiDj.isBusy &&
      this.aiDj.budget().canSpeak &&
      this.hasListeners() &&
      this.aiDj.hostsAt(airAt, this.djFallbackName()).length
    ) {
      this.aiDj.markSummary(clk.date);
      this.resetDjGap();
      void this.prepareDjFor(item, "daily-summary", {
        summary: this.dailySummary(),
      });
      return;
    }
    // Neděle večer: vítězové kvízového týdne (jednou za týden, AI_DJ_QUIZ_WINNERS_HOUR, výchozí 19 h).
    const winners = s.enabled && s.quiz !== false
      ? this.activities.winnersDue(Number(process.env.AI_DJ_QUIZ_WINNERS_HOUR ?? 19) || 19)
      : null;
    if (
      winners &&
      !reqNext &&
      !this.quiz &&
      !this.aiDj.shiftChangeWithin(airAt, HANDOVER_QUIET_MIN) &&
      this.aiDj.isConfigured() &&
      this.canDjSpeak() &&
      !this.aiDj.isBusy &&
      this.aiDj.budget().canSpeak &&
      this.hasListeners() &&
      this.aiDj.hostsAt(airAt, this.djFallbackName()).length
    ) {
      this.resetDjGap();
      void this.prepareDjFor(item, "quiz-winners", { quizBoard: winners });
      return;
    }
    if (!s.enabled || !this.aiDj.isConfigured()) return;
    if (this.djTracks < this.djGap) {
      // Rozestup ještě nedošel — přání posluchače ale AI uvede vždy (když mezi tím hrála aspoň jedna písnička bez slova).
      if (this.djTracks >= 2) void this.maybeAnnounceRequest(item);
      return;
    }
    if (!this.canDjSpeak() || this.aiDj.isBusy) return;
    if (!this.hasListeners()) return;
    // Měsíční rozpočet znaků — když dnes nezbývá, mlčí (nespouští zbytečně model).
    if (!this.aiDj.budget().canSpeak) return;
    // Nikdo nemá směnu → AutoDJ, nic se nechystá (rozestup se nepočítá znovu).
    if (!this.aiDj.hostsAt(new Date(), this.djFallbackName()).length) return;
    // Za chvíli je předávka směny → teď mlčet (dva vstupy pár minut po sobě zní hloupě
    // a stojí kredity). Rozestup zůstává naplněný, předávka ho pak vynuluje.
    if (this.aiDj.shiftChangeWithin(airAt, HANDOVER_QUIET_MIN)) return;
    this.resetDjGap();
    void this.prepareDjFor(item);
  }

  /** Změnila se směna k začátku další skladby? → vstup s předávkou. Vrací true, když se vstup chystá. */
  private handleShiftChange(item: PreparedTrack): boolean {
    const fallback = this.djFallbackName();
    // Směna platí ve chvíli, kdy vstup zazní — na začátku další skladby.
    let at = this.nextTrackStartsAt();
    // Předávka patří na hranici skladeb, která je změně směny nejblíž: když směna končí
    // za 2 minuty a další hranice bude až za 4, předávka zazní už teď (nejvýš 15 min předem).
    let early = false;
    {
      const after = new Date(at.getTime() + (item.durationSec || 210) * 1000);
      const change = this.aiDj.shiftChangeBetween(at, after);
      if (change) {
        const before = change.getTime() - at.getTime();
        if (before <= HANDOVER_QUIET_MIN * 60_000 && before < after.getTime() - change.getTime()) {
          at = new Date(change.getTime() + 60_000);
          early = true;
        }
      }
    }
    const arrivingHosts = this.aiDj.hostsAt(at, fallback);
    const names = arrivingHosts.map((h) => h.name);
    const prev = this.aiDj.shiftNames();
    if (prev === null) {
      // Po startu rádia se nikdo znovu nepředstavuje (čas nástupu se vezme ze směny).
      this.aiDj.setShiftNames(names, null);
      return false;
    }
    const same =
      prev.length === names.length && prev.every((n) => names.includes(n));
    if (same) return false;
    const leaving = prev.filter((n) => !names.includes(n));
    const arriving = names.filter((n) => !prev.includes(n));
    const staying = names.filter((n) => prev.includes(n));
    const silently = () => {
      this.shiftPendingSince = null;
      this.aiDj.setShiftNames(names, at.getTime());
      return false;
    };
    // Nikdo neposlouchá → směna se přepne potichu (nikdo pak netvrdí, že právě nastoupil).
    if (!this.hasListeners()) {
      radioLog("🤖", c.dim(`Směna se přepnula potichu (nikdo neposlouchá): ${leaving.join(", ") || "—"} → ${arriving.join(", ") || "jen hudba"}`));
      return silently();
    }
    // Předávka zazní vždycky, když někdo poslouchá — nezávisle na rozestupu vstupů
    // i na denním přídělu kreditů. Čeká jen na živý mikrofon / pauzu na slovo
    // (nebo vyčerpaný měsíc) — to zkusí u další skladby, po 45 minutách přepne potichu.
    if (!this.canDjSpeak() || !this.aiDj.budget().canSpeakEssential) {
      this.shiftPendingSince ??= Date.now();
      if (Date.now() - this.shiftPendingSince > 45 * 60_000) return silently();
      return false;
    }
    this.shiftPendingSince = null;
    this.aiDj.setShiftNames(names, at.getTime());
    if (!leaving.length && !arriving.length) return false;
    // Hlasy podle aktuálních nastavení (stejné jméno = stejný hlas).
    const all = this.aiDj.radioHosts();
    const voiceOf = (n: string) =>
      all.find((h) => h.name === n && h.enabled !== false && h.voiceId)
        ?.voiceId;
    const leaver = leaving
      .map((n) => ({ name: n, voiceId: voiceOf(n) ?? "" }))
      .filter((h) => h.voiceId)
      .slice(0, 1);
    const newcomers = arrivingHosts.filter((h) => arriving.includes(h.name));
    const stayer = arrivingHosts.find((h) => staying.includes(h.name));
    // Kdo mluví (nejvýš dva):
    //  - jen příchod k někomu, kdo už vysílá → ten ho přivítá, nový se představí,
    //  - jen odchod, někdo zůstává → odcházející se rozloučí, kolega pokračuje,
    //  - jinak odcházející předá příchozímu (kdo zůstává, se jen zmíní).
    const speakers =
      stayer && !leaving.length
        ? [stayer, ...newcomers.slice(0, 1)]
        : stayer && !arriving.length
          ? [...leaver, stayer]
          : leaver.length
            ? [...leaver, ...newcomers.slice(0, 1)]
            : newcomers.slice(0, 2);
    if (!speakers.length) return false;
    this.resetDjGap();
    // Předávka kolem celé nahradí i zprávy v celou (dva vstupy za sebou by byly moc).
    const hourOf = stationClock(new Date(at.getTime() + 10 * 60_000));
    this.djHourlyKey = `${hourOf.date} ${hourOf.hour}`;
    radioLog(
      "🤖",
      c.cyan(
        `Předávka směny: ${leaving.join(", ") || "—"} → ${arriving.join(", ") || "jen hudba"}${staying.length ? ` (zůstává ${staying.join(", ")})` : ""} · mluví ${speakers.map((h) => h.name).join(" & ")}`,
      ),
    );
    void (async () => {
      // Píše se jiný vstup → počkat, až doběhne (předávka ho pak nahradí), ne odkládat o skladbu.
      for (let i = 0; i < 60 && this.aiDj.isBusy && this.main?.uuid === item.uuid; i++)
        await new Promise((r) => setTimeout(r, 2000));
      const ok =
        !this.aiDj.isBusy &&
        this.main?.uuid === item.uuid &&
        (await this.prepareDjFor(item, "handover", {
          hosts: speakers,
          handover: {
            leaving,
            arriving,
            staying,
            ...(early ? { at: at.toISOString() } : {}),
          },
        }));
      if (ok) {
        this.handoverRetries = 0;
        return;
      }
      // Nepovedlo se (chyba modelu, skladba mezitím skončila) → zkusit u další skladby, nejvýš 2×.
      if (this.handoverRetries++ < 2) {
        radioLog("🤖", c.yellow("Předávka se nepovedla — zkusím ji u další skladby"));
        this.aiDj.setShiftNames(prev, null);
      } else this.handoverRetries = 0;
    })();
    return true;
  }

  /**
   * Každý vstup (běžný, předávka, zprávy v celou, přání) se počítá stejně:
   * počítadlo od nuly a nový rozestup — další běžný vstup až po celé mezeře.
   */
  private genreBusy = false;

  private resetDjGap(): void {
    this.djTracks = 0;
    this.djGap = this.djPlan.shift() ?? this.aiDj.nextGap();
    // V noci mluví AI méně — rozestup o 2 skladby delší.
    if (isNightHour(stationClock().hour)) this.djGap += 2;
  }

  /** Další skladba je přání posluchače → AI ho uvede mimo běžný rozestup. */
  private async maybeAnnounceRequest(current: PreparedTrack): Promise<void> {
    for (let i = 0; i < 30 && !this.next && this.started; i++) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    const next = this.next;
    if (
      !next ||
      next.source !== "request" ||
      this.djClip ||
      this.main?.uuid !== current.uuid
    )
      return;
    const req = [...this.requestLog]
      .reverse()
      .find((r) => r.uuid === next.uuid && r.status === "approved");
    // Přání s hlasovkou: pustí se hlasovka a AI pak odpoví na ni.
    if (!req || req.hasVoice) return;
    if (!this.canDjSpeak() || this.aiDj.isBusy || !this.aiDj.budget().canSpeak)
      return;
    if (!this.hasListeners()) return;
    if (!this.aiDj.hostsAt(new Date(), this.djFallbackName()).length) return;
    this.resetDjGap();
    radioLog(
      "🤖",
      c.cyan(`AI uvede přání${req.from ? ` od ${req.from}` : ""}`),
    );
    await this.prepareDjFor(current, "request");
  }

  /** Počká na připravenou další skladbu a napíše + namluví vstup k jejímu začátku. */
  private async prepareDjFor(
    current: PreparedTrack,
    focus?: AiDjFocus,
    extra?: Partial<
      Pick<DjContext, "hosts" | "handover" | "summary" | "quizResult" | "quizKind" | "quizBoard">
    >,
  ): Promise<boolean> {
    for (let i = 0; i < 30 && !this.next && this.started; i++) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    const next = this.next;
    if (!next || !this.ffmpegPath || !this.hasListeners()) return false;
    let round: QuizRound | null = null;
    try {
      const ctx = {
        ...(await this.buildDjContext(current.meta, next, focus)),
        ...extra,
      };
      if (ctx.focus === "quiz") {
        round = this.beginQuiz(next, extra?.quizKind);
        if (round) ctx.quizKind = round.kind;
        else ctx.focus = "music";
      }
      const seg = await this.aiDj.createSegment(ctx, this.ffmpegPath);
      // Vstup patří jen k téhle skladbě — po skipu nebo změně fronty se nepustí.
      // Polovina krátkých vstupů začne už přes konec dohrávající skladby (zprávy ne — ty patří k celé).
      const outro =
        focus !== "hourly-news" &&
        focus !== "handover" &&
        focus !== "quiz-answer" &&
        seg.durationSec > 0 &&
        seg.durationSec <= 14 &&
        Math.random() < 0.5
          ? Math.min(8, seg.durationSec * 0.6) + getCrossfadeSec() * 0.5
          : undefined;
      this.djClip = { id: seg.id, forUuid: next.uuid, outroSec: outro, durationSec: seg.durationSec };
      this.djClipLabel = seg.hosts.join(" & ") || null;
      this.deferAfterSegment(seg.id, ctx.focus);
      radioLog("🤖", c.cyan("AI vstup čeká na další písničku"), `před: ${next.meta.artist} — ${next.meta.title}`.slice(0, 90) + (outro ? " · začne už přes přechod" : ""));
      return true;
    } catch (err) {
      radioLog("🤖", c.yellow("AI vstup se nepovedl — přeskočeno, hraje dál hudba"), (err instanceof Error ? err.message : String(err)).slice(0, 120));
      this.dropQuiz(round);
      return false;
    }
  }

  private async buildDjContext(
    justPlayed: RadioNowPlaying | null,
    next: PreparedTrack | null,
    forceFocus?: AiDjFocus,
    voiceReply?: { id?: string; from: string | null; text: string },
  ): Promise<DjContext> {
    const notes = (await listMessages().catch(() => []))
      .filter(
        (m) =>
          m.text &&
          !this.djUsedNotes.has(m.id) &&
          Date.now() - Date.parse(m.createdAt) < 60 * 60_000,
      )
      .slice(0, 2);
    const s = this.aiDj.config;
    // Moderátoři se vybírají před tématem — pokec jde jen se dvěma.
    const hosts = this.aiDj.pickHosts(this.djFallbackName());
    let focus: AiDjFocus =
      forceFocus ??
      // Přání posluchače má vždy přednost — AI ho uvede a poděkuje.
      (next?.source === "request" ? "request" : null) ??
      pickFocus(this.djRound++, {
        news: s.news && this.newsAllowed(this.nextTrackStartsAt()),
        weather: s.weather,
        hasNotes: notes.length > 0,
        sport: s.sport !== false && Date.now() - this.lastSportAt > 90 * 60_000,
        trivia: s.trivia !== false && !!next && !this.quiz,
        invite: s.invite !== false,
        quiz:
          s.quiz !== false &&
          !!next &&
          !this.quiz &&
          Date.now() - this.lastQuizAt > QUIZ_GAP_MIN * 60_000,
        question: s.dayQuestion !== false && this.activities.questionDue(),
        questionRead: s.dayQuestion !== false && this.activities.readDue(),
        chat: !!next && this.chatAllowed(hosts, this.nextTrackStartsAt()),
      });
    // Pokec ze studia bez dvojice na směně → běžná nálada.
    if (focus === "chat" && new Set(hosts.map((h) => h.name)).size < 2) focus = "vibe";
    if (focus === "listeners") notes.forEach((n) => this.djUsedNotes.add(n.id));
    const req =
      next?.source === "request"
        ? [...this.requestLog]
            .reverse()
            .find((r) => r.uuid === next.uuid && r.status === "approved")
        : undefined;
    return {
      stationName: getStationConfig().name,
      hosts,
      focus,
      justPlayed: justPlayed
        ? {
            artist: spokenArtist(justPlayed.artist),
            title: spokenTitle(justPlayed.title),
            album: justPlayed.album,
            year: justPlayed.year,
            genre: genreOf(justPlayed.uuid)?.genre ?? null,
            energy: genreOf(justPlayed.uuid)?.energy ?? null,
          }
        : null,
      next: next
        ? {
            artist: spokenArtist(next.meta.artist),
            title: spokenTitle(next.meta.title),
            album: next.meta.album,
            year: next.meta.year,
            genre: genreOf(next.uuid)?.genre ?? null,
            energy: genreOf(next.uuid)?.energy ?? null,
            requestFrom: req?.from,
            requestMessage: req?.message,
          }
        : null,
      listenerNotes:
        focus === "listeners"
          ? notes.map((n) => ({
              id: n.id,
              from: n.from,
              text: n.text,
              // Označený vzkaz nebo text, který neprojde kontrolou éteru, AI ignoruje.
              flagged: n.flagged || !isAirSafe(n.text),
            }))
          : [],
      recentHour: this.aiDj.plays
        .filter((p) => Date.now() - p.at < 3600_000)
        .reverse()
        .map(({ artist, title }) => ({ artist: spokenArtist(artist), title: spokenTitle(title) })),
      nextArtistToday: next ? this.artistPlaysToday(next.meta.artist) : 0,
      stats: {
        listeners: this.listenerCount,
        nextPlaysRecent: next
          ? this.history.filter((u) => u === next.uuid).length
          : 0,
      },
      voiceReply: voiceReply ?? null,
      ...this.activityContext(focus),
      upcoming: this.djUpcoming(next?.uuid ?? null),
      // Vstup k další skladbě zazní až na jejím začátku; odpověď na hlasovku hned.
      airAt: (next && !voiceReply
        ? this.nextTrackStartsAt()
        : new Date()
      ).toISOString(),
    };
  }

  /** Podklady k otázce dne pro vstup (otázka / vybrané odpovědi). */
  private activityContext(focus: AiDjFocus): Partial<DjContext> {
    if (focus === "question") return { dayQuestion: { text: this.activities.pickQuestion() } };
    if (focus === "question-read") {
      const r = this.activities.answersToRead();
      return r ? { dayQuestion: { text: r.question, answers: r.answers } } : { focus: "music" };
    }
    return {};
  }

  getAiDjState(): AiDjState {
    // Návrh pro písničku, která už začala (nebo zmizela z fronty), neplatí.
    const d = this.aiDj.currentDraft;
    if (d && d.forUuid !== this.next?.uuid) this.aiDj.discardDraft(d.id);
    return this.aiDj.state();
  }

  /** Studio: schválit (případně upravený) návrh vstupu → namluvit a pustit na začátku další písničky, nebo zahodit. */
  async aiDjDraft(input: {
    id?: unknown;
    lines?: unknown;
    discard?: unknown;
  }): Promise<{ ok: boolean; error?: string }> {
    const id = typeof input.id === "string" ? input.id : "";
    const draft = this.aiDj.currentDraft;
    if (!draft || draft.id !== id) return { ok: false, error: "Návrh už neplatí." };
    if (input.discard === true) {
      this.aiDj.discardDraft(id);
      return { ok: true };
    }
    const ffmpegPath = this.ffmpegPath;
    if (!ffmpegPath) return { ok: false, error: "Chybí ffmpeg." };
    if (!this.next || this.next.uuid !== draft.forUuid) {
      this.aiDj.discardDraft(id);
      return { ok: false, error: "Mezitím začala jiná písnička — návrh jsem zahodil, napiš nový." };
    }
    if (!this.canDjSpeak()) return { ok: false, error: "Teď mluví moderátor nebo je pauza." };
    if (this.aiDj.isBusy) return { ok: false, error: "Připravuje se jiný vstup, zkus to za chvilku." };
    const taken = this.aiDj.takeDraft(id, input.lines);
    if (!taken) return { ok: false, error: "Návrh je prázdný." };
    void (async () => {
      try {
        const seg = await this.aiDj.createSegment(taken.ctx, ffmpegPath, true, taken.pre);
        if (this.next?.uuid !== taken.forUuid) {
          radioLog("🤖", c.dim("Schválený vstup hotový, ale písnička mezitím začala — zahozen"));
          return;
        }
        // Ruční vstup má přednost před automatickým, který se mezitím mohl připravit.
        this.djClip = { id: seg.id, forUuid: taken.forUuid, durationSec: seg.durationSec };
        this.djClipLabel = seg.hosts.join(" & ") || null;
        this.resetDjGap();
        this.deferAfterSegment(seg.id, taken.ctx.focus);
        radioLog("🤖", c.cyan("Schválený AI vstup čeká na další písničku"), this.next ? `před: ${this.next.meta.artist} — ${this.next.meta.title}`.slice(0, 90) : undefined);
      } catch (err) {
        radioLog("🤖", c.yellow("Schválený AI vstup se nepovedl — přeskočeno, hraje dál hudba"), (err instanceof Error ? err.message : String(err)).slice(0, 120));
      }
    })();
    return { ok: true };
  }

  async setAiDjSettings(input: unknown): Promise<AiDjState> {
    const r = (input && typeof input === "object" ? input : {}) as {
      rate?: { id?: unknown; value?: unknown };
    };
    if (r.rate) {
      await this.aiDj.rate(r.rate.id, r.rate.value);
      return this.aiDj.state();
    }
    await this.aiDj.update(input);
    // Nový rozsah platí hned, ne až po dalším vstupu.
    this.djGap = null;
    this.djPlan = [];
    return this.aiDj.state();
  }

  // ───────────────────────── Kvíz ─────────────────────────

  /** Začala skladba → posune kvíz: otevřít (kvízová písnička), odhalit (další), uklidit. */
  private advanceQuiz(item: PreparedTrack, clipAired: boolean): void {
    const q = this.quiz;
    if (!q) return;
    if (q.phase === "pending") {
      // Otázka nezazněla (skip, mikrofon, změna fronty) → kvíz se neotevře.
      if (q.forUuid !== item.uuid || !clipAired) {
        this.quiz = null;
        return;
      }
      q.phase = "open";
      this.announce(() => {
        if (this.quiz !== q) return;
        q.visible = true;
        this.emitStatus(true);
        // Odběratelům upozornění: „Kvíz právě začal!“ (text si stáhne service worker ze stavu).
        void this.push
          .notifyAll(300)
          .then((r) => {
            if (r.sent || r.removed)
              radioLog("🔔", c.cyan(`Kvíz: upozornění ${r.sent}× odesláno${r.removed ? `, ${r.removed} zaniklých odběrů smazáno` : ""}`));
          })
          .catch((err: unknown) => console.warn("[push]", err));
      });
      // Tipy do ~75 s před koncem písničky — pak se napíše a namluví odpověď.
      const closeSec = Math.max(30, (item.durationSec || 200) - 75);
      setTimeout(() => void this.closeQuiz(q, item), closeSec * 1000);
      return;
    }
    if (q.phase === "open" || q.phase === "closed") {
      // Kvízová písnička dohrála → odpověď zazní na začátku téhle skladby.
      if (q.phase === "open") {
        q.phase = "closed";
        q.result = this.finishQuiz(q);
      }
      q.revealUuid = item.uuid;
      this.announce(() => {
        if (this.quiz !== q) return;
        q.phase = "revealed";
        this.emitStatus(true);
      });
      return;
    }
    if (q.phase === "revealed" && q.revealUuid !== item.uuid) {
      this.announce(() => {
        if (this.quiz !== q) return;
        this.quiz = null;
        this.emitStatus(true);
      });
    }
  }

  private async closeQuiz(q: QuizRound, item: PreparedTrack): Promise<void> {
    if (this.quiz !== q || q.phase !== "open" || this.main?.uuid !== item.uuid) return;
    q.phase = "closed";
    const result = this.finishQuiz(q);
    q.result = result;
    this.emitStatus(true);
    radioLog(
      "🤖",
      c.cyan(`Kvíz uzavřen — ${result.total} tipů, ${result.right} správně`),
    );
    // Na začátek další skladby už je připravený jiný vstup (předávka…) → odpověď jen na webu.
    if (this.djClip && this.djClip.forUuid === this.next?.uuid) return;
    if (!this.canDjSpeak() || !this.hasListeners() || !this.aiDj.budget().canSpeak) return;
    if (!this.aiDj.hostsAt(new Date(), this.djFallbackName()).length) return;
    for (let i = 0; i < 10 && this.aiDj.isBusy; i++) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (this.aiDj.isBusy || this.quiz !== q || this.main?.uuid !== item.uuid) return;
    this.resetDjGap();
    await this.prepareDjFor(item, "quiz-answer", { quizResult: result });
  }

  /**
   * Kvíz pro další skladbu — založí se hned (interpret se schová už v „Hraje další“),
   * otevře se, až otázka zazní. Null = nejde (už jeden běží, chybí rok).
   */
  private beginQuiz(next: PreparedTrack, kind?: QuizKind): QuizRound | null {
    if (this.quiz) return null;
    const k: QuizKind = kind ?? (next.meta.year && Math.random() < 0.5 ? "year" : "artist");
    if (k === "year" && !/\d{4}/.test(next.meta.year ?? "")) return null;
    const q: QuizRound = {
      id: randomUUID(),
      kind: k,
      artist: next.meta.artist,
      title: next.meta.title,
      year: next.meta.year ?? "",
      forUuid: next.uuid,
      phase: "pending",
      visible: false,
      answers: new Map(),
    };
    this.quiz = q;
    this.lastQuizAt = Date.now();
    this.emitStatus(true);
    return q;
  }

  /** Otázka se nepovedla / nezazní → kvíz pryč (a interpret zase vidět). */
  private dropQuiz(q: QuizRound | null): void {
    if (q && this.quiz === q) {
      this.quiz = null;
      this.emitStatus(true);
    }
  }

  /** Vyhodnotí kvíz a jednou rozdá body do týdenního žebříčku (jen tipům se jménem). */
  private finishQuiz(q: QuizRound): QuizResult {
    const result = this.quizResult(q);
    if (!q.awarded) {
      q.awarded = true;
      const right = Number(/\d{4}/.exec(q.year)?.[0]);
      const winners = [...q.answers.entries()]
        .filter(([, a]) =>
          a.name && !a.flagged && !a.hidden &&
          (q.kind === "artist" ? artistGuessMatches(a.guess, q.artist) : a.year === right),
        )
        .map(([voter, a]) => ({ voter, name: a.name, net: a.net || null }));
      this.activities.award(winners);
    }
    return result;
  }

  getActivities(): { board: { week: string; top: BoardRow[] }; question: PublicQuestion | null } {
    return { board: this.activities.board(), question: this.activities.publicQuestion() };
  }

  /** Studio: odpovědi na otázku dne, tipy probíhajícího kvízu a žebříček. */
  getActivityModeration(opts: { limit?: unknown; offset?: unknown } = {}): ActivityModeration & {
    quiz: {
      kind: QuizKind;
      artist: string;
      title: string;
      phase: QuizRound["phase"];
      answers: { id: string; name: string; guess: string; correct: boolean; flagged: boolean; hidden: boolean }[];
    } | null;
  } {
    const q = this.quiz;
    const right = q ? Number(/\d{4}/.exec(q.year)?.[0]) : 0;
    return {
      ...this.activities.moderation(opts),
      quiz: q
        ? {
            kind: q.kind,
            artist: q.artist,
            title: q.title,
            phase: q.phase,
            answers: [...q.answers.entries()]
              .sort(([, x], [, y]) => y.at - x.at)
              .slice(0, 100)
              .map(([id, a]) => ({
                id,
                name: a.name,
                guess: a.guess,
                correct: q.kind === "artist" ? artistGuessMatches(a.guess, q.artist) : a.year === right,
                flagged: a.flagged,
                hidden: !!a.hidden,
              })),
          }
        : null,
    };
  }

  /** Studio: skrýt odpověď / tip v kvízu, vyřadit hráče ze žebříčku. */
  moderateActivity(input: {
    target?: unknown;
    id?: unknown;
    hidden?: unknown;
    action?: unknown;
  }): { ok: boolean; error?: string; count?: number } {
    if (input.action === "hideAllFlagged") return { ok: true, count: this.activities.hideAllFlagged() };
    const id = typeof input.id === "string" ? input.id : "";
    const hidden = input.hidden !== false;
    let ok = false;
    if (input.target === "answer") ok = this.activities.hideAnswer(id, hidden);
    else if (input.target === "player") ok = this.activities.removePlayer(id);
    else if (input.target === "quiz") {
      const a = this.quiz?.answers.get(id);
      // Po vyhodnocení už body i jména platí — skrývat jde jen do uzavření.
      if (a && this.quiz && !this.quiz.awarded) {
        a.hidden = hidden;
        ok = true;
      } else if (a) return { ok: false, error: "Kvíz už je vyhodnocený." };
    }
    return ok ? { ok: true } : { ok: false, error: "Položka nenalezena." };
  }

  answerQuestion(input: { name?: unknown; text?: unknown; voter?: unknown; net?: unknown }) {
    return this.activities.answer(input);
  }

  /**
   * Běžné zprávy jen s odstupem: ne do 40 min po posledních a ne, když se blíží zprávy v celou
   * (jinak v 17:53 zprávy a v 17:57 znovu).
   */
  private newsAllowed(airAt: Date): boolean {
    if (Date.now() - this.lastNewsAt < 40 * 60_000) return false;
    const clk = stationClock(airAt);
    if (clk.minute >= 25 && (clk.hour + 1) % newsEveryH() === 0) return false;
    if (clk.minute <= 10 && clk.hour % newsEveryH() === 0) return false;
    return true;
  }

  /**
   * Smí teď zaznít pokec dvou moderátorů? Stejná pravidla jako ostatní témata (kvíz, zprávy v celou,
   * předávka) + perioda AI_DJ_CHAT_EVERY_MIN a rozpočet do 85 % dnešního přídělu (AiDj.chatBlocked).
   */
  private chatAllowed(hosts: { name: string }[], airAt: Date): boolean {
    const s = this.aiDj.config;
    const clk = stationClock(airAt);
    // Zprávy v celou za chvíli (od :45 před zpravodajskou hodinou) → pokec by se s nimi tloukl.
    const newsSoon =
      !!s.news && s.hourlyNews !== false && clk.minute >= 45 && (clk.hour + 1) % newsEveryH() === 0;
    const why = this.aiDj.chatBlocked(
      hosts.map((h) => ({ name: h.name, voiceId: "" })),
      {
        quiz: !!this.quiz,
        newsSoon,
        shiftSoon: this.aiDj.shiftChangeWithin(airAt, CHAT_SHIFT_QUIET_MIN),
      },
    );
    return why === null;
  }

  /** Vstupy čekající na odvysílání: id klipu → téma. Zapíše se až ve chvíli, kdy hlas opravdu začne. */
  private pendingAfter = new Map<string, AiDjFocus>();

  /**
   * Co vstup „způsobí“ (otázka dne se otevře na webu, odpovědi se označí za přečtené…) se nesmí stát,
   * dokud hlas nezazněl — vstup mohl čekat na další písničku nebo se po skipu vůbec nepustit.
   */
  private deferAfterSegment(id: string, focus: AiDjFocus): void {
    if (this.pendingAfter.size >= 16) this.pendingAfter.delete(this.pendingAfter.keys().next().value!);
    this.pendingAfter.set(id, focus);
  }

  /** Povedený vstup → zapsat, co zaznělo (otázka dne položená / přečtená, vítězové vyhlášení). */
  private afterSegment(focus: AiDjFocus): void {
    if (focus === "news" || focus === "hourly-news") this.lastNewsAt = Date.now();
    if (focus === "sport") this.lastSportAt = Date.now();
    if (focus === "question") this.activities.markAsked();
    else if (focus === "question-read") this.activities.markRead();
    else if (focus === "quiz-winners") this.activities.markWinnersAnnounced();
  }

  private quizResult(q: QuizRound): QuizResult {
    const right = Number(/\d{4}/.exec(q.year)?.[0]);
    const all = [...q.answers.values()].sort((x, y) => x.at - y.at);
    const correct = all.filter((a) =>
      q.kind === "artist" ? artistGuessMatches(a.guess, q.artist) : a.year === right,
    );
    const seen = new Set<string>();
    const winners: string[] = [];
    for (const a of correct) {
      if (a.flagged || a.hidden || !a.name) continue;
      const key = a.name.toLocaleLowerCase("cs");
      if (seen.has(key)) continue;
      seen.add(key);
      winners.push(a.name);
    }
    let closest: QuizResult["closest"] = null;
    if (q.kind === "year" && !correct.length && all.length) {
      const best = all.reduce((b, a) =>
        Math.abs((a.year ?? 0) - right) < Math.abs((b.year ?? 0) - right) ? a : b,
      );
      closest = { name: best.flagged || best.hidden ? "" : best.name, year: best.year ?? 0 };
    }
    return {
      kind: q.kind,
      artist: q.artist,
      title: q.title,
      year: right ? String(right) : q.year,
      total: all.length,
      right: correct.length,
      winners,
      closest,
    };
  }

  private publicQuiz(): PublicQuiz | null {
    const q = this.quiz;
    if (!q || !q.visible || q.phase === "pending") return null;
    const r = q.phase === "revealed" ? q.result : undefined;
    return {
      id: q.id,
      kind: q.kind,
      phase: q.phase,
      artist: q.kind === "artist" && q.phase !== "revealed" ? QUIZ_HIDDEN : q.artist,
      title: q.title,
      answers: q.answers.size,
      result: r
        ? {
            answer: r.kind === "artist" ? r.artist : r.year,
            winners: r.winners.slice(0, 10),
            right: r.right,
            total: r.total,
            closest: r.closest,
          }
        : null,
    };
  }

  /** Tip posluchače z webu — jeden na posluchače (voter = otisk IP z webu). */
  submitQuizAnswer(input: {
    id?: unknown;
    name?: unknown;
    year?: unknown;
    answer?: unknown;
    voter?: unknown;
    net?: unknown;
  }): { ok: boolean; error?: string } {
    const q = this.quiz;
    if (!q || !q.visible || q.id !== input.id)
      return { ok: false, error: "Tenhle kvíz už neběží." };
    if (q.phase !== "open")
      return { ok: false, error: "Tipy jsou uzavřené, odpověď uslyšíš za chvíli." };
    const voter = typeof input.voter === "string" ? input.voter.slice(0, 80) : "";
    if (!voter) return { ok: false, error: "Tip se nepodařilo odeslat." };
    if (q.answers.has(voter))
      return { ok: false, error: "Tip už máš poslaný, jen jeden na posluchače." };
    if (q.answers.size >= QUIZ_MAX_ANSWERS) return { ok: false, error: "Kvíz je plný." };
    const net = typeof input.net === "string" ? input.net.slice(0, 80) : "";
    let fromNet = 0;
    for (const a of q.answers.values()) if (a.net === net) fromNet++;
    if (fromNet >= QUIZ_PER_NETWORK)
      return { ok: false, error: "Z této sítě už přišlo tipů dost." };
    let year: number | null = null;
    let guess = "";
    if (q.kind === "artist") {
      guess = cleanInput(input.answer, 60).trim();
      if (guess.length < 2) return { ok: false, error: "Napiš, kdo podle tebe zpívá." };
    } else {
      year = Number(input.year);
      const maxYear = Number(stationClock().date.slice(0, 4));
      if (!Number.isInteger(year) || year < 1900 || year > maxYear)
        return { ok: false, error: `Napiš rok mezi 1900 a ${maxYear}.` };
      guess = String(year);
    }
    const raw = cleanInput(input.name, 24);
    if (containsLink(raw) || containsLink(guess)) return { ok: false, error: "Odkaz místo jména nejde." };
    const name = censor(airSafe(raw));
    q.answers.set(voter, {
      name: name.text.trim(),
      flagged: name.flagged,
      year,
      guess,
      at: Date.now(),
      net,
    });
    return { ok: true };
  }

  /**
   * Studio: vstup na vyžádání. Píše se a namlouvá hned na pozadí, ale zazní až
   * mezi písničkami — na začátku té další (ne přes rozehranou skladbu).
   */
  async aiDjNow(
    opts: { quiz?: QuizKind; focus?: AiDjFocus; draft?: boolean } = {},
  ): Promise<{ ok: boolean; error?: string; pending?: boolean }> {
    const ffmpegPath = this.ffmpegPath;
    if (!ffmpegPath) return { ok: false, error: "Chybí ffmpeg." };
    if (!this.canDjSpeak())
      return { ok: false, error: "Teď mluví moderátor nebo je pauza." };
    if (this.aiDj.isBusy)
      return { ok: false, error: "Vstup se už připravuje." };
    if (!this.aiDj.isConfigured())
      return { ok: false, error: "AI moderátor není nastavený." };
    if (!this.aiDj.hostsAt(new Date(), this.djFallbackName()).length) {
      return {
        ok: false,
        error: "Teď nemá směnu žádný AI moderátor (studio → Moderátoři).",
      };
    }
    if (this.djClip && this.djClip.forUuid === this.next?.uuid)
      return { ok: false, error: "Vstup už je připravený na další písničku." };
    if (
      opts.focus === "chat" &&
      new Set(this.aiDj.hostsAt(new Date(), this.djFallbackName()).map((h) => h.name)).size < 2
    )
      return { ok: false, error: "Pokec potřebuje dva moderátory na směně — teď je tu jen jeden." };
    if (opts.quiz && this.quiz) return { ok: false, error: "Kvíz už běží." };
    if (opts.quiz === "year" && this.next && !/\d{4}/.test(this.next.meta.year ?? ""))
      return {
        ok: false,
        error: "Další písnička nemá v knihovně rok — dej kvíz na interpreta.",
      };
    // Vstup se připraví hned, ale zazní až mezi písničkami — na začátku té další.
    this.resetDjGap();
    void (async () => {
      let round: QuizRound | null = null;
      try {
        for (let i = 0; i < 30 && !this.next && this.started; i++)
          await new Promise((r) => setTimeout(r, 2000));
        const next = this.next;
        if (!next) return;
        const ctx = await this.buildDjContext(
          this.nowPlaying,
          next,
          opts.quiz ? "quiz" : opts.focus,
        );
        if (opts.draft && !opts.quiz) {
          // Jen text ke schválení ve studiu — hlas až po „Namluvit“.
          await this.aiDj.draftSegment(ctx, {
            forUuid: next.uuid,
            forLabel: `${next.meta.artist} — ${next.meta.title}`,
          });
          radioLog("🤖", c.dim("AI vstup ze studia: návrh čeká na schválení"));
          return;
        }
        if (opts.quiz) {
          round = this.beginQuiz(next, opts.quiz);
          if (!round) return;
          ctx.quizKind = round.kind;
        }
        const seg = await this.aiDj.createSegment(ctx, ffmpegPath, true);
        if (this.next?.uuid !== next.uuid) {
          radioLog(
            "🤖",
            c.dim("AI vstup hotový, ale písnička mezitím začala — zahozen"),
          );
          this.dropQuiz(round);
          return;
        }
        this.djClip = { id: seg.id, forUuid: next.uuid, durationSec: seg.durationSec };
        this.djClipLabel = seg.hosts.join(" & ") || null;
        this.deferAfterSegment(seg.id, ctx.focus);
        radioLog(
          "🤖",
          c.cyan("AI vstup čeká na další písničku"),
          `před: ${next.meta.artist} — ${next.meta.title}`.slice(0, 90),
        );
      } catch (err) {
        radioLog("🤖", c.yellow("AI vstup se nepovedl — přeskočeno, hraje dál hudba"), (err instanceof Error ? err.message : String(err)).slice(0, 120));
        this.dropQuiz(round);
      }
    })();
    return { ok: true, pending: true };
  }

  // ───────────────────────── příprava další skladby ─────────────────────────

  private disposePrepared(item: PreparedTrack): void {
    item.deck.dispose();
    item.stinger?.deck.dispose();
  }

  private markBroken(uuid: string, reason: string): void {
    this.broken.add(uuid);
    this.brokenInfo[uuid] = { reason, at: new Date().toISOString() };
  }

  private isCorrupt(probed: number, metaDuration: number): boolean {
    if (metaDuration <= 0) return probed < 15;
    return probed < Math.min(30, metaDuration * 0.25);
  }

  private async getPlayableDuration(
    uuid: string,
    filepath: string,
  ): Promise<number> {
    const cached = this.durationCache.get(uuid);
    if (cached) return cached;
    let dur = 0;
    if (this.ffmpegPath) {
      dur = await probePlayableDuration(filepath, this.ffmpegPath).catch(
        () => 0,
      );
    }
    if (dur <= 0) dur = (await probeDuration(filepath)) ?? 0;
    if (dur <= 0) {
      const track = await getTrack(uuid);
      dur = track?.playDuration ?? track?.duration ?? 0;
    }
    if (dur > 0) this.durationCache.set(uuid, dur);
    return dur;
  }

  private async prepareTrack(
    uuid: string,
    source: TrackSource,
    offsetSec: number,
  ): Promise<PreparedTrack | null> {
    if (!this.ffmpegPath) return null;
    const catalog = await getCatalog().catch(() => new Map<string, CatalogEntry>());
    const entry = catalog.get(uuid);
    const track = entry ? null : await getTrack(uuid);
    if (!entry && !track) return null;

    const filepath = await ensureBroadcastFile(uuid);
    if (!filepath) {
      radioLog.warn(`Chybí zvukový soubor: ${entry ? `${entry.artist} — ${entry.title}` : (track?.title ?? uuid)}`, "skladba přeskočena a označena jako vadná");
      this.markBroken(uuid, "Chybí zvukový soubor");
      return null;
    }

    const analysis = await getMixAnalysis(this.ffmpegPath, filepath, uuid);
    const durationSec =
      analysis && analysis.playEnd > 5
        ? analysis.playEnd
        : await this.getPlayableDuration(uuid, filepath);
    const metaDuration = (entry?.durationSec ?? track?.duration ?? 0) || 0;
    if (durationSec <= 0) {
      // Žádná sonda nevrátila délku (ffmpeg přetížený / dočasně nedostupný) — nemusí jít o vadný soubor:
      // ve studiu vidět jako problém, ale rotace to zkusí znovu za RETRY_LATER_MS (prepareNext → retryLater).
      radioLog.warn(
        `Skladbu nejde změřit: ${entry ? `${entry.artist} — ${entry.title}` : uuid}`,
        "přeskočena, zkusím ji později znovu",
      );
      this.durationCache.delete(uuid);
      this.brokenInfo[uuid] = { reason: "Nejde zjistit délku (sonda selhala)", at: new Date().toISOString() };
      return null;
    }
    if (this.isCorrupt(durationSec, metaDuration)) {
      radioLog.warn(
        `Poškozená skladba: ${entry ? `${entry.artist} — ${entry.title}` : uuid}`,
        `${durationSec.toFixed(0)} s místo ${metaDuration.toFixed(0)} s · přeskočena a označena jako vadná`,
      );
      this.durationCache.delete(uuid);
      this.markBroken(
        uuid,
        `Poškozené audio (${durationSec.toFixed(0)} s místo ${metaDuration.toFixed(0)} s)`,
      );
      return null;
    }

    // Úvodní ticho přeskočit (jen od začátku skladby, ne při navázání uprostřed).
    const leadSec =
      offsetSec === 0 && analysis?.startAt && analysis.startAt > 0.3
        ? Math.min(analysis.startAt - 0.1, 3)
        : 0;
    // Sladění tempa: je-li tempo o 2–5 % jiné než u hrající skladby, přehraje se tahle o tolik
    // rychleji/pomaleji (výška zůstane) — pak jdou přechody doba na dobu. RADIO_TEMPO_SYNC=0 vypne.
    let rate = 1;
    const prevTempo = offsetSec === 0 && this.main?.kind === "track" ? this.main.analysis?.tempo : null;
    const myTempo = analysis?.tempo;
    if (
      process.env.RADIO_TEMPO_SYNC !== "0" &&
      prevTempo && myTempo &&
      prevTempo.conf >= 1.8 && myTempo.conf >= 1.8
    ) {
      const d = Math.abs(prevTempo.bpm - myTempo.bpm) / Math.max(prevTempo.bpm, myTempo.bpm);
      if (d > 0.02 && d <= 0.05) rate = prevTempo.bpm / myTempo.bpm;
    }
    const deck = new PcmDeck(this.ffmpegPath, filepath, offsetSec + leadSec, rate).start();
    const ready = await deck.waitReady();
    // Dekodér skončil bez jediného vzorku (nespustil se / soubor nejde dekódovat) — nehrát „prázdnou“ skladbu.
    // Jen pomalý náběh (dekodér dál běží) se nechá hrát jako dřív.
    if (!ready && deck.ended) {
      deck.dispose();
      radioLog.warn(
        `Dekodér nenaběhl: ${entry ? `${entry.artist} — ${entry.title}` : uuid}`,
        "přeskočena, zkusím ji později znovu",
      );
      return null;
    }

    const meta: RadioNowPlaying = entry
      ? toPublic(entry)
      : {
          uuid,
          title: track!.title,
          artist: track!.artist,
          album: track!.album,
          year: track!.year,
          thumbnail: track!.thumbnail,
          durationSec,
        };

    return {
      uuid,
      meta,
      path: filepath,
      durationSec: durationSec / rate,
      offsetSec,
      deck,
      source,
      stinger: null,
      analysis: rate !== 1 && analysis ? scaleAnalysis(analysis, rate) : analysis,
      gain: loudnessGain(analysis?.lufs),
      leadSec: leadSec / rate,
      tempoPct: rate !== 1 && analysis ? (rate - 1) * 100 : undefined,
    };
  }

  private async prepareStinger(): Promise<PreparedStinger | null> {
    if (!this.ffmpegPath) return null;
    const stingerPath = pickMidsongPath(this.midsongConfig);
    if (!stingerPath) return null;
    const analysis = await getMixAnalysis(this.ffmpegPath, stingerPath);
    // Bez koncového ticha — jinak by mezi jinglem a skladbou byla díra.
    const dur = analysis?.playEnd || ((await probeDuration(stingerPath)) ?? 0);
    if (dur <= 0) return null;
    this.midsongDurationSec = dur;
    const deck = new PcmDeck(this.ffmpegPath, stingerPath).start();
    return {
      path: stingerPath,
      durationSec: dur,
      deck,
      gain: loudnessGain(analysis?.lufs),
      // Doznívání (dozvuk, ozvěna) — skladba nastoupí pod ním: max. 1,2 s.
      tailSec: analysis
        ? Math.min(Math.max(analysis.playEnd - analysis.mixAt, STINGER_TAIL_SEC), 1.2)
        : STINGER_TAIL_SEC,
    };
  }

  /** Requesty mají přednost, pak rotace. */
  private takeNextCandidate(): { uuid: string; source: TrackSource } | null {
    const req = this.requests.shift();
    if (req) return { uuid: req, source: "request" };
    const rot = this.queue.shift();
    if (rot) return { uuid: rot, source: "rotation" };
    return null;
  }

  /** Konzole: řádek „další: …“ + jak se k ní přejde (odhad podle analýzy; skutečný přechod se vypíše při startu). */
  private logNext(nxt: PreparedTrack): void {
    try {
      const m = this.main;
      const how: string[] = [];
      if (nxt.stinger) how.push("přes jingle");
      else if (m?.kind === "track" && nxt.offsetSec === 0) {
        if (getRadioTransition() === "cut") how.push("střih");
        else {
          const plan = planTransition(m.analysis, nxt.analysis, m.durationSec, getCrossfadeSec());
          const beat = planBeatMix(m.analysis, nxt.analysis, m.durationSec, nxt.leadSec ?? 0, plan.overlapSec);
          how.push(beat ? `na beat ${beat.bpm} BPM` : kindLabel(plan.kind));
          if (nxt.tempoPct != null && Math.abs(nxt.tempoPct) >= 0.05) how.push(tempoPctText(nxt.tempoPct));
          if (plan.overlapSec > 2.5 && keyClash(m.analysis?.tempo, nxt.analysis?.tempo))
            how.push("krátký kvůli tónině");
        }
      } else how.push("běžný");
      const dj = this.djClip;
      if (dj?.outroSec && dj.forUuid === nxt.uuid) how.push("hlas přes přechod");
      const l = nextLine({ artist: nxt.meta.artist, title: nxt.meta.title, how: how.join(", "), source: nxt.source });
      radioLog("⏭", l.text, l.detail);
      warmCover(nxt.meta.thumbnail);
    } catch {
      // konzole nesmí zdržet vysílání
    }
  }

  private prepareNext(): Promise<void> {
    if (!this.started || this.next) return Promise.resolve();
    if (this.preparing) return this.preparing;

    // Generace: hlídač může zaseknutou přípravu zahodit; její finally pak nesmí shodit novou.
    const gen = ++this.prepareGen;
    this.preparingStartedAt = Date.now();
    this.preparing = (async () => {
      for (
        let attempt = 0;
        attempt < 6 && this.started && !this.next;
        attempt++
      ) {
        if (!this.queue.length) await this.refillQueue();
        const candidate = this.takeNextCandidate();
        if (!candidate) break;

        this.preparingUuid = candidate.uuid;
        const prepared = await this.prepareTrack(
          candidate.uuid,
          candidate.source,
          0,
        );
        this.preparingUuid = null;
        if (!prepared) {
          // Trvale vadné (chybí soubor, poškozené audio) už označil markBroken(); přechodné selhání
          // (dekodér nenaběhl, sonda nic nevrátila) jen odloží skladbu na RETRY_LATER_MS.
          if (!this.broken.has(candidate.uuid)) this.retryLater.set(candidate.uuid, Date.now() + RETRY_LATER_MS);
          continue;
        }
        if (!this.started || this.next) {
          this.disposePrepared(prepared);
          return;
        }

        this.midsongConfig = getMidsongConfig();
        if (this.midsongConfig.paths.length) {
          this.midsongCountdown -= 1;
          if (this.midsongCountdown <= 0) {
            this.midsongCountdown =
              this.midsongPlan.shift() ??
              randomMidsongInterval(this.midsongConfig);
            if (Math.random() <= this.midsongConfig.chance) {
              // Chyba jinglu nesmí zahodit připravenou skladbu (a nechat viset její dekodér) — hraje se bez něj.
              prepared.stinger = await this.prepareStinger().catch((err: unknown) => {
                console.warn("[radio] Příprava jinglu selhala — skladba půjde bez něj:", err instanceof Error ? err.message : err);
                return null;
              });
            }
          }
        }
        // Během přípravy jinglu mohl další skladbu nastavit někdo jiný (studio „hrát další“,
        // zahozená zaseknutá příprava) — nepřepsat ji (její dekodér by zůstal viset).
        if (!this.started || this.next) {
          this.disposePrepared(prepared);
          return;
        }

        this.next = prepared;
        this.logNext(prepared);
        break;
      }
      await this.refillQueue();
      void this.persistRotation();
      this.emitStatus(true);
    })()
      .catch((err: unknown) => {
        console.warn("[radio] Příprava další skladby selhala:", err instanceof Error ? err.message : err);
      })
      .finally(() => {
        if (gen !== this.prepareGen) return;
        this.preparing = null;
        this.preparingUuid = null;
        if (this.started && !this.next) {
          setTimeout(() => void this.prepareNext(), 3_000);
        }
      });
    return this.preparing;
  }

  /**
   * Vynuluje statistiky přehrání (počty a přeskočení, přání zůstávají) a zapomene
   * historii kromě posledních písniček — rotace pak míchá celou knihovnu rovnoměrně.
   */
  async resetPlayStats(): Promise<{ ok: true; tracks: number }> {
    let n = 0;
    for (const [id, s] of Object.entries(this.playStats)) {
      if (s.requests) this.playStats[id] = { plays: 0, lastPlayedAt: "", requests: s.requests } as TrackPlayStats;
      else delete this.playStats[id];
      n++;
    }
    // Posledních 40 si nechá, ať se hned neopakuje, co právě hrálo.
    this.history = this.history.slice(0, 40);
    // Připravené pořadí rotace zahodit a namíchat znovu (přání a „zařazené“ zůstávají).
    this.queue = [];
    await this.refillQueue();
    void this.persistRotation();
    this.emitStatus(true);
    radioLog("↺", c.cyan(`Statistiky přehrání vynulovány (${n} skladeb) — rotace míchá znovu`));
    return { ok: true, tracks: n };
  }

  private async refillQueue(): Promise<void> {
    let catalog: Map<string, CatalogEntry>;
    try {
      catalog = await getCatalog();
    } catch (err) {
      // Knihovna ani snapshot nejdou načíst — frontu nechat, jak je (hraje, co v ní zbylo).
      console.warn("[radio] Doplnění fronty selhalo:", err instanceof Error ? err.message : err);
      return;
    }
    const current =
      this.main?.kind === "track" ? this.main.uuid : this.nowPlaying?.uuid;
    const nextId = this.next?.uuid ?? this.preparingUuid;
    const context = [
      ...[...this.requests].reverse(),
      nextId,
      current,
      ...this.history,
    ].filter((id): id is string => Boolean(id));
    const nowMs = Date.now();
    for (const [id, until] of this.retryLater) if (until <= nowMs) this.retryLater.delete(id);
    const exclude = new Set(
      [nextId, current, ...this.requests, ...this.broken, ...this.retryLater.keys()].filter(
        (id): id is string => Boolean(id),
      ),
    );
    // Víc stanic nad sdílenou knihovnou: co hraje / chystá jiná stanice, rotace teď nezařadí
    // (station-airplay.ts). Jednou stanicí se nic nemění.
    if (isAirplayGuardEnabled()) {
      try {
        const now = Date.now();
        const started = this.trackStartedAt ? Date.parse(this.trackStartedAt) : null;
        const mine: AirplayEntry[] = [];
        if (current) mine.push({ uuid: current, until: airplayUntil(started, this.nowPlaying?.durationSec, now) });
        if (nextId) {
          const curLeft = started != null && this.nowPlaying?.durationSec ? Math.max(0, started + this.nowPlaying.durationSec * 1000 - now) : 0;
          mine.push({ uuid: nextId, until: airplayUntil(now + curLeft, this.next?.durationSec, now + curLeft) });
        }
        await publishAirplay(mine);
        const blocked = blockedByOtherStations(await readOtherAirplay(), currentStationId(), now);
        for (const id of airplayExclusions(blocked, catalog.keys(), exclude)) exclude.add(id);
      } catch {
        // pojistka nesmí zdržet vysílání
      }
    }
    this.queue = fillRotationQueue(
      this.queue,
      catalog,
      context,
      QUEUE_TARGET_SIZE,
      exclude,
      this.playStats,
    );
  }

  private async persistRotation(): Promise<void> {
    await writeRotationState({
      playlistBag: this.queue,
      listenerRequests: this.requests,
      rotationHistory: this.history,
      lastPlayedUuid: this.lastPlayedUuid,
      playStats: this.playStats,
      brokenTracks: this.brokenInfo,
      requestLog: this.requestLog,
      moderator: this.moderator,
      tickerMessages: this.tickerMessages,
    }).catch((err: unknown) =>
      console.warn("[radio] Uložení stavu selhalo:", err),
    );
    // Záchranná fronta (katalog + pořadí) — nejvýš jednou za 30 s.
    this.snapshotWriter.request();
  }

  /** Obsah záchranné fronty: poslední známý katalog + pořadí (null = není co uložit). */
  private async buildSnapshot() {
    if (!this.started) return null;
    const catalog = await getCatalog().catch(() => null);
    if (!catalog?.size) return null;
    const nextId = this.next?.source === "rotation" ? this.next.uuid : null;
    const nextReq = this.next?.source === "request" ? this.next.uuid : null;
    return buildQueueSnapshot({
      nowPlayingUuid: this.main?.kind === "track" ? this.main.uuid : (this.nowPlaying?.uuid ?? null),
      lastPlayedUuid: this.lastPlayedUuid,
      queue: [...(nextId ? [nextId] : []), ...this.queue],
      requests: [...(nextReq ? [nextReq] : []), ...this.requests],
      history: this.history,
      catalog: catalog.values(),
    });
  }

  // ───────────────────────── hlídač vysílání (watchdog.ts) ─────────────────────────

  watchdogProbe(now: number): WatchdogProbe {
    const m = this.main;
    // Tichá pasáž je v pořádku, když hraje skladba / podkres a dekodér dodává data (nepodtéká).
    let legitQuiet = Boolean(this.mic?.active);
    this.wdMainStalled = false;
    if (m && (m.kind === "track" || m.kind === "bed" || m.kind === "talk") && !m.deck.ended) {
      const sameDeck = this.wdDeck === m.deck;
      const underruns = m.deck.underruns;
      if (!sameDeck || underruns === this.wdUnderruns) legitQuiet = true;
      else this.wdMainStalled = true;
      this.wdDeck = m.deck;
      this.wdUnderruns = underruns;
    } else {
      this.wdDeck = null;
    }
    return {
      now,
      active: this.started,
      startedAt: this.broadcastStartedAt,
      mixerFrame: this.frame,
      // Uspaný líný enkodér nevysílá schválně — hlídač ho nesmí brát jako výpadek.
      outputs: [...this.outputs]
        .filter(([, o]) => o.running)
        .map(([format, o]) => ({ format, lastBytesAt: o.lastBytesAt })),
      lastAudibleAt: this.lastAudibleAt,
      legitQuiet,
      // Pauza nebo prázdná knihovna (čeká se na první skladby) = žádný výpadek programu.
      lastProgramAt: this.breakState === "on" || this.libraryEmpty ? now : this.lastProgramAt,
    };
  }

  watchdogRecover(kind: WatchdogIssueKind, staleMs: number): string {
    const done: string[] = [];
    const now = Date.now();
    if (kind === "mixer") {
      // Hodiny navázat na aktuální snímek (nedohánět) a nahodit časovač znovu.
      this.clockStart = performance.now() - ((this.frame - secToFrames(LEAD_SEC)) / SAMPLE_RATE) * 1000;
      this.armPump();
      done.push("časovač mixeru znovu");
    }
    if (kind === "encoder" || kind === "mixer") {
      for (const [format, o] of this.outputs) {
        if (o.running && now - o.lastBytesAt > staleMs) {
          this.restartOutput(format);
          done.push(`enkodér ${format.toUpperCase()} znovu`);
        }
      }
    }
    if (kind === "silence" || kind === "no-program") {
      invalidateTrackCache();
      done.push("nové načtení katalogu");
      const m = this.main;
      // Dekodér hrající skladby podtéká (nedodává data) → přeskočit na další.
      if (m && m.kind === "track" && this.wdMainStalled) {
        this.skip(false);
        done.push("přeskočení zaseknuté skladby");
      }
      if (this.preparing && now - this.preparingStartedAt > PREPARE_STUCK_MS) {
        this.prepareGen++;
        this.preparing = null;
        this.preparingUuid = null;
        done.push(`zahozena zaseknutá příprava (${Math.round((now - this.preparingStartedAt) / 1000)} s)`);
      }
      if (!this.next) {
        void this.prepareNext();
        done.push("příprava další skladby");
      }
    }
    return done.join(", ");
  }

  async watchdogSaveState(): Promise<void> {
    // Nenastartovaný engine nemá platný stav — nepřepisovat radio-state.json prázdnými hodnotami.
    if (!this.started) return;
    await this.persistRotation();
    await this.snapshotWriter.flush();
    await this.listenerStats.save().catch(() => {});
  }

  /** Vrátí nepoužitou připravenou skladbu zpět, odkud přišla. */
  private requeue(item: PreparedTrack): void {
    if (item.offsetSec > 0) return;
    if (item.source === "rotation") this.queue.unshift(item.uuid);
    else if (item.source === "request") this.requests.unshift(item.uuid);
  }

  // ───────────────────────── ovládání ze studia ─────────────────────────

  /** Další skladba — rychlý fade, žádné ticho a žádný reconnect posluchačů. */
  /** `dislike` = moderátor ji přeskočil, protože se nehodí (ne „pustit jinou hned“). */
  skip(dislike = true): void {
    if (this.main?.kind === "bed") {
      void this.controlBreak("resume");
      return;
    }
    if (!this.main) return;
    if (this.main.kind === "talk") {
      // Přeskočení během vstupu na podkresu: bez jinglu rovnou hudba (hlas doběhne přes ni jako dřív).
      this.talk?.jingle.deck.dispose();
      this.talk = null;
    }
    const main = this.main;
    const playedSec = (this.frame - main.startFrame) / SAMPLE_RATE;
    // Přeskočení v první polovině = signál pro AutoDJ, ať ji dává méně.
    if (
      dislike &&
      main.kind === "track" &&
      main.uuid &&
      playedSec < main.durationSec * 0.5
    ) {
      const s = this.playStats[main.uuid];
      if (s) {
        s.skips = (s.skips ?? 0) + 1;
        radioLog(
          "⏭",
          c.dim(`Přeskočeno — AutoDJ ji bude dávat méně (${s.skips}×)`),
          main.meta?.title,
        );
      }
    }
    this.retireMain(this.frame, SKIP_FADE_SEC);
    this.nextFadeInSec = 0.3;
    if (this.next?.stinger) {
      this.next.stinger.deck.dispose();
      this.next.stinger = null;
    }
    if (!this.next) void this.prepareNext();
  }

  /** Připraví skladbu jako další (nahradí aktuálně připravenou). */
  private async replaceNext(uuid: string): Promise<boolean> {
    if (this.preparing) await this.preparing;
    const prepared = await this.prepareTrack(uuid, "studio", 0);
    if (!prepared) {
      radioLog.warn(`Skladbu nelze připravit (${uuid.slice(0, 8)})`, "přeskočena");
      return false;
    }
    if (this.next) {
      this.requeue(this.next);
      this.disposePrepared(this.next);
    }
    this.queue = this.queue.filter((id) => id !== uuid);
    this.requests = this.requests.filter((id) => id !== uuid);
    this.next = prepared;
    await this.refillQueue();
    void this.persistRotation();
    this.emitStatus(true);
    return true;
  }

  playNow(uuid: string): void {
    void this.replaceNext(uuid)
      .then((ok) => {
        if (ok) this.skip(false);
      })
      .catch((err: unknown) =>
        console.warn("[radio] Pustit hned selhalo:", err instanceof Error ? err.message : err),
      );
  }

  async playNext(uuid: string): Promise<boolean> {
    return this.replaceNext(uuid);
  }

  /** Přesune skladbu v rotační frontě (requesty a připravená skladba zůstávají před ní). */
  async moveInQueue(uuid: string, toIndex: number): Promise<boolean> {
    const from = this.queue.indexOf(uuid);
    if (from < 0) {
      // Skladba ve frontě není → přidat ji (studio „Přidat do fronty“).
      const catalog = await getCatalog();
      const playing =
        this.main?.kind === "track" ? this.main.uuid : this.nowPlaying?.uuid;
      if (
        !catalog.has(uuid) ||
        uuid === playing ||
        uuid === this.next?.uuid ||
        this.requests.includes(uuid)
      )
        return false;
    }
    const next = this.queue.filter((id) => id !== uuid);
    const idx = Math.min(Math.max(0, Math.floor(toIndex)), next.length);
    next.splice(idx, 0, uuid);
    this.queue = next;
    void this.persistRotation();
    this.emitStatus(true);
    return true;
  }

  /** Skočí na konec aktuální skladby — přechod je slyšet za pár sekund. */
  private async seekToOutro(forceStinger: boolean): Promise<void> {
    if (!this.ffmpegPath) return;
    if (!this.next) await this.prepareNext();
    if (forceStinger && this.next && !this.next.stinger) {
      const target = this.next;
      const st = await this.prepareStinger();
      // Mezitím mohla skladba začít (nebo jít pryč) — jingle by pak nikdo neuvolnil.
      if (st && this.next === target && !target.stinger) target.stinger = st;
      else st?.deck.dispose();
    }

    const m = this.main;
    if (!m || m.kind !== "track") return;
    const plan = planTransition(
      m.analysis,
      this.next?.analysis ?? null,
      m.durationSec,
      getCrossfadeSec(),
    );
    const target = Math.max(0, m.durationSec - plan.overlapSec - 10);
    const currentPos = (this.frame - m.startFrame) / SAMPLE_RATE;
    if (target <= currentPos) return;

    const deck = new PcmDeck(this.ffmpegPath, m.path, target).start();
    await deck.waitReady();
    if (this.main !== m) {
      deck.dispose();
      return;
    }

    const f = this.frame;
    this.fadeOut(m, f, secToFrames(0.3));
    this.tails.push(m);
    const startFrame = f - secToFrames(target);
    this.main = {
      ...m,
      deck,
      startFrame,
      endFrame: startFrame + secToFrames(m.durationSec),
      fadeInStart: f,
      fadeInFrames: secToFrames(0.3),
      fadeOutStart: null,
      fadeOutFrames: 1,
    };
    this.announce(() => {
      this.trackStartedAt = new Date(Date.now() - target * 1000).toISOString();
      this.emitStatus(true);
    });
  }

  testTransition(): void {
    void this.seekToOutro(false).catch((err: unknown) =>
      console.warn("[radio] Test přechodu selhal:", err instanceof Error ? err.message : err),
    );
  }

  testMidsong(): void {
    void this.seekToOutro(true).catch((err: unknown) =>
      console.warn("[radio] Test jinglu selhal:", err instanceof Error ? err.message : err),
    );
  }

  async removeFromQueue(uuid: string): Promise<boolean> {
    let found = false;
    if (this.next?.uuid === uuid) {
      this.disposePrepared(this.next);
      this.next = null;
      found = true;
    }
    if (this.requests.includes(uuid)) {
      this.requests = this.requests.filter((id) => id !== uuid);
      found = true;
    }
    if (this.queue.includes(uuid)) {
      this.queue = this.queue.filter((id) => id !== uuid);
      found = true;
    }
    if (!found) return false;
    await this.refillQueue();
    void this.prepareNext();
    void this.persistRotation();
    this.emitStatus(true);
    return true;
  }

  async getUpcoming(limit = QUEUE_TARGET_SIZE): Promise<RadioNowPlaying[]> {
    await this.refreshProgramCache();
    return this.upcomingCache.slice(0, limit);
  }

  async getQueuePreview(limit = QUEUE_DISPLAY_SIZE) {
    await this.refreshProgramCache();
    const displayLimit = Math.min(Math.max(1, limit), QUEUE_DISPLAY_SIZE);
    return {
      upcoming: this.upcomingCache.slice(0, displayLimit),
      schedule: sliceScheduleForDisplay(this.scheduleCache, displayLimit),
      nextUp: this.scheduleCache[0] ?? null,
      queueRemaining: this.queueRemaining,
      reserved: this.next?.uuid ?? null,
    };
  }

  /** Celá fronta pro studio — připravená skladba, přání, rotace. */
  async getStudioQueue(): Promise<StudioQueueItem[]> {
    const catalog = await getCatalog();
    const items: StudioQueueItem[] = [];
    const add = (
      id: string | null | undefined,
      source: QueueItemSource,
      stinger = false,
    ) => {
      if (!id) return;
      const entry = catalog.get(id);
      if (!entry) {
        // Připravená skladba mimo katalog stanice (studio ji pustilo s potvrzením) — ukázat i tak.
        if (source === "prepared" && this.next?.uuid === id) {
          items.push({ ...this.next.meta, source, ...(stinger ? { stingerBefore: true } : {}) });
        }
        return;
      }
      items.push({
        ...toPublic(entry, source === "request"),
        source,
        ...(stinger ? { stingerBefore: true } : {}),
      });
    };
    add(
      this.next?.uuid ?? this.preparingUuid,
      "prepared",
      Boolean(this.next?.stinger),
    );
    for (const id of this.requests) add(id, "request");
    for (const id of this.queue) add(id, "rotation");
    this.annotateStudioQueue(items);
    this.annotateTempo(items, catalog);
    this.annotatePicks(items, catalog);
    return items;
  }

  /**
   * Přehled ve studiu: proč skladba stojí ve frontě (blok, energie vs. cíl dne, tempo, interpret).
   * Jen čte — nic nelosuje a frontu nemění. Přání posluchačů se nevysvětlují (badge stačí).
   */
  private annotatePicks(items: StudioQueueItem[], catalog: Map<string, CatalogEntry>): void {
    const current = this.main?.kind === "track" ? this.main.uuid : this.nowPlaying?.uuid;
    const before: string[] = [current, ...this.history].filter((id): id is string => Boolean(id));
    items.forEach((it, i) => {
      if (it.source !== "request") {
        const recent = [...items.slice(0, i).map((x) => x.uuid).reverse(), ...before];
        const pick = explainRotationPick(catalog, it.uuid, recent, new Date(it.startsAtMs ?? Date.now()));
        if (pick) it.pick = pick;
      }
    });
  }

  /**
   * Zdraví skladby ze studia: „allow“ = pustit do rotace i přes vážný problém, „block“ = povolení
   * zrušit, „recheck“ = znovu změřit (ffmpeg v podprocesu, vysílání neblokuje; nový verdikt
   * ruční povolení zruší). Vrací nový souhrn.
   */
  async trackHealthAction(
    uuid: string,
    action: "allow" | "block" | "recheck",
  ): Promise<{ ok: boolean; health?: ReturnType<typeof healthSummary>; error?: string }> {
    const info = await readTrackInfo(uuid);
    if (!info) return { ok: false, error: "Skladba nenalezena." };
    if (action === "recheck") {
      const h = await checkTrackHealth(uuid, { force: true, ...(this.ffmpegPath ? { ffmpegPath: this.ffmpegPath } : {}) });
      if (!h) return { ok: false, error: "Kontrola se nepovedla (chybí ffmpeg nebo soubor)." };
    } else {
      await setHealthOverride(uuid, action === "allow");
    }
    invalidateTrackCache();
    const fresh = await readTrackInfo(uuid);
    const summary = healthSummary(fresh?.health, fresh?.healthOverride);
    // Vyřazená skladba nesmí čekat ve frontě; povolená se může vrátit při dalším doplnění.
    if (summary?.blocked && this.queue.includes(uuid)) this.queue = this.queue.filter((id) => id !== uuid);
    await this.refillQueue();
    void this.persistRotation();
    this.emitStatus(true);
    radioLog(
      "🩺",
      c.cyan(`Zdraví skladby: ${info.artist} — ${info.title}`),
      action === "allow" ? "ručně povoleno do rotace" : action === "block" ? "povolení zrušeno" : summary?.blocked ? "znovu zkontrolováno · vyřazeno" : "znovu zkontrolováno · hraje",
    );
    return { ok: true, health: summary };
  }

  /** Tempo a tónina právě hrající skladby (podle skutečně přehrávané, případně upravené verze). */
  getNowTempo(): { bpm: number; sure: boolean; key?: string } | null {
    const t = this.main?.kind === "track" ? this.main.analysis?.tempo : null;
    if (!t) return null;
    return { bpm: t.bpm, sure: t.conf >= 1.5, ...(t.key && t.key.conf >= 0.7 ? { key: keyLabel(t.key) } : {}) };
  }

  /** Do studiové fronty: BPM, tónina a odhad, jak půjde přechod z předchozí skladby. */
  private annotateTempo(items: StudioQueueItem[], catalog: Map<string, CatalogEntry>): void {
    let prev: { bpm: number; conf: number; key: { pc: number; minor: boolean; conf: number } | null } | null = (() => {
      const t = this.main?.kind === "track" ? this.main.analysis?.tempo : null;
      return t ? { bpm: t.bpm, conf: t.conf, key: t.key ?? null } : null;
    })();
    for (const it of items) {
      const e = catalog.get(it.uuid);
      if (!e || e.bpm == null) {
        prev = null;
        continue;
      }
      it.bpm = e.bpm;
      it.tempoSure = e.bpmConf >= 1.5;
      if (e.key && e.key.conf >= 0.7) it.key = keyLabel(e.key);
      if (prev && prev.conf >= 1.3 && e.bpmConf >= 1.3) {
        const d = Math.abs(prev.bpm - e.bpm) / Math.max(prev.bpm, e.bpm);
        const sure = prev.conf >= 1.5 && e.bpmConf >= 1.5;
        it.mixHint = sure && d <= 0.03 ? "beat" : sure && d <= 0.05 ? "tempo" : "none";
        if (
          keyClash(
            { key: prev.key } as Parameters<typeof keyClash>[0],
            { key: e.key } as Parameters<typeof keyClash>[1],
          )
        )
          it.keyClash = true;
      }
      // Skladba bude přehrána ve svém tempu, nebo v tempu předchozí, když se upraví.
      prev = it.mixHint === "tempo" && prev ? { ...prev, key: e.key } : { bpm: e.bpm, conf: e.bpmConf, key: e.key };
    }
  }

  /**
   * Odhad do studiové fronty: kdy skladba začne, kde padne jingle a kde promluví
   * AI moderátor (a kdo, podle směn). Stejná pravidla jako engine, jen dopředu.
   */
  /** Upoutávky: přání čekající ve frontě (za další skladbou) a nejbližší změna směny do hodiny. */
  private djUpcoming(nextUuid: string | null): string[] {
    const out: string[] = [];
    const wished = this.requests
      .filter((u) => u !== nextUuid)
      .map((u) =>
        [...this.requestLog]
          .reverse()
          .find((r) => r.uuid === u && r.status === "approved"),
      )
      .filter((r): r is NonNullable<typeof r> => !!r)
      .slice(0, 2);
    for (const r of wished)
      out.push(
        `za chvíli přání${r.from ? ` od ${r.from}` : ""}: ${r.artist} — ${r.title}`,
      );
    const fallback = this.djFallbackName();
    const nowNames = this.aiDj
      .hostsAt(new Date(), fallback)
      .map((h) => h.name)
      .sort()
      .join("|");
    for (let min = 10; min <= 60; min += 5) {
      const at = new Date(Date.now() + min * 60_000);
      const names = this.aiDj.hostsAt(at, fallback).map((h) => h.name);
      if (names.slice().sort().join("|") !== nowNames) {
        const c = stationClock(at);
        const when = czechTime(c.hour, c.minute).replace(/^(Je|Jsou) /, "");
        // Konec bez nástupce se neohlašuje (moderátor se rozloučí až při předávce).
        if (names.length) out.push(`${when} přebírá ${names.join(" a ")}`);
        break;
      }
    }
    return out;
  }

  /** Statistiky dneška pro denní shrnutí. */
  private dailySummary(): NonNullable<DjContext["summary"]> {
    const today = stationClock().date;
    const plays = this.aiDj.plays.filter(
      (p) => stationClock(new Date(p.at)).date === today,
    );
    const byArtist = new Map<string, number>();
    for (const p of plays) {
      const a = p.artist.split(/,|&| feat\.?| ft\.?/i)[0]!.trim();
      byArtist.set(a, (byArtist.get(a) ?? 0) + 1);
    }
    const topArtists = [...byArtist]
      .sort((x, y) => y[1] - x[1])
      .slice(0, 3)
      .filter(([, n]) => n >= 2)
      .map(([artist, count]) => ({ artist, count }));
    const reqs = this.requestLog.filter(
      (r) =>
        (r.status === "played" || r.status === "approved") &&
        stationClock(new Date(r.createdAt)).date === today,
    );
    const byName = new Map<string, number>();
    for (const r of reqs)
      if (r.from) byName.set(r.from, (byName.get(r.from) ?? 0) + 1);
    const top = [...byName].sort((x, y) => y[1] - x[1])[0];
    return {
      tracks: plays.length,
      topArtists,
      requests: reqs.length,
      topRequester: top && top[1] >= 2 ? { name: top[0], count: top[1] } : null,
    };
  }

  /** Žánry do knihovny: po dávkách 40 skladeb, které ještě žánr nemají (AI podle interpreta a názvu). */
  private async classifyGenresTick(): Promise<void> {
    if (this.genreBusy || !this.aiDj.isConfigured()) return;
    this.genreBusy = true;
    try {
      // genres.json je společný pro sdílenou knihovnu — AI dotazy dělá jen jedna stanice.
      if (!(await tryLease(libraryLeasePath("genres"), 25 * 60_000, currentStationId()).catch(() => false))) return;
      await loadGenres();
      const missing = (await listTracks({ readyOnly: true }))
        .filter((t) => !genreOf(t.uuid))
        .slice(0, 40);
      if (!missing.length) return;
      const reply = await this.aiDj.classifyGenres(genrePrompt(missing));
      const parsed = parseGenreReply(
        reply.replace(/<think>[\s\S]*?<\/think>/g, ""),
        missing.length,
      );
      const add: Record<string, GenreInfo> = {};
      parsed.forEach((g, i) => {
        if (g) add[missing[i]!.uuid] = g;
      });
      if (Object.keys(add).length) {
        await saveGenres(add);
        // Nový žánr může skladbu přesunout na jinou stanici (sdílená knihovna).
        invalidateTrackCache();
        radioLog(
          "🎼",
          c.dim(`žánry doplněny: ${Object.keys(add).length} skladeb`),
        );
      }
    } catch (err) {
      console.warn("[genres]", err instanceof Error ? err.message : err);
    } finally {
      this.genreBusy = false;
    }
  }

  /** Kolikrát dnes (pražský den) hrál interpret — porovnává hlavního interpreta (před „,“ / „feat“). */
  private artistPlaysToday(artist: string): number {
    const main = (a: string) =>
      a
        .toLowerCase()
        .split(/,|&| feat\.?| ft\.?| x /)[0]!
        .trim();
    const key = main(artist);
    const today = stationClock().date;
    return this.aiDj.plays.filter(
      (p) =>
        main(p.artist) === key && stationClock(new Date(p.at)).date === today,
    ).length;
  }

  /** Odhad, kdy začne další skladba (konec té současné minus přechod). */
  private nextTrackStartsAt(): Date {
    const now = Date.now();
    const elapsed = this.trackStartedAt
      ? (now - Date.parse(this.trackStartedAt)) / 1000
      : 0;
    const left = Math.max(
      0,
      (this.nowPlaying?.durationSec ?? 0) - elapsed - getCrossfadeSec(),
    );
    // + zpoždění streamu u posluchačů + vstup začíná ~1,5 s po startu skladby.
    return new Date(now + (left + this.getListenerDelaySec() + 1.5) * 1000);
  }

  private annotateStudioQueue(items: StudioQueueItem[]): void {
    const now = Date.now();
    const fade = getCrossfadeSec();
    const elapsed = this.trackStartedAt
      ? (now - Date.parse(this.trackStartedAt)) / 1000
      : 0;
    const left = Math.max(0, (this.nowPlaying?.durationSec ?? 0) - elapsed);
    let cursor = now + Math.max(0, left - fade) * 1000;

    // Jingle: songsUntilMidsong = 1 → před další skladbou; další rozestupy z předem vylosovaného plánu.
    const showStingers = this.midsongConfig.paths.length > 0;
    let stingerCounter = this.songsUntilMidsong;
    let stingerPlanAt = 0;
    const nextStingerGap = () => {
      while (this.midsongPlan.length <= stingerPlanAt)
        this.midsongPlan.push(randomMidsongInterval(this.midsongConfig));
      return this.midsongPlan[stingerPlanAt++]!;
    };

    // AI: vstup se chystá při startu skladby č. (gap − djTracks) a hraje přes tu následující.
    const s = this.aiDj.config;
    const aiOn = s.enabled && this.aiDj.isConfigured();
    this.djGap ??= this.aiDj.nextGap();
    let djPlanAt = 0;
    const nextDjGap = () => {
      while (this.djPlan.length <= djPlanAt)
        this.djPlan.push(this.aiDj.nextGap());
      return this.djPlan[djPlanAt++]!;
    };
    let aiIndex = -1;
    if (aiOn) {
      if (this.djClip && this.djClip.forUuid === items[0]?.uuid) aiIndex = 0;
      else if (this.aiDj.isBusy) aiIndex = 0;
      else aiIndex = Math.max(1, this.djGap - this.djTracks);
    }

    // Předávky směn: stejně jako handleShiftChange — směna platí na začátku skladby,
    // předávka se posune na dřívější hranici, když je změně blíž (nejvýš 15 min předem).
    const fallback = this.djFallbackName();
    let shiftNow = (this.aiDj.shiftNames() ?? this.aiDj.hostsAt(new Date(), fallback).map((h) => h.name))
      .slice()
      .sort()
      .join("|");

    items.forEach((item, i) => {
      // Stejně jako buildProgramSchedule; u připravené skladby (i = 0) platí skutečný stav.
      if (showStingers && stingerCounter === 1) {
        if (i > 0) item.stingerBefore = true;
        // +1: hned níž se odečte za tuhle skladbu (engine odečítá až u další).
        stingerCounter = nextStingerGap() + 1;
      }
      stingerCounter -= 1;
      if (item.stingerBefore) cursor += this.midsongDurationSec * 1000;
      item.startsAtMs = Math.round(cursor);
      const durMs =
        (item.durationSec && item.durationSec > 0 ? item.durationSec : 210) * 1000;
      let handover = false;
      if (aiOn) {
        let at = new Date(cursor);
        const change = this.aiDj.shiftChangeBetween(at, new Date(cursor + durMs));
        if (change) {
          const before = change.getTime() - cursor;
          if (before <= HANDOVER_QUIET_MIN * 60_000 && before < cursor + durMs - change.getTime())
            at = new Date(change.getTime() + 60_000);
        }
        const names = this.aiDj.hostsAt(at, fallback).map((h) => h.name);
        const key = names.slice().sort().join("|");
        if (key !== shiftNow) {
          const prev = shiftNow ? shiftNow.split("|") : [];
          const left = prev.filter((n) => !names.includes(n));
          const came = names.filter((n) => !prev.includes(n));
          item.handoverBefore = !came.length
            ? `${left.join(" & ")} končí`
            : !left.length
              ? `+ ${came.join(" & ")}`
              : `${left.join(" & ")} → ${came.join(" & ")}`;
          shiftNow = key;
          handover = true;
          // Předávka počítadlo vynuluje — další běžný vstup až po celé mezeře.
          aiIndex = i + nextDjGap();
        }
      }
      // 15 min před změnou směny běžný vstup nezazní (počká se na předávku).
      if (aiOn && !handover && i === aiIndex && this.aiDj.shiftChangeWithin(new Date(cursor), HANDOVER_QUIET_MIN))
        aiIndex += 1;
      if (aiOn && !handover && i === aiIndex) {
        const hosts = this.aiDj.hostsAt(
          new Date(cursor),
          this.djFallbackName(),
        );
        if (hosts.length) {
          item.aiBefore = hosts.map((h) => h.name).join(" & ");
          aiIndex += nextDjGap();
        } else {
          // Mimo směnu se nemluví — zkusí se u další skladby.
          aiIndex += 1;
        }
      }
      const dur =
        item.durationSec && item.durationSec > 0 ? item.durationSec : 210;
      cursor += Math.max(30, dur - fade) * 1000;
    });
  }

  async getLibraryStats(): Promise<LibraryStats> {
    const all = await listTracks();
    // Sdílená knihovna: počty, hodiny a duplicity jen ze skladeb této stanice; řádky (přehrání,
    // tempo, zdraví) pro celou knihovnu s příznakem onStation — studio ukazuje celou knihovnu.
    const membership = await stationMembership(all).catch(() => null);
    const station = currentStationId();
    const onStation = (t: (typeof all)[number]) => (membership ? membership.allows(t, station) : true);
    const tracks = all.filter(onStation);
    const rows: LibraryStatsRow[] = all.map((t) => {
      const s = this.playStats[t.uuid];
      const failed = t.status === "failed";
      return {
        onStation: onStation(t),
        uuid: t.uuid,
        title: t.title,
        artist: t.artist,
        thumbnail: t.thumbnail,
        plays: s?.plays ?? 0,
        lastPlayedAt: s?.lastPlayedAt || null,
        lufs: t.mixAnalysis?.lufs ?? null,
        bpm: t.mixAnalysis?.tempo?.bpm ?? null,
        tempoSure: (t.mixAnalysis?.tempo?.conf ?? 0) >= 1.5,
        key:
          t.mixAnalysis?.tempo?.key && t.mixAnalysis.tempo.key.conf >= 0.7
            ? keyLabel(t.mixAnalysis.tempo.key)
            : null,
        broken:
          this.brokenInfo[t.uuid] ??
          (failed
            ? { reason: t.error ?? "Stažení selhalo", at: t.updatedAt }
            : null),
        health: healthSummary(t.health, t.healthOverride),
      };
    });
    // Po resetu statistik zůstávají záznamy jen s `requests` (bez plays) → bez ?? 0 vyšlo NaN („null“).
    const totalPlays = Object.values(this.playStats).reduce(
      (a, s) => a + (s.plays ?? 0),
      0,
    );
    // Starší skladby nemusí mít v info.json délku — počítají se jako běžných 210 s (stejně jako plánovač).
    const libraryHours =
      tracks
        .filter((t) => t.status === "ready")
        .reduce((a, t) => a + (t.playDuration || t.duration || 210), 0) / 3600;
    const groups = new Map<string, DuplicateTrack[]>();
    for (const t of tracks) {
      if (t.status !== "ready") continue;
      const key = trackMatchKey(t.title, t.artist);
      const list = groups.get(key) ?? [];
      list.push({
        uuid: t.uuid,
        title: t.title,
        artist: t.artist,
        album: t.album,
        thumbnail: t.thumbnail,
        createdAt: t.createdAt,
        plays: this.playStats[t.uuid]?.plays ?? 0,
      });
      groups.set(key, list);
    }
    const duplicates = [...groups.values()]
      .filter((g) => g.length > 1)
      .map((g) => g.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    return {
      rows,
      totalPlays,
      libraryHours,
      duplicates,
      stationTracks: tracks.filter((t) => t.status === "ready").length,
      sharedTracks: all.filter((t) => t.status === "ready").length,
    };
  }

  // ───────────────────────── requesty ─────────────────────────

  private blockedForRequest(exceptRequestId?: string): string[] {
    return [
      this.nowPlaying?.uuid,
      this.main?.uuid,
      this.next?.uuid,
      this.preparingUuid,
      ...this.requests,
      ...this.pendingRequests
        .filter((r) => r.id !== exceptRequestId)
        .map((r) => r.uuid),
      ...this.history.slice(0, REQUEST_COOLDOWN),
      ...this.broken,
    ].filter((id): id is string => Boolean(id));
  }

  /**
   * Celá knihovna pro stránku posluchačů. Rok právě hrající / další skladby (a skladby v kvízu)
   * se neposílá — kvíz „rok skladby“ nesmí jít vyčíst z knihovny; u nich ani blokace přání
   * (jinak by knihovna prozradila, co jde na řadu).
   */
  async getLibrary() {
    const live = [this.nowPlaying?.uuid, this.next?.uuid, this.preparingUuid].filter(
      (u): u is string => typeof u === "string" && !!u,
    );
    const year = this.hiddenYearUuid();
    const artist = this.hiddenArtistUuid();
    return getLibraryList(this.blockedForRequest(), {
      hideYear: year ? [...live, year] : live,
      hideArtist: artist ? [artist] : [],
      hiddenLabel: QUIZ_HIDDEN,
      alwaysRequestable: live,
    });
  }

  async getRequestableTracks(search?: string, limit = 40) {
    return getRequestableTracks({
      search,
      limit,
      excludeUuids: this.blockedForRequest(),
    });
  }

  /**
   * Moderátor nerozhodl včas → TEXTOVÉ přání se schválí samo (RADIO_REQUEST_AUTO_APPROVE_MIN).
   * Přání s hlasovkou / označené (flagged) čeká jen na člověka.
   * Když schválit nejde (skladba hrála, plná fronta), po 30 min propadne.
   */
  private expireRequests(): void {
    const autoMs = getAutoApproveMs();
    if (autoMs) {
      const autoCutoff = Date.now() - autoMs;
      for (const r of this.requestLog) {
        if (
          r.status === "pending" &&
          // Hlasovku ani přání se sprostým slovem nikdy neschvalovat samo — jen člověk ve studiu.
          !r.hasVoice &&
          !r.flagged &&
          !this.autoApproving.has(r.id) &&
          Date.parse(r.createdAt) < autoCutoff
        ) {
          this.autoApproving.add(r.id);
          void this.decideRequest(r.id, true, true)
            .then((res) => {
              if (res.ok)
                radioLog(
                  "✔",
                  c.cyan(
                    `Přání schváleno automaticky: ${r.artist} — ${r.title}`,
                  ),
                );
            })
            .catch((err: unknown) =>
              console.warn("[radio] Automatické schválení přání selhalo:", err instanceof Error ? err.message : err),
            )
            .finally(() => this.autoApproving.delete(r.id));
        }
      }
    }
    const cutoff = Date.now() - PENDING_REQUEST_TTL_MS;
    let changed = false;
    for (const r of this.requestLog) {
      if (
        r.status === "pending" &&
        !this.autoApproving.has(r.id) &&
        Date.parse(r.createdAt) < cutoff
      ) {
        r.status = "expired";
        r.decidedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) void this.persistRotation();
  }

  private autoApproving = new Set<string>();
  /** Přání, jejichž hlasovka se právě ukládá (id → uuid skladby) — drží místo v limitu. */
  private reservedRequests = new Map<string, string>();

  private get pendingRequests(): ListenerRequest[] {
    return this.requestLog.filter((r) => r.status === "pending");
  }

  async submitListenerRequest(input: {
    uuid: string;
    from?: unknown;
    message?: unknown;
    /** Hlasovka jako base64 (webm/ogg/mp4 z prohlížeče). */
    voice?: unknown;
  }): Promise<{
    ok: boolean;
    error?: string;
    /** HTTP stav pro chybu hlasovky (429 = fronta zpracování plná, 503 = složka plná). */
    code?: number;
    /** Hlasovka došla ke zpracování — neúspěch se i tak počítá do limitu IP. */
    voiceTried?: boolean;
    id?: string;
    status?: RequestStatus;
    position?: number;
  }> {
    if (!areSongRequestsEnabled()) {
      return { ok: false, error: "Přání jsou teď vypnutá." };
    }
    this.expireRequests();
    const uuid = input.uuid.trim();
    const catalog = await getCatalog();
    const entry = catalog.get(uuid);
    if (!entry) {
      return { ok: false, error: "Tuhle skladbu v knihovně nemáme." };
    }
    // Kontroly + rezervace místa synchronně (bez await mezi nimi) — souběžné požadavky
    // nesmí obejít strop ani duplicitu, zatímco se ukládá hlasovka.
    if (
      this.pendingRequests.some((r) => r.uuid === uuid) ||
      this.requests.includes(uuid) ||
      [...this.reservedRequests.values()].includes(uuid)
    ) {
      return {
        ok: false,
        error: "Tuhle si už někdo přeje — počkej, až zazní.",
      };
    }
    if (this.blockedForRequest().includes(uuid)) {
      return {
        ok: false,
        error: "Tahle hrála nedávno nebo jde na řadu. Zkus jinou.",
      };
    }
    if (
      this.pendingRequests.length + this.reservedRequests.size >=
      MAX_PENDING_REQUESTS
    ) {
      return {
        ok: false,
        error: "Moderátor má teď hodně přání ke schválení, zkus to za chvíli.",
      };
    }

    const fromRaw = cleanInput(input.from, 40);
    const messageRaw = cleanInput(input.message, 200);
    if (containsLink(fromRaw) || containsLink(messageRaw)) {
      return { ok: false, error: "Odkazy do vzkazu dávat nejdou." };
    }
    const from = censor(fromRaw);
    const message = censor(messageRaw);

    const request: ListenerRequest = {
      id: randomUUID(),
      uuid,
      title: entry.title,
      artist: entry.artist,
      thumbnail: entry.thumbnail,
      from: from.text || null,
      message: message.text || null,
      flagged: from.flagged || message.flagged,
      status: "pending",
      createdAt: new Date().toISOString(),
    };

    // Hlasovku nejde cenzurovat — o tom, jestli zazní, rozhoduje vždy člověk ve studiu.
    if (input.voice) {
      if (!this.ffmpegPath)
        return { ok: false, error: "Hlasovky teď nejdou zpracovat.", code: 503 };
      // Rezervace hned (synchronně před prvním await) — drží místo v limitu i proti duplicitě.
      this.reservedRequests.set(request.id, uuid);
      try {
        const saved = await saveVoiceNote(
          request.id,
          input.voice,
          this.ffmpegPath,
          { listener: true },
        );
        request.hasVoice = true;
        request.voiceSec = Math.round(saved.durationSec);
      } catch (err) {
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : "Hlasovku se nepodařilo uložit.",
          code: err instanceof VoiceNoteError ? err.status : 400,
          voiceTried: true,
        };
      } finally {
        this.reservedRequests.delete(request.id);
      }
      // Během ukládání mohl strop / duplicitu zaplnit někdo jiný bez hlasovky — zkontrolovat znovu.
      if (
        this.pendingRequests.some((r) => r.uuid === uuid) ||
        this.requests.includes(uuid) ||
        this.pendingRequests.length >= MAX_PENDING_REQUESTS
      ) {
        void removeVoiceNote(request.id);
        return {
          ok: false,
          error: "Tuhle si už někdo přeje — počkej, až zazní.",
          voiceTried: true,
        };
      }
    }

    this.requestLog.unshift(request);
    if (this.requestLog.length > REQUEST_LOG_LIMIT) {
      this.requestLog.length = REQUEST_LOG_LIMIT;
    }
    radioLog(
      "✉",
      c.cyan(`Nové přání: ${entry.artist} — ${entry.title}`),
      [
        request.from ? `od ${request.from}` : null,
        request.hasVoice ? "s hlasovkou" : null,
        request.message ? "se vzkazem" : null,
      ]
        .filter(Boolean)
        .join(" · "),
    );

    // Bez moderace / AI moderátor má kredity a směnu → TEXTOVÉ přání se schválí hned samo.
    // Hlasovka i sprosté jméno / vzkaz čeká vždy na člověka (bez přepisu — STT až po schválení).
    const canAuto = !request.flagged && !request.hasVoice;
    const moderationOff = !isRequestModerationEnabled();
    if (canAuto && (moderationOff || this.aiCanTakeRequests())) {
      const decided = await this.decideRequest(request.id, true, true);
      if (!decided.ok) {
        if (moderationOff) {
          // Bez moderace to dřív hned vrátilo chybu — přání ze seznamu zase pryč.
          const i = this.requestLog.indexOf(request);
          if (i >= 0 && request.status === "pending") this.requestLog.splice(i, 1);
          return decided;
        }
        // Automaticky to nešlo (plná fronta…) → necháme na moderátorovi.
        void this.persistRotation();
        this.emitStatus(true);
      } else {
        radioLog(
          "✔",
          c.cyan(
            `Přání schváleno automaticky${moderationOff ? "" : " (AI)"}: ${entry.artist} — ${entry.title}`,
          ),
        );
      }
    } else {
      void this.persistRotation();
      this.emitStatus(true);
    }
    const view = this.requestView(request);
    return {
      ok: true,
      id: request.id,
      status: view.status,
      position: view.position ?? undefined,
    };
  }

  /** AI moderátor teď může přání přijmout sám (zapnutý, má směnu a kredity na dnešek). */
  private aiCanTakeRequests(): boolean {
    const s = this.aiDj.config;
    return (
      s.enabled &&
      this.aiDj.isConfigured() &&
      this.aiDj.budget().canSpeak &&
      this.aiDj.hostsAt(new Date(), this.djFallbackName()).length > 0
    );
  }

  /** Moderátor schválí / zamítne přání. */
  async decideRequest(
    id: string,
    approve: boolean,
    auto = false,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!auto) this.expireRequests();
    const request = this.requestLog.find((r) => r.id === id);
    if (!request) return { ok: false, error: "Přání nenalezeno." };
    if (request.status !== "pending") {
      return { ok: false, error: "O tomhle přání už je rozhodnuto." };
    }
    // Automaticky jen čisté textové přání — stejná kontrola finálního textu jako jinde (censor + odkaz).
    if (approve && auto) {
      const texts = [request.from ?? "", request.message ?? ""];
      if (
        request.hasVoice ||
        request.flagged ||
        texts.some((t) => containsLink(t) || censor(t).flagged)
      ) {
        return { ok: false, error: "Tohle přání musí schválit moderátor." };
      }
    }

    if (approve) {
      const blocked = this.blockedForRequest(request.id);
      if (blocked.includes(request.uuid)) {
        return {
          ok: false,
          error: "Skladba mezitím hrála nebo už je ve frontě.",
        };
      }
      if (this.requests.length >= getMaxRequestQueue()) {
        return { ok: false, error: "Fronta přání je plná." };
      }
      this.requests.push(request.uuid);
      this.queue = this.queue.filter((q) => q !== request.uuid);
      // Oblíbenost — AutoDJ ji pak v běžné rotaci dává častěji.
      const stats = this.playStats[request.uuid];
      this.playStats[request.uuid] = {
        ...stats,
        plays: stats?.plays ?? 0,
        lastPlayedAt: stats?.lastPlayedAt ?? "",
        requests: (stats?.requests ?? 0) + 1,
      };
      await this.refillQueue();
    }
    request.status = approve ? "approved" : "rejected";
    request.decidedAt = new Date().toISOString();
    if (auto) request.autoApproved = true;
    // Schválil moderátor přání s hlasovkou → odpověď AI se připraví hned (hlasovka → odpověď → písnička).
    else if (approve && request.hasVoice) this.prepareVoiceReply(request, null);
    void this.persistRotation();
    this.emitStatus(true);
    return { ok: true };
  }

  private requestView(r: ListenerRequest): RequestStatusView {
    let position: number | null = null;
    if (r.status === "approved") {
      if (this.next?.uuid === r.uuid) position = 1;
      else {
        const idx = this.requests.indexOf(r.uuid);
        if (idx >= 0) position = idx + 1 + (this.next ? 1 : 0);
      }
    }
    return {
      id: r.id,
      status: r.status,
      title: r.title,
      artist: r.artist,
      position,
    };
  }

  /** Stav přání pro posluchače (jen podle id, která zná). */
  getRequestStatuses(ids: string[]): RequestStatusView[] {
    this.expireRequests();
    const wanted = new Set(ids.slice(0, 20));
    return this.requestLog
      .filter((r) => wanted.has(r.id))
      .map((r) =>
        r.uuid === this.hiddenArtistUuid()
          ? { ...this.requestView(r), artist: QUIZ_HIDDEN }
          : this.requestView(r),
      );
  }

  /** Pro studio: čekající přání (nejstarší první) + pár posledních rozhodnutých. */
  getModerationList(): {
    pending: ListenerRequest[];
    approved: ListenerRequest[];
    recent: ListenerRequest[];
  } {
    this.expireRequests();
    return {
      pending: [...this.pendingRequests].reverse(),
      // Schválená, ještě nezazněla — v pořadí fronty, ať se moderátor může připravit.
      // (připravená další skladba už ve frontě requestů není → jde první).
      approved: this.requestLog
        .filter((r) => r.status === "approved")
        .sort(
          (a, b) =>
            this.requests.indexOf(a.uuid) - this.requests.indexOf(b.uuid),
        ),
      recent: this.requestLog
        .filter((r) => r.status !== "pending" && r.status !== "approved")
        .slice(0, 12),
    };
  }

  // ───────────────────────── náhled přechodu (studio) ─────────────────────────

  async renderTransitionPreview(
    fromUuid?: string | null,
    toUuid?: string | null,
  ): Promise<string | null> {
    if (!this.ffmpegPath) return null;
    const currentUuid = fromUuid ?? this.nowPlaying?.uuid ?? null;
    const nextUuid = toUuid ?? this.next?.uuid ?? this.queue[0] ?? null;
    if (!currentUuid || !nextUuid || currentUuid === nextUuid) return null;

    const [pathA, pathB] = await Promise.all([
      ensureBroadcastFile(currentUuid),
      ensureBroadcastFile(nextUuid),
    ]);
    if (!pathA || !pathB) return null;

    const durA = await this.getPlayableDuration(currentUuid, pathA);
    const durB = await this.getPlayableDuration(nextUuid, pathB);
    const fadeSec = getCrossfadeSec();
    const timing = getTransitionPreviewTiming(durA, durB, fadeSec);

    const previewDir = path.join(getDataDir(), "_preview");
    await mkdir(previewDir, { recursive: true });
    void prunePreviewDir(previewDir); // lazy úklid starých náhledů (max 1× / h)
    const outPath = path.join(previewDir, `${randomUUID()}.mp3`);

    try {
      await execFileAsync(
        this.ffmpegPath,
        [
          "-y",
          "-i",
          pathA,
          "-i",
          pathB,
          "-filter_complex",
          buildTransitionPreviewFilterGraph(timing.startA, durA, durB, fadeSec),
          "-t",
          String(timing.duration),
          ...mp3EncodeArgs("[aout]", outPath),
        ],
        { timeout: 180_000 },
      );
      const outDur = await probeDuration(outPath);
      if (!outDur || outDur < 1) return null;
      return outPath;
    } catch (err) {
      console.warn("[radio] Náhled přechodu selhal:", err);
      return null;
    }
  }
}

let engineInstance: RadioEngine | null = null;

export function getRadioEngine(): RadioEngine {
  if (!engineInstance) {
    engineInstance = new RadioEngine();
  }
  return engineInstance;
}
