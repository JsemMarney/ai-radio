"use client";

import { useEffect, useState } from "react";

/** Chrome/Android/desktop Chromium: nativní instalace — událost si podržíme a spustíme na tlačítko. */
type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };

export type InstallPlatform =
  /** už běží jako nainstalovaná aplikace */
  | "standalone"
  /** iPhone/iPod, Safari — Sdílet je dole uprostřed */
  | "ios-phone"
  /** iPad (i v režimu „desktop“), Safari — Sdílet je vpravo nahoře */
  | "ios-pad"
  /** vestavěný prohlížeč (Instagram, Facebook, TikTok…) — přidat na plochu nejde */
  | "ios-inapp"
  /** jiný iOS prohlížeč (Chrome, Firefox, Edge) — Sdílet v jejich menu */
  | "ios-other"
  /** Android, desktop… — nabídka jen pokud přijde `beforeinstallprompt` */
  | "other";

const IN_APP_RE = /Instagram|FBAN|FBAV|FB_IAB|FBIOS|Messenger|TikTok|musical_ly|BytedanceWebview|Line\/|LinkedInApp|Snapchat|Twitter|MicroMessenger/i;

/** Čistá detekce (bez přístupu k window) — jde ověřit v node. */
export function detectInstallPlatform(
  ua: string,
  platform: string,
  maxTouchPoints: number,
  standalone: boolean,
): InstallPlatform {
  if (standalone) return "standalone";
  const iPhone = /iPhone|iPod/.test(ua);
  // iPadOS 13+ se hlásí jako Mac s dotykovou obrazovkou.
  const iPad = /iPad/.test(ua) || (platform === "MacIntel" && maxTouchPoints > 1);
  if (!iPhone && !iPad) return "other";
  // WKWebView aplikací nemá token „Safari/“.
  if (IN_APP_RE.test(ua) || !/Safari\//.test(ua)) return "ios-inapp";
  if (/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/.test(ua)) return "ios-other";
  return iPad ? "ios-pad" : "ios-phone";
}

const DISMISS_KEY = "miss-radio-install-dismissed";
const INSTALLED_KEY = "miss-radio-install-done";
/** Po zavření se zeptáme znovu až za týden. */
const DISMISS_MS = 7 * 24 * 60 * 60 * 1000;
/** Nevyskakovat hned — ať se posluchač nejdřív rozkouká (nebo spustí přehrávání). */
const SHOW_AFTER_MS = 8_000;
const SHOW_AFTER_PLAY_MS = 1_500;

function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function suppressed(): boolean {
  try {
    if (localStorage.getItem(INSTALLED_KEY)) return true;
    const at = Number(localStorage.getItem(DISMISS_KEY) ?? 0);
    return at > 0 && Date.now() - at < DISMISS_MS;
  } catch {
    return false;
  }
}

function remember(key: string) {
  try {
    localStorage.setItem(key, String(Date.now()));
  } catch {
    // soukromé okno — zeptáme se příště znovu
  }
}

function ShareIcon() {
  return (
    <svg viewBox="0 0 24 24" className="inline h-4 w-4 -translate-y-px" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3v12M8 7l4-4 4 4" />
      <path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1" />
    </svg>
  );
}

function Arrow({ dir }: { dir: "down" | "up" }) {
  return (
    <svg viewBox="0 0 24 24" className="h-7 w-7 text-[var(--accent-soft)] drop-shadow" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {dir === "down" ? <path d="M12 4v16M6 14l6 6 6-6" /> : <path d="M12 20V4M6 10l6-6 6 6" />}
    </svg>
  );
}

/** Nabídka „Přidat Miss Radio na plochu“ — na iOS návod, jinde nativní instalace. */
export function InstallPrompt({ name, icon = "/icons/icon-192.png" }: { name: string; icon?: string }) {
  const [platform, setPlatform] = useState<InstallPlatform>("other");
  const [installEvent, setInstallEvent] = useState<InstallEvent | null>(null);
  const [armed, setArmed] = useState(false);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (isStandalone() || suppressed()) return;
    const p = detectInstallPlatform(
      navigator.userAgent,
      navigator.platform,
      navigator.maxTouchPoints,
      false,
    );

    const onPrompt = (e: Event) => {
      e.preventDefault();
      setInstallEvent(e as InstallEvent);
    };
    const onInstalled = () => {
      remember(INSTALLED_KEY);
      setInstallEvent(null);
      setHidden(true);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);

    // Zobrazit po pár vteřinách, nebo hned po spuštění přehrávání (play nebublá — chytáme v capture fázi).
    const arm = () => {
      setPlatform(p);
      setArmed(true);
    };
    let timer = setTimeout(arm, SHOW_AFTER_MS);
    const onPlay = () => {
      clearTimeout(timer);
      timer = setTimeout(arm, SHOW_AFTER_PLAY_MS);
      window.removeEventListener("play", onPlay, true);
    };
    window.addEventListener("play", onPlay, true);

    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
      window.removeEventListener("play", onPlay, true);
      clearTimeout(timer);
    };
  }, []);

  function dismiss() {
    remember(DISMISS_KEY);
    setHidden(true);
  }

  async function install() {
    if (!installEvent) return;
    try {
      await installEvent.prompt();
      const { outcome } = await installEvent.userChoice;
      setInstallEvent(null);
      if (outcome === "accepted") {
        remember(INSTALLED_KEY);
        setHidden(true);
      } else dismiss();
    } catch {
      dismiss();
    }
  }

  const ios = platform.startsWith("ios");
  const canShow = ios || (platform === "other" && installEvent !== null);
  if (!armed || hidden || !canShow) return null;

  let body: React.ReactNode;
  if (platform === "ios-inapp") {
    body = (
      <>
        Otevři v <span className="font-semibold text-[var(--ink)]">Safari</span>, jinak jde přidat na plochu jen odtud.
      </>
    );
  } else if (platform === "ios-other") {
    // Chrome/Firefox/Edge na iOS: „Sdílet“ je v adresním řádku nebo v menu ⋯; plná podpora je jen v Safari.
    body = (
      <>
        Otevři <ShareIcon /> <span className="font-semibold text-[var(--ink)]">Sdílet</span> (v adresním řádku nebo
        v menu ⋯) a vyber <span className="font-semibold text-[var(--ink)]">Přidat na plochu</span>. Když ji
        nenajdeš, otevři rádio v <span className="font-semibold text-[var(--ink)]">Safari</span>.
      </>
    );
  } else if (ios) {
    body = (
      <>
        Klepni na <ShareIcon /> <span className="font-semibold text-[var(--ink)]">Sdílet</span> a vyber{" "}
        <span className="font-semibold text-[var(--ink)]">Přidat na plochu</span>.
      </>
    );
  } else {
    body = <>Rádio pak otevřeš jedním klepnutím jako aplikaci.</>;
  }

  return (
    <>
      {/* Lišta je fixní → rezerva na konci stránky, ať nepřekrývá patičku a ovládání. Po zavření zmizí. */}
      <div aria-hidden className="h-24 sm:hidden" />
      {platform === "ios-pad" && (
        <div aria-hidden className="pointer-events-none fixed right-6 top-[calc(env(safe-area-inset-top)+0.25rem)] z-40 animate-bounce motion-reduce:animate-none">
          <Arrow dir="up" />
        </div>
      )}
      <div
        role="dialog"
        aria-label={`Přidat ${name} na plochu`}
        className="animate-fade-up fixed inset-x-0 bottom-0 z-40 px-3 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] sm:left-auto sm:right-4 sm:max-w-sm sm:px-0 sm:pb-4"
      >
        <div className="flex items-center gap-3 rounded-xl border border-[var(--line-strong)] bg-[var(--bg-elevated)] py-2 pl-3 pr-1 shadow-2xl shadow-black/60">
          {/* eslint-disable-next-line @next/next/no-img-element -- malá statická ikona */}
          <img src={icon} alt="" width={40} height={40} className="h-10 w-10 shrink-0 rounded-[10px]" />
          <p className="min-w-0 flex-1 text-sm leading-snug text-[var(--ink-muted)]">{body}</p>
          {platform === "other" && (
            <button
              type="button"
              onClick={() => void install()}
              className="min-h-11 shrink-0 rounded-md bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--accent-soft)]"
            >
              Instalovat
            </button>
          )}
          <button
            type="button"
            onClick={dismiss}
            aria-label="Zavřít"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--ink-faint)] transition-colors hover:text-[var(--ink)]"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        {platform === "ios-phone" && (
          <div aria-hidden className="pointer-events-none flex justify-center animate-bounce motion-reduce:animate-none">
            <Arrow dir="down" />
          </div>
        )}
      </div>
    </>
  );
}
