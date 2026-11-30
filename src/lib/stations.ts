import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Registr stanic (víc rádií v jedné instanci).
 *
 * Zdroj: `config/stations.json` (nebo cesta v env STATIONS_FILE) = pole stanic. Chybí-li soubor,
 * je neplatný, nebo v něm zbude jen jedna stanice → režim jedné stanice přesně jako dřív
 * (jméno z env STATION_NAME, barvy BRAND, knihovna i stav v `downloads/`, port RADIO_STREAM_PORT).
 *
 * Která stanice platí právě teď (`currentStationId()`):
 *   1. kontext požadavku ve webu (`runWithStation` / `withStation` kolem route handleru),
 *   2. env STATION_ID (broadcaster — jeden proces = jedna stanice),
 *   3. výchozí stanice.
 *
 * Bezpečnost: id stanice z požadavku se jen porovná s whitelistem ze stations.json — do cest na
 * disku nikdy nejde text z požadavku, vždy jen `libraryDir` / `dataDir` z konfigurace.
 */

/** Paleta značky Miss Radio: rádiová červená, jantarový doplněk a teplá skoro-černá. */
export const BRAND = {
  accent: "#e5202e",
  accentSoft: "#ff7a7f",
  accent2: "#ffb547",
  bg: "#0d0b0b",
  bgMid: "#161212",
  bgPanel: "#201919",
  bgElevated: "#2a2121",
  /** Slogan stanice (podtitul v hlavičce, tickeru, PWA i v Icecastu). */
  tagline: "Hraje, co si přeješ",
} as const;

export const LEGACY_STATION_ID = "miss";
export const STATION_COOKIE = "station";
export const STATION_HEADER = "x-station";
export const STATION_ID_RE = /^[a-z0-9-]{1,24}$/;
/** Id stanice nesmí splynout s existující adresou webu (`/<id>/player` = přehrávač stanice). */
export const RESERVED_STATION_IDS: ReadonlySet<string> = new Set([
  "api", "dev", "embed", "player", "privacy", "studio", "terms", "brand", "icons", "fivem",
]);

/** Adresa `/<stanice>/zbytek` → `{ id, rest }` (jen víc stanic a platné id); jinak null. `/barz` → rest `/`. */
export function stationFromPath(pathname: string): { id: string; rest: string } | null {
  const m = /^\/([a-z0-9-]{1,24})(\/.*)?$/.exec(pathname);
  if (!m || RESERVED_STATION_IDS.has(m[1]!) || !isValidStationId(m[1])) return null;
  return { id: m[1]!, rest: m[2] || "/" };
}
const DEFAULT_STREAM_PORT = 8788;

export type StationColors = {
  accent: string;
  accentSoft: string;
  accent2: string;
  bg: string;
  bgMid: string;
  bgPanel: string;
  bgElevated: string;
};

/** Výchozí AI moderátor stanice (nasadí se, dokud studio nemá vlastní seznam). */
export type StationDjHost = {
  name: string;
  voiceId?: string;
  gender?: "m" | "f" | "x";
  from?: string;
  to?: string;
  days?: number[];
  nickname?: string;
  bio?: string;
  traits?: string;
  quirks?: string[];
};

/** Volitelné přepsání AI moderátorů pro stanici (stations.json → `dj`). */
export type StationDj = {
  hosts?: StationDjHost[];
  /** Styl řeči moderátorů (doplní se do systémového promptu). */
  style?: string;
  /** Žánrová pravidla — o čem mluvit, co hraje. */
  genreRules?: string;
  /** Krátké hlášky stanice (úvod, přechody) — značka, smí být anglicky. */
  imaging?: string[];
  /** Pojmenování relací podle denní doby (jen do promptu jako kontext). */
  shows?: { name: string; from?: string; to?: string }[];
};

/**
 * Žánrový filtr stanice nad sdílenou knihovnou (stations.json → `genres`).
 * Klíčová slova se porovnávají s žánry skladby po celých slovech, bez diakritiky (station-filter.ts).
 *   include          — hraje jen skladby, jejichž žánr obsahuje některé slovo (prázdné = vše),
 *   exclude          — skladby s takovým žánrem nehraje,
 *   includeUntagged  — skladby bez zjištěného žánru (výchozí: true, když není `include`).
 */
export type StationGenreFilter = {
  include?: string[];
  exclude?: string[];
  includeUntagged?: boolean;
};

