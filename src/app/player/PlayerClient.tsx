"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { type CSSProperties, type ReactNode, useCallback, useEffect, useState } from "react";
import { useVisiblePoll } from "@/lib/use-visible-poll";
import {
  LISTENER_TABS,
  listenerTabFromPath,
  playerPath,
  type ListenerTab,
} from "@/lib/page-tabs";
import {
  ListenButton,
  NowPlaying,
  ProgramLog,
  StationHeader,
  VolumeControl,
} from "@/components/player/BroadcastUi";
import { SongRequestPanel } from "@/components/player/SongRequestPanel";
// InstallPrompt zůstává v hlavním balíku: posluchač `beforeinstallprompt` musí být připojený
// dřív, než ho prohlížeč pošle (líně načtený chunk by událost mohl propásnout).
import { InstallPrompt } from "@/components/player/InstallPrompt";
import { QuizNotify } from "@/components/player/QuizNotify";
import { useRadio } from "@/components/RadioProvider";
import { useCoverTint } from "@/components/player/useCoverTint";
import type { PublicStation, StationConfig } from "@/lib/types";
import { StationSwitcher } from "@/components/StationSwitcher";

// Záložky mimo výchozí „Přát si“ — vlastní chunky, mimo první načtení stránky.
const loadSuggestPanel = () => import("@/components/player/SuggestPanel");
const loadActivitiesPanel = () => import("@/components/player/ActivitiesPanel");
const SuggestPanel = dynamic(() => loadSuggestPanel().then((m) => m.SuggestPanel));
const ActivitiesPanel = dynamic(() => loadActivitiesPanel().then((m) => m.ActivitiesPanel));

/** Až bude prohlížeč volný, stáhnout chunky ostatních záložek — přepnutí pak nečeká na síť. */
function usePreloadTabs(quizVisible: boolean) {
  useEffect(() => {
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const run = () => {
      void loadSuggestPanel().catch(() => {});
      if (quizVisible) void loadActivitiesPanel().catch(() => {});
    };
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(run, { timeout: 5_000 });
      return () => w.cancelIdleCallback?.(id);
    }
    const t = setTimeout(run, 2_000);
    return () => clearTimeout(t);
  }, [quizVisible]);
}

function StationClock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    const first = setTimeout(() => setNow(new Date()), 0);
    const timer = setInterval(() => setNow(new Date()), 5_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, []);
  if (!now) return null;
  return (
    <span className="hidden tabular-nums text-[var(--ink)] sm:inline">
      {now.toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Prague" })}
    </span>
  );
}

/** Kolikrát zopakovat texty v jedné polovině pásu, aby byla delší než nejširší obrazovka. */
const TICKER_REPEAT = 4;

function Ticker({ items }: { items: string[] }) {
  if (!items.length) return null;
  // Pás = dvě stejné poloviny posouvané o -50 %; každá musí být širší než okno, jinak je vidět konec.
  const loop = Array.from({ length: TICKER_REPEAT }, () => items).flat();
  const run = (
    <span className="flex shrink-0 items-center">
      {loop.map((text, i) => (
        <span key={i} className="flex items-center">
          <span className="px-6">{text}</span>
          <span aria-hidden className="text-white/60">/</span>
        </span>
      ))}
    </span>
  );
  return (
    <div className="ticker flex h-7 items-center overflow-hidden bg-[var(--accent)] text-white">
      <div className="min-w-0 flex-1 overflow-hidden" aria-live="off">
        <div
          className="ticker-track text-xs font-medium sm:text-[13px]"
          // Delší pás = delší doba, ať rychlost zůstane stejná.
          style={{ animationDuration: `${40 * TICKER_REPEAT}s` }}
        >
          {run}
          <span aria-hidden className="flex">{run}</span>
        </div>
      </div>
    </div>
  );
}

