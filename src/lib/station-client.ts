/**
 * Stanice v prohlížeči. Kořenový layout dá na <html> `data-station` (vždy) a `data-station-param`
 * (jen víc stanic a jiná než výchozí). Stream, SSE a stav pak nesou `?station=` i tam, kde cookie
 * nejde (embed v cizím iframe, externí přehrávač) — jinak se spoléhá na cookie `station`.
 */
export function stationParam(): string | null {
  if (typeof document === "undefined") return null;
  const v = document.documentElement.dataset.stationParam;
  return v && /^[a-z0-9-]{1,24}$/.test(v) ? v : null;
}

/**
 * Stanice, se kterou se stránka vykreslila — jen při víc stanicích (`data-station-pin`, i u výchozí).
 * Volání přehrávače a studia ji posílají vždy výslovně, takže přepnutí cookie v jiné záložce
 * nesmíchá metadata/ovládání jiné stanice s tou, která hraje.
 */
export function pinnedStation(): string | null {
  if (typeof document === "undefined") return null;
  const v = document.documentElement.dataset.stationPin;
  return v && /^[a-z0-9-]{1,24}$/.test(v) ? v : null;
}

export function withStationParam(url: string): string {
  const s = pinnedStation() ?? stationParam();
  if (!s || /[?&]station=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}station=${encodeURIComponent(s)}`;
}

const RESUME_KEY = "radio-resume-after-switch";
const RESUME_MAX_AGE_MS = 30_000;

/** Hraje teď na stránce nějaký <audio>? (přepínač podle toho po přepnutí pokračuje v poslechu) */
export function isAnyAudioPlaying(): boolean {
  if (typeof document === "undefined") return false;
  return Array.from(document.querySelectorAll("audio")).some((el) => !el.paused && !el.ended);
}

/**
 * Po načtení nové stanice pokračovat v poslechu? Jednorázové (přečtením se smaže), platí 30 s
 * a jen pro stanici, na kterou se přepínalo. RadioProvider pak zkusí play(); prohlížeč, který
 * přehrávání bez kliknutí nedovolí (Safari / iOS), dostane tlačítko „Poslouchat živě“.
 */
export function takeResumeAfterSwitch(stationId: string | null): boolean {
  try {
    const raw = sessionStorage.getItem(RESUME_KEY);
    if (!raw) return false;
    sessionStorage.removeItem(RESUME_KEY);
    const v = JSON.parse(raw) as { id?: unknown; at?: unknown };
    return (
      typeof v.at === "number" &&
      Date.now() - v.at >= 0 &&
      Date.now() - v.at < RESUME_MAX_AGE_MS &&
      (stationId === null || v.id === stationId)
    );
  } catch {
    return false;
  }
}

/**
 * Přepne stanici: uloží cookie (POST /api/station), zastaví přehrávání a načte stránku znovu.
 * `resume` = posluchač právě poslouchal → nová stanice po načtení rovnou pokračuje (viz výše).
 */
export async function switchStation(id: string, options: { resume?: boolean; defaultId?: string } = {}): Promise<boolean> {
  try {
    const res = await fetch("/api/station", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
      cache: "no-store",
    });
    if (!res.ok) return false;
  } catch {
    return false;
  }
  if (options.resume) {
    try {
      sessionStorage.setItem(RESUME_KEY, JSON.stringify({ id, at: Date.now() }));
    } catch {
      // storage nedostupný — po přepnutí se jen nespustí samo
    }
  }
  // Stream, SSE i statistiky jsou per stanice — nejjistější je čisté načtení stránky.
  for (const el of Array.from(document.querySelectorAll("audio"))) {
    try {
      el.pause();
      el.removeAttribute("src");
      el.load();
    } catch {
      // nevadí
    }
  }
  const url = new URL(window.location.href);
  url.searchParams.delete("station");
  // Adresa nese stanici (/barz/player) → přejít na stejnou stránku nové stanice (výchozí bez předpony).
  const cur = document.documentElement.dataset.station ?? "";
  const rest = cur && (url.pathname === `/${cur}` || url.pathname.startsWith(`/${cur}/`)) ? url.pathname.slice(cur.length + 1) || "/" : url.pathname;
  url.pathname = options.defaultId && id !== options.defaultId ? `/${id}${rest === "/" ? "" : rest}` : rest;
  window.location.replace(url.toString());
  return true;
}

function cookieStation(): string | null {
  const m = /(?:^|;\s*)station=([a-z0-9-]{1,24})(?:;|$)/.exec(document.cookie);
  return m ? m[1]! : null;
}

const PIN_FLAG = "__radioStationFetchPin";

/**
 * Obalí window.fetch: volání /api/* z této stránky nesou x-station (kromě /api/station). Idempotentní;
 * běží už při načtení modulu (před prvním efektem dětských komponent), ne až v useEffect rodiče.
 */
function installFetchPin(stationId: string): () => void {
  const w = window as unknown as Record<string, unknown>;
  if (w[PIN_FLAG]) return () => {};
  const original = window.fetch;
  const pinned: typeof window.fetch = (input, init) => {
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, window.location.href);
      if (url.origin === window.location.origin && url.pathname.startsWith("/api/") && url.pathname !== "/api/station") {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        if (!headers.has("x-station")) headers.set("x-station", stationId);
        return original(input, { ...init, headers });
      }
    } catch {
      // neznámý tvar vstupu — beze změny
    }
    return original(input, init);
  };
  window.fetch = pinned;
  w[PIN_FLAG] = true;
  return () => {
    if (window.fetch === pinned) window.fetch = original;
    delete w[PIN_FLAG];
  };
}

if (typeof document !== "undefined") {
  const id = pinnedStation();
  if (id) installFetchPin(id);
}

/**
 * Studio: fetch je připnutý už při načtení modulu (viz výše); tady se jen hlídá cookie — když se
 * mezitím změnila (přepnutí v jiné záložce), po návratu do záložky se stránka načte znovu.
 * Vrací úklid (pro useEffect). Jen při víc stanicích.
 */
export function pinStationForPage(stationId: string): () => void {
  if (typeof window === "undefined") return () => {};
  const unpin = installFetchPin(stationId); // no-op, pokud už běží od načtení modulu
  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    const c = cookieStation();
    if (c && c !== stationId) window.location.reload();
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    unpin();
    document.removeEventListener("visibilitychange", onVisible);
  };
}

/**
 * Klíč localStorage pro data jedné stanice (oblíbené, moje přání, tipy…). Výchozí stanice (nebo
 * jediná) drží PŮVODNÍ klíč — posluchači Miss o nic nepřijdou; ostatní `<klíč>:<id>`.
 * Společné napříč stanicemi zůstává `ai-radio-client`, hlasitost, kvalita, `ai-radio-request-from`.
 */
export function stationStorageKey(base: string): string {
  if (typeof document === "undefined") return base;
  const d = document.documentElement.dataset;
  // data-station-param je jen u ne-výchozí stanice při víc stanicích.
  return d.stationParam && /^[a-z0-9-]{1,24}$/.test(d.stationParam) ? `${base}:${d.stationParam}` : base;
}