export type Station = {
  id: string;
  name: string;
  tagline: string;
  /** Zkrácený název (PWA short_name); výchozí = name. */
  shortName: string;
  /** Delší popisek pro meta / OG / PWA; výchozí = tagline. */
  description: string;
  logoUrl: string;
  /** Volitelný nápis (SVG) místo textového názvu v hlavičce. */
  wordmarkUrl?: string;
  genre: string;
  /** Hraje jen ručně přiřazené skladby (info.json `stations`), nikdy automaticky podle žánru (tematické stanice). */
  manualOnly?: boolean;
  isDefault: boolean;
  colors: StationColors;
  /**
   * Relativní cesta (k cwd) ke knihovně. Sdílená knihovna (`library: "shared"`, výchozí) = knihovna
   * výchozí stanice (`downloads/`); stará podoba `libraryDir` = vlastní knihovna stanice.
   */
  libraryDirRel: string;
  /** Stanice hraje ze sdílené knihovny (výchozí stanice vždy). */
  sharedLibrary: boolean;
  /** Žánrový filtr nad knihovnou; chybí = stanice hraje vše. */
  genres?: StationGenreFilter;
  /** Relativní cesta (k cwd) ke stavovým souborům. */
  dataDirRel: string;
  streamPort: number;
  dj?: StationDj;
};

/** Veřejný popis stanice pro přepínač (bez cest a portů). */
export type PublicStation = {
  id: string;
  name: string;
  tagline: string;
  logoUrl: string;
  genre: string;
  accent: string;
  current: boolean;
};

const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const URL_PATH_RE = /^\/[A-Za-z0-9/_.-]{1,200}$/;

function cleanText(v: unknown, max: number, fallback = ""): string {
  if (typeof v !== "string") return fallback;
  const t = v.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return t || fallback;
}

function cleanColor(v: unknown, fallback: string): string {
  return typeof v === "string" && HEX_RE.test(v.trim()) ? v.trim() : fallback;
}

/**
 * Cesta z konfigurace: jen relativní, bez `..`, bez disku / absolutního začátku.
 * Vrací normalizovaný tvar s `/`, nebo null (stanice se pak odmítne).
 */
export function safeRelDir(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const raw = v.trim().replace(/\\/g, "/");
  if (!raw || raw.length > 200) return null;
  if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw) || raw.includes("\0")) return null;
  const segs = raw.split("/").filter((s) => s && s !== ".");
  if (!segs.length || segs.some((s) => s === ".." || !/^[A-Za-z0-9_.-]+$/.test(s))) return null;
  return segs.join("/");
}

function envKey(id: string): string {
  return id.toUpperCase().replace(/-/g, "_");
}

function parsePort(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v.trim()) : typeof v === "number" ? v : NaN;
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

function legacyPort(): number {
  return parsePort(process.env.RADIO_STREAM_PORT ?? "") ?? DEFAULT_STREAM_PORT;
}

function legacyColors(): StationColors {
  return {
    accent: BRAND.accent,
    accentSoft: BRAND.accentSoft,
    accent2: BRAND.accent2,
    bg: BRAND.bg,
    bgMid: BRAND.bgMid,
    bgPanel: BRAND.bgPanel,
    bgElevated: BRAND.bgElevated,
  };
}

/** Jediná stanice přesně jako před víc stanicemi (env STATION_NAME / STATION_LOGO_URL, BRAND). */
function legacyStation(id = LEGACY_STATION_ID): Station {
  return {
    id,
    name: process.env.STATION_NAME ?? "Miss Radio",
    tagline: BRAND.tagline,
    shortName: process.env.STATION_NAME ?? "Miss Radio",
    description: BRAND.tagline,
    logoUrl: process.env.STATION_LOGO_URL ?? "/brand/logo.svg",
    genre: "",
    isDefault: true,
    colors: legacyColors(),
    libraryDirRel: "downloads",
    sharedLibrary: true,
    dataDirRel: "downloads",
    streamPort: legacyPort(),
  };
}

function cleanKeywords(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = [...new Set(v.map((k) => cleanText(k, 40).toLowerCase()).filter(Boolean))].slice(0, 64);
  return out.length ? out : undefined;
}