export function PlayerClient({
  station,
  stations = [],
  initialTab = "request",
}: {
  station: StationConfig;
  /** Stanice pro přepínač (prázdné = jen jedna, přepínač se nezobrazí). */
  stations?: PublicStation[];
  initialTab?: ListenerTab;
}) {
  const {
    playing,
    nowPlaying,
    recentlyPlayed,
    listeners,
    broadcasting,
    stationOnline,
    connection,
    error,
    toggle,
    reconnect,
    volume,
    setVolume,
    micLive,
    moderator: moderatorName,
    moderatorOnAir,
    aiHost,
    tickerMessages,
    segment,
  } = useRadio();
  // Živý moderátor má přednost; jinak AI moderátor se směnou; jinak AutoDJ.
  const moderator = micLive || moderatorOnAir ? moderatorName : aiHost;
  // Pauza na mluvené slovo — hraje jen podkres.
  const talking = segment === "talk";
  // Při mluvení i při jinglu (stinger) se ukazuje jméno stanice a moderátor; skladba se přepne až po dohrání jinglu.
  const onBreak = talking || segment === "stinger";
  const [copied, setCopied] = useState(false);
  // Víc stanic: ne-výchozí stanice má adresu /<id>/player (výchozí zůstává /player).
  const prefix = stations.length > 1 && stations[0]?.id !== station.id ? `/${station.id}` : "";

  const onAir = broadcasting && stationOnline;
  const tint = useCoverTint(onBreak ? null : nowPlaying?.thumbnail);

  // Zamčená obrazovka / ovládací centrum (Media Session): „písnička — autor“, pod tím rádio, obal skladby.
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const abs = (src: string) => new URL(src, window.location.href).href;
    const cover = !onBreak && nowPlaying?.thumbnail ? abs(nowPlaying.thumbnail) : abs(station.logoUrl);
    navigator.mediaSession.metadata = new MediaMetadata({
      // Auto (CarPlay, Škoda…) i zamčená obrazovka: název = písnička, interpret = autor, album = rádio + moderátor.
      title: onBreak || !nowPlaying ? station.name : nowPlaying.title,
      artist: onBreak || !nowPlaying ? station.tagline : nowPlaying.artist,
      album: moderator ? `${station.name} · ${moderator}` : station.name,
      artwork: [
        { src: cover, sizes: "512x512" },
        { src: cover, sizes: "256x256" },
      ],
    });
  }, [nowPlaying, onBreak, moderator, station.name, station.tagline, station.logoUrl]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = playing ? "playing" : "paused";
  }, [playing]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // prohlížeč akci nezná
      }
    };
    set("play", () => {
      if (!playing) toggle();
    });
    set("pause", () => {
      if (playing) toggle();
    });
    // Živé vysílání — přetáčení o 10 s nedává smysl.
    for (const a of ["seekbackward", "seekforward", "seekto", "previoustrack", "nexttrack"] as MediaSessionAction[]) {
      set(a, null);
    }
  }, [playing, toggle]);
  const tuning = connection === "connecting" || connection === "reconnecting";
  const history = recentlyPlayed
    .filter((t) => t.uuid !== nowPlaying?.uuid)
    .slice(0, 10);

  const placeholder = !stationOnline
    ? "Stanice teď nevysílá"
    : broadcasting
      ? "Ladíme…"
      : "Za chvíli začínáme";

  const statusLine = (() => {
    if (!stationOnline) return "Zkusíme to znovu sami, nemusíš nic dělat.";
    if (tuning) return "Připojuji…";
    return null;
  })();

  async function copyShareUrl() {
    // Odkaz na tuto stanici: výchozí = čistý /player, ostatní /<id>/player.
    const url = `${window.location.origin}${prefix}/player`;
    // Mobil (a prohlížeče s Web Share): nativní sdílení; zrušení uživatelem nekopíruje.
    // Na počítači (myš) zůstává kopírování odkazu jako dřív.
    if (typeof navigator.share === "function" && window.matchMedia("(pointer: coarse)").matches) {
      const track = !onBreak && nowPlaying ? nowPlaying : null;
      const data = {
        title: track ? `${track.artist} — ${track.title}` : station.name,
        text: track ? `Právě hraje na ${station.name}: ${track.artist} — ${track.title}` : `${station.name} · ${station.tagline}`,
        url,
      };
      try {
        if (typeof navigator.canShare !== "function" || navigator.canShare(data)) {
          await navigator.share(data);
          return;
        }
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") return;
        // sdílení selhalo — spadne na kopírování
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // schránka nedostupná
    }
  }

  const tickerItems = [
    ...tickerMessages,
    micLive ? `Ve studiu mluví ${moderator ?? "moderátor"}` : moderator ? `Moderuje ${moderator}` : null,
    talking ? "Krátká přestávka — za chvíli zase hudba" : null,
    nowPlaying ? `Právě hraje: ${nowPlaying.artist} — ${nowPlaying.title}` : null,
    `${station.name} · ${station.tagline}`,
    "Přej si písničku — dole na stránce",
  ].filter((t): t is string => Boolean(t));

  return (
    <div
      className="ambient flex min-h-screen flex-col pt-[env(safe-area-inset-top)]"
      style={{ "--tint": tint } as CSSProperties}
    >
      <InstallPrompt name={station.name} icon={station.iconUrl} />
      <Ticker items={tickerItems} />
      <header className="sticky top-0 z-20 border-b border-[var(--line)] bg-[var(--bg-deep)]">
        <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between gap-3 px-3 sm:h-16 sm:px-6">
          <StationHeader config={station} compact />
          <div className="flex shrink-0 items-center gap-4 font-[family-name:var(--font-data)] text-xs tabular-nums text-[var(--ink-muted)]">
            <StationSwitcher stations={stations} />
            <StationClock />
            <span className="flex items-center gap-2" title={onAir ? "Vysíláme živě" : "Stanice teď nevysílá"}>
              {onAir ? (
                <span className="tabular-nums">
                  {listeners}
                  <span className="hidden sm:inline"> {listeners === 1 ? "posluchač" : listeners >= 2 && listeners <= 4 ? "posluchači" : "posluchačů"}</span>
                  <span className="sm:hidden"> poslouchá</span>
                </span>
              ) : (
                <span>offline</span>
              )}
            </span>
          </div>
        </div>
      </header>

      <main className="relative z-10 mx-auto w-full max-w-6xl flex-1 space-y-4 px-3 py-4 sm:space-y-6 sm:px-6 sm:py-8">
        <section className="animate-fade-up">
          <NowPlaying
            logoUrl={station.logoUrl}
            track={onBreak ? null : nowPlaying}
            placeholder={onBreak ? station.name : placeholder}
            subtitle={onBreak ? moderator : null}
            aside={
              stationOnline ? (
                micLive ? (
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--accent-soft)]">
                    <span className="live-mic h-2 w-2 bg-[var(--accent)]" />
                    {moderator ? `${moderator} mluví živě` : "Moderátor mluví živě"}
                  </span>
                ) : (
                  moderator ? (
                    <span className="text-xs text-[var(--ink-muted)]">
                      Moderuje <span className="font-semibold text-[var(--ink)]">{moderator}</span>
                    </span>
                  ) : null
                )
              ) : null
            }
          >
            <div className="flex flex-wrap items-center gap-x-4 gap-y-3 sm:gap-x-6">
              <ListenButton playing={playing} busy={playing && tuning} onToggle={toggle} />
              {/* Mobil a tablet mají hlasitost na tlačítkách — slider jen na počítači (široké okno a myš). */}
              <div className="hidden xl:block [@media(pointer:coarse)]:hidden">
                <VolumeControl
                  volume={volume}
                  onChange={setVolume}
                  onToggleMute={() => setVolume(volume > 0 ? 0 : readLastVolume())}
                />
              </div>
            </div>
            {error ? (
              <p className="mt-4 text-sm text-[var(--danger)]" role="alert">
                {error}{" "}
                <button
                  type="button"
                  onClick={reconnect}
                  className="underline underline-offset-2 hover:text-[var(--ink)]"
                >
                  Připojit znovu
                </button>
              </p>
            ) : statusLine ? (
              <p className="mt-4 text-sm text-[var(--ink-muted)]" aria-live="polite">
                {statusLine}
              </p>
            ) : null}
          </NowPlaying>
        </section>

        {/* Na mobilu nahoře to, co posluchač dělá hned (přání, návrhy), pod tím co hrálo.
            Na počítači vedle sebe: vlevo „Hrálo“, vpravo přání (natáhne výšku podle „Hrálo“). */}
        <div className="animate-fade-up grid items-start gap-4 sm:gap-6 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] md:items-stretch">
          <Card className="order-2 md:order-1">
            <RecentlyPlayed tracks={history} />
          </Card>
          <Card fill className="order-1 md:order-2">
            <ListenerTabs initialTab={initialTab} prefix={prefix} />
          </Card>
        </div>
      </main>

      <footer className="relative z-10 border-t border-[var(--line)] pb-[env(safe-area-inset-bottom)]">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-5 text-xs text-[var(--ink-muted)] sm:px-6">
          <span className="flex items-center gap-2.5">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={station.logoUrl} alt="" width={24} height={24} className="h-6 w-6 shrink-0 rounded-[5px]" />
            <span>
              <span className="font-semibold text-[var(--ink)]">{station.name}</span> · {station.tagline}
            </span>
          </span>
          {/* Nenápadné zapnutí push „kvíz začal“ — stále dostupné, nezávislé na záložce kvízu. */}
          <div className="order-last basis-full text-xs">
            <QuizNotify />
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Link href="/privacy" className="transition-colors hover:text-[var(--ink)]">
              Soukromí
            </Link>
            <Link href="/terms" className="transition-colors hover:text-[var(--ink)]">
              Podmínky
            </Link>
            <button
              type="button"
              onClick={() => void copyShareUrl()}
              className="transition-colors hover:text-[var(--ink)]"
            >
              {copied ? "Odkaz zkopírován" : "Sdílet odkaz"}
            </button>
            {/* V aplikaci na ploše posluchač studio nepotřebuje. */}
            {/* Bez prefetch — posluchač studio skoro nikdy neotevře, ať mobil nestahuje zbytečně. */}
            <Link href="/studio" prefetch={false} className="transition-colors hover:text-[var(--ink)] [@media(display-mode:standalone)]:hidden">
              Studio
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}