/** `genres` ze stations.json → filtr (neplatné položky se zahodí; nic platného = bez filtru). */
export function parseGenreFilter(v: unknown): StationGenreFilter | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const r = v as Record<string, unknown>;
  const include = cleanKeywords(r.include);
  const exclude = cleanKeywords(r.exclude);
  const includeUntagged = typeof r.includeUntagged === "boolean" ? r.includeUntagged : undefined;
  if (!include && !exclude && includeUntagged === undefined) return undefined;
  return {
    ...(include ? { include } : {}),
    ...(exclude ? { exclude } : {}),
    ...(includeUntagged !== undefined ? { includeUntagged } : {}),
  };
}

function parseDj(v: unknown): StationDj | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  const hosts: StationDjHost[] = [];
  if (Array.isArray(r.hosts)) {
    for (const h of r.hosts.slice(0, 8)) {
      if (!h || typeof h !== "object") continue;
      const o = h as Record<string, unknown>;
      const name = cleanText(o.name, 40);
      if (!name) continue;
      hosts.push({
        name,
        voiceId: typeof o.voiceId === "string" && /^[A-Za-z0-9]{8,64}$/.test(o.voiceId) ? o.voiceId : undefined,
        gender: o.gender === "m" || o.gender === "f" || o.gender === "x" ? o.gender : undefined,
        from: typeof o.from === "string" && /^\d{2}:\d{2}$/.test(o.from) ? o.from : undefined,
        to: typeof o.to === "string" && /^\d{2}:\d{2}$/.test(o.to) ? o.to : undefined,
        days: Array.isArray(o.days) ? o.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : undefined,
        nickname: cleanText(o.nickname, 40) || undefined,
        bio: cleanText(o.bio, 300) || undefined,
        traits: cleanText(o.traits, 120) || undefined,
        quirks: Array.isArray(o.quirks) ? o.quirks.map((q) => cleanText(q, 80)).filter(Boolean).slice(0, 5) : undefined,
      });
    }
  }
  const style = typeof r.style === "string" ? r.style.trim().slice(0, 1500) : "";
  const genreRules = typeof r.genreRules === "string" ? r.genreRules.trim().slice(0, 1500) : "";
  const imaging = Array.isArray(r.imaging) ? r.imaging.map((q) => cleanText(q, 120)).filter(Boolean).slice(0, 12) : [];
  const shows: { name: string; from?: string; to?: string }[] = [];
  if (Array.isArray(r.shows)) {
    for (const sh of r.shows.slice(0, 8)) {
      const o = (sh ?? {}) as Record<string, unknown>;
      const name = cleanText(o.name, 40);
      if (!name) continue;
      shows.push({
        name,
        from: typeof o.from === "string" && /^\d{2}:\d{2}$/.test(o.from) ? o.from : undefined,
        to: typeof o.to === "string" && /^\d{2}:\d{2}$/.test(o.to) ? o.to : undefined,
      });
    }
  }
  if (!hosts.length && !style && !genreRules && !imaging.length && !shows.length) return undefined;
  return {
    hosts: hosts.length ? hosts : undefined,
    style: style || undefined,
    genreRules: genreRules || undefined,
    imaging: imaging.length ? imaging : undefined,
    shows: shows.length ? shows : undefined,
  };
}

type Registry = { stations: Station[]; byId: Map<string, Station>; def: Station; multi: boolean };

let registry: Registry | null = null;

function stationsFile(): string {
  const explicit = process.env.STATIONS_FILE?.trim();
  if (explicit) return path.isAbsolute(explicit) ? explicit : path.join(process.cwd(), explicit);
  return path.join(process.cwd(), "config", "stations.json");
}

function single(st: Station): Registry {
  return { stations: [st], byId: new Map([[st.id, st]]), def: st, multi: false };
}

function loadRegistry(): Registry {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(stationsFile(), "utf8"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") console.error(`[stations] ${stationsFile()} nejde načíst — jedna stanice (${err instanceof Error ? err.message : err})`);
    return single(legacyStation());
  }
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as { stations?: unknown })?.stations) ? (raw as { stations: unknown[] }).stations : null;
  if (!list || list.length < 2) {
    // Jedna stanice = chování jako dřív (env + BRAND); id z konfigurace, když je platné.
    const id = (list?.[0] as { id?: unknown } | undefined)?.id;
    return single(legacyStation(typeof id === "string" && STATION_ID_RE.test(id) ? id : LEGACY_STATION_ID));
  }

  const explicitDefault = list.findIndex((s) => (s as { default?: unknown })?.default === true);
  const defIndex = explicitDefault >= 0 ? explicitDefault : 0;
  const stations: Station[] = [];
  const usedPorts = new Set<number>();
  const usedDirs = new Set<string>();
  const ids = new Set<string>();

  // Výchozí stanice první (port a cesty mají přednost, ostatní nesmí kolidovat).
  const order = [defIndex, ...list.map((_, i) => i).filter((i) => i !== defIndex)];
  for (const i of order) {
    const s = list[i] as Record<string, unknown> | null;
    const isDefault = i === defIndex;
    const id = typeof s?.id === "string" ? s.id.trim() : "";
    if (!s || !STATION_ID_RE.test(id) || RESERVED_STATION_IDS.has(id) || ids.has(id)) {
      console.error(`[stations] stanice #${i + 1}: neplatné nebo duplicitní id — přeskakuji`);
      if (isDefault) return single(legacyStation());
      continue;
    }
    // Knihovna: `library: "shared"` (nebo nic) = sdílená knihovna výchozí stanice; stará podoba
    // `libraryDir` (bez `library: "shared"`) = vlastní knihovna jako dřív. Výchozí stanice
    // sdílenou knihovnu definuje (její libraryDir, výchozí `downloads`).
    const sharedLibrary = isDefault || s.library === "shared" || (s.library === undefined && s.libraryDir === undefined);
    if (!isDefault && !sharedLibrary && s.libraryDir === undefined) {
      console.error(`[stations] ${id}: neznámá hodnota library (jen "shared", nebo libraryDir) — přeskakuji`);
      continue;
    }
    const sharedRoot = stations.find((x) => x.isDefault)?.libraryDirRel ?? "downloads";
    const libraryDirRel = isDefault
      ? safeRelDir(s.libraryDir ?? "downloads")
      : sharedLibrary
        ? sharedRoot
        : safeRelDir(s.libraryDir);
    // Stav stanice: dataDir; sdílená knihovna bez dataDir → stations/<id>/data (id je z whitelistu regexu).
    const dataDirRel = safeRelDir(
      s.dataDir ?? (isDefault ? s.libraryDir ?? "downloads" : sharedLibrary ? `stations/${id}/data` : s.libraryDir),
    );
    if (!libraryDirRel || !dataDirRel) {
      console.error(`[stations] ${id}: neplatná libraryDir / dataDir (jen relativní cesta bez „..“) — přeskakuji`);
      if (isDefault) return single(legacyStation());
      continue;
    }
    if (!isDefault && ((!sharedLibrary && usedDirs.has(libraryDirRel)) || usedDirs.has(dataDirRel))) {
      console.error(`[stations] ${id}: libraryDir / dataDir koliduje s jinou stanicí — přeskakuji`);
      continue;
    }
    // Výchozí stanice: RADIO_STREAM_PORT jako dřív; ostatní RADIO_STREAM_PORT_<ID> nebo streamPort.
    const port = isDefault
      ? parsePort(process.env.RADIO_STREAM_PORT ?? "") ?? parsePort(s.streamPort) ?? DEFAULT_STREAM_PORT
      : parsePort(process.env[`RADIO_STREAM_PORT_${envKey(id)}`] ?? "") ?? parsePort(s.streamPort);
    if (port == null || usedPorts.has(port)) {
      console.error(`[stations] ${id}: chybí streamPort nebo koliduje s jinou stanicí — přeskakuji`);
      if (isDefault) return single(legacyStation());
      continue;
    }
    const c = (s.colors ?? {}) as Record<string, unknown>;
    const base = legacyColors();
    const logo = typeof s.logoUrl === "string" && URL_PATH_RE.test(s.logoUrl) && !s.logoUrl.includes("..") ? s.logoUrl : "/brand/logo.svg";
    const station: Station = {
      id,
      name: isDefault ? process.env.STATION_NAME ?? cleanText(s.name, 60, "Miss Radio") : cleanText(s.name, 60, id),
      tagline: cleanText(s.tagline, 120, isDefault ? BRAND.tagline : ""),
      shortName: cleanText(s.shortName, 24) || (isDefault ? process.env.STATION_NAME ?? cleanText(s.name, 60, "Miss Radio") : cleanText(s.name, 60, id)),
      description: cleanText(s.description, 300) || cleanText(s.tagline, 120, isDefault ? BRAND.tagline : ""),
      wordmarkUrl: typeof s.wordmarkUrl === "string" && URL_PATH_RE.test(s.wordmarkUrl) && !s.wordmarkUrl.includes("..") ? s.wordmarkUrl : undefined,
      logoUrl: isDefault ? process.env.STATION_LOGO_URL ?? logo : logo,
      genre: cleanText(s.genre, 60),
      isDefault,
      colors: {
        accent: cleanColor(c.accent, base.accent),
        accentSoft: cleanColor(c.accentSoft, base.accentSoft),
        accent2: cleanColor(c.accent2, base.accent2),
        bg: cleanColor(c.bg, base.bg),
        bgMid: cleanColor(c.bgMid, base.bgMid),
        bgPanel: cleanColor(c.bgPanel, base.bgPanel),
        bgElevated: cleanColor(c.bgElevated, isDefault ? base.bgElevated : cleanColor(c.bgPanel, base.bgElevated)),
      },
      libraryDirRel,
      sharedLibrary,
      genres: parseGenreFilter(s.genres),
      manualOnly: s.manualOnly === true,
      dataDirRel,
      streamPort: port,
      dj: parseDj(s.dj),
    };
    ids.add(id);
    usedPorts.add(port);
    usedDirs.add(libraryDirRel);
    usedDirs.add(dataDirRel);
    stations.push(station);
  }
  if (stations.length < 2) return single(legacyStation(stations[0]?.id ?? LEGACY_STATION_ID));
  // Pořadí v přepínači = pořadí v souboru.
  const pos = new Map(list.map((s, i) => [(s as { id?: string })?.id, i]));
  stations.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
  return { stations, byId: new Map(stations.map((s) => [s.id, s])), def: stations.find((s) => s.isDefault)!, multi: true };
}