/** Co hrálo: na mobilu 4 skladby a „Zobrazit víc“, na počítači 8. */
function RecentlyPlayed({ tracks }: { tracks: Parameters<typeof ProgramLog>[0]["tracks"] }) {
  const [more, setMore] = useState(false);
  if (!tracks.length)
    return (
      <>
        <h2 className="label mb-3">Hrálo</h2>
        <p className="py-6 text-center text-sm text-[var(--ink-muted)]">Zatím nic nehrálo.</p>
      </>
    );
  return (
    <>
      <h2 className="label mb-3">Hrálo</h2>
      <div className="md:hidden">
        <ProgramLog tracks={tracks.slice(0, 4)} />
        {tracks.length > 4 ? (
          <>
            {/* Další skladby plynule vyjedou / zajedou (výška 0fr ↔ 1fr). */}
            <div
              className={`grid transition-[grid-template-rows,opacity] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                more ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
              }`}
              aria-hidden={!more}
              inert={!more}
            >
              <div className="min-h-0 overflow-hidden">
                <ProgramLog tracks={tracks.slice(4, 10)} />
              </div>
            </div>
            <button
              type="button"
              onClick={() => setMore(!more)}
              aria-expanded={more}
              className="mt-1 flex w-full items-center justify-center gap-2 border-t border-[var(--line)] pt-3 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)]"
            >
              {more ? "Zobrazit méně" : "Zobrazit víc"}
              <svg
                aria-hidden
                viewBox="0 0 24 24"
                className={`h-4 w-4 transition-transform duration-500 ${more ? "rotate-180" : ""}`}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
          </>
        ) : null}
      </div>
      <div className="hidden md:block">
        <ProgramLog tracks={tracks.slice(0, 8)} />
      </div>
    </>
  );
}