function reg(): Registry {
  registry ??= loadRegistry();
  return registry;
}

/** Jen pro testy: znovu načíst stations.json (po změně env STATIONS_FILE). */
export function reloadStations(): void {
  registry = null;
}

export function listStations(): Station[] {
  return reg().stations;
}

/** Víc stanic = zapnutý přepínač (beta: config/stations.json s >1 stanicí). */
export function isMultiStation(): boolean {
  return reg().multi;
}

export function isValidStationId(id: unknown): id is string {
  return typeof id === "string" && STATION_ID_RE.test(id) && reg().byId.has(id);
}

/** Stanice podle id — jen z whitelistu; cokoli jiného (i `../x`) → null. */
export function getStation(id: unknown): Station | null {
  if (typeof id !== "string" || !STATION_ID_RE.test(id)) return null;
  return reg().byId.get(id) ?? null;
}

export function defaultStation(): Station {
  return reg().def;
}

export function isDefaultStation(id: string = currentStationId()): boolean {
  return id === reg().def.id;
}

/**
 * Cesty stanice na disku (absolutní). Pro výchozí stanici = původní `downloads/`.
 * Stanice se sdílenou knihovnou má `libraryDir` = knihovna výchozí stanice, `dataDir` vlastní.
 */
export function stationPaths(id: string): { libraryDir: string; dataDir: string } {
  const st = getStation(id);
  if (!st) throw new Error("Neznámá stanice.");
  const root = process.cwd();
  return {
    libraryDir: path.join(root, ...st.libraryDirRel.split("/")),
    dataDir: path.join(root, ...st.dataDirRel.split("/")),
  };
}

/** Sdílená data (studio session, login limity, FiveM stav) — vždy složka výchozí stanice. */
export function sharedDataDir(): string {
  return stationPaths(reg().def.id).dataDir;
}

// ───────── kontext požadavku ─────────

const als = new AsyncLocalStorage<string>();

export function runWithStation<T>(id: string, fn: () => T): T {
  return als.run(isValidStationId(id) ? id : reg().def.id, fn);
}

/** Aktuální stanice: kontext požadavku → env STATION_ID (broadcaster) → výchozí. */
export function currentStationId(): string {
  const scoped = als.getStore();
  if (scoped && reg().byId.has(scoped)) return scoped;
  const env = process.env.STATION_ID?.trim();
  if (env && isValidStationId(env)) return env;
  return reg().def.id;
}

export function currentStation(): Station {
  return reg().byId.get(currentStationId()) ?? reg().def;
}