/** Všechno, co posluchač může poslat do studia — v jedné kartě se záložkami (každá má adresu). */
function ListenerTabs({ initialTab, prefix }: { initialTab: ListenerTab; prefix: string }) {
  const { quiz } = useRadio();
  // Záložka „Kvíz a otázka dne“ je vidět jen ve chvíli, kdy je co dělat: běží kvíz, nebo je dnešní
  // otázka dne vyhlášená a ještě nepřečtená,. Jinak by posluchače zbytečně lákala do prázdna.
  const [dayQuestionOpen, setDayQuestionOpen] = useState(false);
  useVisiblePoll(
    async () => {
      try {
        // Bez no-store: dva pollery na stránce (záložky + panel) sdílí HTTP cache prohlížeče (max-age 10 s).
      const res = await fetch("/api/radio/activities");
        const data = (await res.json()) as {
          question?: { read?: boolean } | null;
        };
        setDayQuestionOpen(Boolean(data.question && !data.question.read));
      } catch {
        // offline — nic se nemění
      }
    },
    60_000,
    { resetKey: quiz?.id },
  );
  const quizVisible = Boolean(quiz) || dayQuestionOpen;
  const tabs = LISTENER_TABS.filter((t) => t.tab !== "quiz" || quizVisible);
  const [tabRaw, setTabState] = useState<ListenerTab>(initialTab);
  // Záložka zmizela (otázka přečtena) a posluchač na ní stál → zpátky na přání.
  const tab: ListenerTab = tabs.some((t) => t.tab === tabRaw) ? tabRaw : "request";
  // Panel „Navrhnout“ se připojí až při první návštěvě záložky (pak už zůstane připojený).
  const [suggestOpened, setSuggestOpened] = useState(initialTab === "suggest");
  if (tab === "suggest" && !suggestOpened) setSuggestOpened(true);
  usePreloadTabs(quizVisible);
  const setTab = useCallback((next: ListenerTab) => {
    setTabState(next);
    const path = prefix + playerPath(next);
    if (window.location.pathname !== path) window.history.pushState(null, "", path);
  }, [prefix]);
  useEffect(() => {
    const onPop = () =>
      setTabState(listenerTabFromPath(prefix && window.location.pathname.startsWith(prefix) ? window.location.pathname.slice(prefix.length) : window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [prefix]);
  return (
    <section className="flex min-h-0 flex-col md:h-full">
      <div
        className="relative mb-5 grid shrink-0 border-b border-[var(--line)]"
        style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}
        role="tablist"
      >
        {/* Podtržení plynule přejede pod vybranou záložku. */}
        <span
          aria-hidden
          className="pointer-events-none absolute -bottom-px left-0 h-0.5 bg-[var(--accent)] transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
          style={{
            width: `${100 / tabs.length}%`,
            transform: `translateX(${Math.max(0, tabs.findIndex((t) => t.tab === tab)) * 100}%)`,
          }}
        />
        {tabs.map(({ tab: value, label, short }) => (
          <a
            key={value}
            href={prefix + playerPath(value)}
            role="tab"
            aria-selected={tab === value}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
              e.preventDefault();
              setTab(value);
            }}
            className={`whitespace-nowrap px-1 pb-3 pt-1 text-center text-sm font-medium transition-colors duration-300 ${
              tab === value ? "text-[var(--ink)]" : "text-[var(--ink-muted)] hover:text-[var(--ink)]"
            }`}
          >
            <span className="hidden sm:inline">{label}</span>
            <span className="sm:hidden">{short}</span>
          </a>
        ))}
      </div>
      {/* Panely zůstávají připojené — rozepsaný vzkaz ani hledání se přepnutím neztratí. */}
      <div className={tab === "request" ? "min-h-0 flex-1" : "hidden"}>
        <SongRequestPanel />
      </div>
      <div hidden={tab !== "suggest"}>
        {suggestOpened ? <SuggestPanel /> : null}
      </div>
      {quizVisible ? (
        <div hidden={tab !== "quiz"}>
          <ActivitiesPanel />
        </div>
      ) : null}
    </section>
  );
}

function Card({
  children,
  fill = false,
  className = "",
}: {
  children: ReactNode;
  fill?: boolean;
  className?: string;
}) {
  if (!fill) return <div className={`glass min-w-0 rounded-md p-4 sm:p-6 ${className}`}>{children}</div>;
  // fill: obsah nepřidává výšku řádku (na lg) — kartu natáhne soused a obsah se do ní vejde.
  return (
    <div className={`glass relative min-w-0 rounded-md md:min-h-[32rem] ${className}`}>
      <div className="p-4 sm:p-6 md:absolute md:inset-0 md:overflow-y-auto">{children}</div>
    </div>
  );
}

function readLastVolume(): number {
  if (typeof window === "undefined") return 0.85;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem("ai-radio-volume-last") ?? localStorage.getItem("ai-radio-volume");
  } catch {
    // storage zablokovaný
  }
  const n = raw ? Number(raw) : 0.85;
  return Number.isFinite(n) && n > 0 ? n : 0.85;
}