function cookieValue(header: string | null | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

type RequestLike = { url: string; headers: { get(name: string): string | null } };

/**
 * Stanice požadavku: `?station=` > hlavička `x-station` > cookie `station` > výchozí.
 * Každý zdroj platí, jen když je to platné id ze stations.json; jinak se jde na další.
 */
export function resolveStationId(request: RequestLike): string {
  const r = reg();
  if (!r.multi) return r.def.id;
  let query: string | null = null;
  try {
    query = new URL(request.url, "http://localhost").searchParams.get("station");
  } catch {
    query = null;
  }
  for (const candidate of [query, request.headers.get(STATION_HEADER), cookieValue(request.headers.get("cookie"), STATION_COOKIE)]) {
    const v = candidate?.trim().toLowerCase();
    if (v && isValidStationId(v)) return v;
  }
  return r.def.id;
}

/** Má požadavek výslovně zvolenou stanici (`?station=` nebo hlavičku `x-station`), ne jen cookie? */
export function hasExplicitStation(request: RequestLike): boolean {
  if (!reg().multi) return false;
  let q: string | null = null;
  try {
    q = new URL(request.url, "http://localhost").searchParams.get("station");
  } catch {
    q = null;
  }
  return [q, request.headers.get(STATION_HEADER)].some((c) => {
    const v = c?.trim().toLowerCase();
    return !!v && isValidStationId(v);
  });
}

/**
 * Hodnota `Vary` pro veřejné cacheované odpovědi závislé na stanici: při víc stanicích se stanice
 * bere z cookie / hlavičky (query je v klíči cache vždy), takže sdílená cache nesmí odpověď míchat.
 * `base` = další hlavičky, které route varuje už teď.
 */
export function stationVary(base = ""): string {
  const parts = base.split(",").map((s) => s.trim()).filter(Boolean);
  if (reg().multi) {
    for (const h of ["Cookie", "X-Station"]) {
      if (!parts.some((p) => p.toLowerCase() === h.toLowerCase())) parts.push(h);
    }
  }
  return parts.join(", ");
}

/**
 * Obal route handleru: celý handler (i práce na pozadí, kterou spustí) běží v kontextu stanice
 * z požadavku — `brokerFetch`, `getDownloadsDir()`, `getDataDir()` pak míří na tu stanici.
 */
export function withStation<F extends (...args: never[]) => unknown>(handler: F): F {
  const wrapped = (...args: Parameters<F>) => {
    const req = args[0] as unknown;
    const id = req && typeof (req as RequestLike).url === "string" && typeof (req as RequestLike).headers?.get === "function"
      ? resolveStationId(req as RequestLike)
      : reg().def.id;
    return runWithStation(id, () => handler(...args));
  };
  return wrapped as unknown as F;
}

export function publicStations(currentId: string = currentStationId()): PublicStation[] {
  return listStations().map((s) => ({
    id: s.id,
    name: s.name,
    tagline: s.tagline,
    logoUrl: s.logoUrl,
    genre: s.genre,
    accent: s.colors.accent,
    current: s.id === currentId,
  }));
}

/** Port broadcasteru stanice (stream, API, mikrofon). */
export function stationStreamPort(id: string = currentStationId()): number {
  return (getStation(id) ?? reg().def).streamPort;
}

/** Adresa brokeru (broadcasteru) stanice. Výchozí stanice: RADIO_BROKER_URL jako dřív. */
export function stationBrokerUrl(id: string = currentStationId()): string {
  const st = getStation(id) ?? reg().def;
  if (st.isDefault) return process.env.RADIO_BROKER_URL ?? `http://127.0.0.1:${st.streamPort}`;
  return process.env[`RADIO_BROKER_URL_${envKey(st.id)}`]?.trim() || `http://127.0.0.1:${st.streamPort}`;
}

/** Env proměnná s přívlastkem stanice (`X_BARZ`) — pro výchozí stanici jen `X`. */
export function stationEnv(name: string, id: string = currentStationId()): string | undefined {
  const st = getStation(id) ?? reg().def;
  if (st.isDefault) return process.env[name];
  return process.env[`${name}_${envKey(st.id)}`];
}

/** Cookie stanice: celý web, rok, Lax; ne HttpOnly (přepínač ji smí číst). Secure jako cookie studia. */
export function stationCookieOptions() {
  return {
    path: "/",
    sameSite: "lax" as const,
    maxAge: 365 * 24 * 3600,
    httpOnly: false,
    secure: process.env.NODE_ENV === "production",
  };
}
