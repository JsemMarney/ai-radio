import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { sharedDataDir } from "@/lib/stations";

/**
 * Stav herního světa FiveM pro AI moderátory světa „fivem“: poslední počasí, herní čas,
 * počet hráčů a fronta událostí z města. Hlášení přijímá web (POST /api/radio/fivem/report),
 * vstupy AI píše broadcaster — oba procesy sdílí soubor downloads/fivem-state.json.
 *
 * Souběh: zápis je atomický (tmp + rename) a chráněný zámkovým souborem (.lock, mezi procesy)
 * i frontou v rámci procesu. Čtení jde vždy ze souboru, jen s krátkou cache (2 s).
 * Nic tu není ze skutečného světa ani o konkrétních hráčích — jen počty a texty událostí.
 */

/** Limity smlouvy s FiveM resource (drž v souladu s fivem/miss-radio/README.md). */
export const FIVEM_LIMITS = {
  /** Max znaků jednoho textu (událost, popisek počasí, název serveru). */
  text: 160,
  /** Max událostí v jednom požadavku. */
  eventsPerRequest: 20,
  /** Max uložených událostí. */
  storedEvents: 200,
  /** Události starší se zahazují. */
  eventMaxAgeMs: 6 * 3600_000,
  /** Stejná událost (stejný text) do té doby = duplikát. */
  dedupeMs: 10 * 60_000,
  /** Počasí / čas / hráči starší = neaktuální. */
  freshMs: 15 * 60_000,
  /** Max hráčů (sv_maxclients má strop 2048). */
  players: 2048,
  /** Max délka „kind“ (druh události). */
  kind: 32,
} as const;

export type FivemEventSource = "game" | "manual";

export type FivemEvent = {
  id: string;
  text: string;
  kind: string | null;
  /** Kdy přišla (ms). */
  at: number;
  source: FivemEventSource;
  /** Už zazněla do éteru. */
  said: boolean;
  saidAt?: number;
};

type FivemStateFile = {
  v: 1;
  serverName: string | null;
  weather: { type: string; label: string | null; temperatureC: number | null; at: number } | null;
  clock: { h: number; m: number; at: number } | null;
  players: { online: number; max: number | null; at: number } | null;
  /** Poslední přijaté hlášení ze hry (ms). */
  lastReportAt: number | null;
  events: FivemEvent[];
};

/** Ověřené a očištěné hlášení ze hry (výsledek parseFivemReport). */
export type FivemReport = {
  serverName?: string;
  weather?: { type: string; label: string | null; temperatureC: number | null };
  clock?: { h: number; m: number };
  players?: { online: number; max: number | null };
  events: { text: string; kind: string | null }[];
};

export type FivemSnapshot = {
  serverName: string | null;
  lastReportAt: number | null;
  weather: {
    type: string;
    /** Česky podle slovníčku (nebo popisek ze hry, když typ neznáme). */
    label: string;
    temperatureC: number | null;
    at: number;
    fresh: boolean;
  } | null;
  clock: { h: number; m: number; at: number; fresh: boolean } | null;
  players: { online: number; max: number | null; at: number; fresh: boolean } | null;
  /** Události, které ještě nezazněly (nejstarší první). */
  newEvents: FivemEvent[];
  /** Posledních pár událostí (i odvysílaných), nejnovější první — pro studio. */
  recentEvents: FivemEvent[];
};

// ───────── sanitizace a validace ─────────

/**
 * Text ze hry: bez [] {} <> (tagy hlasu / šablony / HTML), bez řídicích a neviditelných
 * znaků, jeden řádek, nejvýš `max` znaků (po celých znacích, ne bajtech).
 */
export function sanitizeFivemText(input: unknown, max: number = FIVEM_LIMITS.text): string {
  if (typeof input !== "string") return "";
  const one = input
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
    .replace(/[[\]{}<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...one];
  return chars.length > max ? chars.slice(0, max).join("").trim() : one;
}

function sanitizeKind(input: unknown): string | null {
  const k = sanitizeFivemText(input, FIVEM_LIMITS.kind).toLowerCase();
  return /^[a-z0-9_-]+$/.test(k) ? k : null;
}

/** Typ počasí GTA („RAIN“, „EXTRASUNNY“) — jen písmena a podtržítko. */
function sanitizeWeatherType(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const t = input.trim().toUpperCase();
  return /^[A-Z][A-Z_]{1,23}$/.test(t) ? t : null;
}

const isInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);

/** Ověří JSON hlášení podle smlouvy v:1. Neznámá pole ignoruje, špatná vrací jako chybu. */
export function parseFivemReport(input: unknown): { ok: true; report: FivemReport } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return { ok: false, error: "Tělo musí být JSON objekt." };
  const r = input as Record<string, unknown>;
  if (r.v !== 1) return { ok: false, error: "Nepodporovaná verze (čekám v: 1)." };
  const out: FivemReport = { events: [] };

  if (r.serverName !== undefined) {
    if (typeof r.serverName !== "string") return { ok: false, error: "serverName musí být text." };
    const s = sanitizeFivemText(r.serverName, 80);
    if (s) out.serverName = s;
  }

  if (r.weather !== undefined && r.weather !== null) {
    const w = r.weather as Record<string, unknown>;
    if (typeof w !== "object" || Array.isArray(w)) return { ok: false, error: "weather musí být objekt." };
    const type = sanitizeWeatherType(w.type);
    if (!type) return { ok: false, error: "weather.type chybí nebo není typ počasí (např. RAIN)." };
    let temperatureC: number | null = null;
    if (w.temperatureC !== undefined && w.temperatureC !== null) {
      if (typeof w.temperatureC !== "number" || !Number.isFinite(w.temperatureC) || w.temperatureC < -60 || w.temperatureC > 60)
        return { ok: false, error: "weather.temperatureC musí být číslo -60 až 60." };
      temperatureC = Math.round(w.temperatureC);
    }
    if (w.label !== undefined && typeof w.label !== "string") return { ok: false, error: "weather.label musí být text." };
    out.weather = { type, label: sanitizeFivemText(w.label, 60) || null, temperatureC };
  }

  if (r.clock !== undefined && r.clock !== null) {
    const c = r.clock as Record<string, unknown>;
    if (typeof c !== "object" || !isInt(c.h) || !isInt(c.m) || c.h < 0 || c.h > 23 || c.m < 0 || c.m > 59)
      return { ok: false, error: "clock musí být {h: 0–23, m: 0–59} (celá čísla)." };
    out.clock = { h: c.h, m: c.m };
  }

  if (r.players !== undefined && r.players !== null) {
    const p = r.players as Record<string, unknown>;
    if (typeof p !== "object" || !isInt(p.online) || p.online < 0 || p.online > FIVEM_LIMITS.players)
      return { ok: false, error: `players.online musí být celé číslo 0–${FIVEM_LIMITS.players}.` };
    let max: number | null = null;
    if (p.max !== undefined && p.max !== null) {
      if (!isInt(p.max) || p.max < 1 || p.max > FIVEM_LIMITS.players)
        return { ok: false, error: `players.max musí být celé číslo 1–${FIVEM_LIMITS.players}.` };
      max = p.max;
    }
    out.players = { online: max !== null ? Math.min(p.online, max) : p.online, max };
  }

  if (r.events !== undefined && r.events !== null) {
    if (!Array.isArray(r.events)) return { ok: false, error: "events musí být pole." };
    if (r.events.length > FIVEM_LIMITS.eventsPerRequest)
      return { ok: false, error: `Nejvýš ${FIVEM_LIMITS.eventsPerRequest} událostí v jednom hlášení.` };
    for (const e of r.events) {
      if (!e || typeof e !== "object") return { ok: false, error: "Událost musí být objekt {text, kind?}." };
      const ev = e as Record<string, unknown>;
      if (typeof ev.text !== "string") return { ok: false, error: "Událost potřebuje text." };
      const text = sanitizeFivemText(ev.text);
      if (text) out.events.push({ text, kind: sanitizeKind(ev.kind) });
    }
  }
  return { ok: true, report: out };
}

// ───────── počasí a slovníček ─────────

/** Typy počasí GTA V → česky (jak to řekne moderátor). */
export const FIVEM_WEATHER_CZ: Record<string, string> = {
  EXTRASUNNY: "úplně jasno, slunečno",
  CLEAR: "jasno",
  NEUTRAL: "zataženo",
  CLOUDS: "zataženo",
  OVERCAST: "zataženo",
  CLEARING: "po dešti se vyjasňuje",
  RAIN: "déšť",
  RAIN_HALLOWEEN: "déšť",
  THUNDER: "bouřka",
  FOGGY: "mlha",
  SMOG: "smog",
  SNOW: "sníh",
  SNOWLIGHT: "slabé sněžení",
  SNOW_HALLOWEEN: "sníh",
  XMAS: "sníh (vánočně zasněženo)",
  BLIZZARD: "chumelenice",
  HALLOWEEN: "temno a mlha",
};

export function fivemWeatherLabel(type: string, label?: string | null): string {
  return FIVEM_WEATHER_CZ[type.toUpperCase()] ?? (label?.trim() || type.toLowerCase().replace(/_/g, " "));
}

/** Je počasí „událost“ (déšť, bouřka, sníh…) — hodí se pro automatické události. */
export function isNotableWeather(type: string): boolean {
  return /RAIN|THUNDER|SNOW|BLIZZARD|XMAS|FOGGY/.test(type.toUpperCase());
}

// ───────── soubor ─────────

function stateFile(): string {
  // Sdílený herní svět pro všechny stanice — složka výchozí stanice (downloads/).
  return path.join(sharedDataDir(), "fivem-state.json");
}

const EMPTY = (): FivemStateFile => ({
  v: 1,
  serverName: null,
  weather: null,
  clock: null,
  players: null,
  lastReportAt: null,
  events: [],
});

/** Data ze souboru jsou taky nedůvěryhodná (ručně upravený soubor) — projít znovu. */
function normalizeState(raw: unknown): FivemStateFile {
  const s = EMPTY();
  if (!raw || typeof raw !== "object") return s;
  const r = raw as Partial<FivemStateFile>;
  const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : null);
  s.serverName = typeof r.serverName === "string" ? sanitizeFivemText(r.serverName, 80) || null : null;
  if (r.weather && typeof r.weather === "object") {
    const type = sanitizeWeatherType(r.weather.type);
    const at = num(r.weather.at);
    if (type && at)
      s.weather = {
        type,
        label: sanitizeFivemText(r.weather.label, 60) || null,
        temperatureC: num(r.weather.temperatureC),
        at,
      };
  }
  if (r.clock && isInt(r.clock.h) && isInt(r.clock.m) && num(r.clock.at))
    s.clock = { h: r.clock.h % 24, m: r.clock.m % 60, at: r.clock.at };
  if (r.players && isInt(r.players.online) && num(r.players.at))
    s.players = { online: r.players.online, max: isInt(r.players.max) ? r.players.max : null, at: r.players.at };
  s.lastReportAt = num(r.lastReportAt);
  if (Array.isArray(r.events)) {
    for (const e of r.events) {
      if (!e || typeof e !== "object") continue;
      const text = sanitizeFivemText(e.text);
      const at = num(e.at);
      if (!text || !at || typeof e.id !== "string") continue;
      s.events.push({
        id: e.id.slice(0, 64),
        text,
        kind: sanitizeKind(e.kind),
        at,
        source: e.source === "manual" ? "manual" : "game",
        said: e.said === true,
        ...(num(e.saidAt) ? { saidAt: e.saidAt } : {}),
      });
    }
  }
  return s;
}

const CACHE_MS = 2000;
let cache: { file: string; at: number; state: FivemStateFile } | null = null;

async function readState(fresh = false): Promise<FivemStateFile> {
  const file = stateFile();
  if (!fresh && cache && cache.file === file && Date.now() - cache.at < CACHE_MS) return cache.state;
  let state: FivemStateFile;
  try {
    state = normalizeState(JSON.parse(await readFile(file, "utf8")));
  } catch {
    // chybí nebo je poškozený — začít načisto
    state = EMPTY();
  }
  cache = { file, at: Date.now(), state };
  return state;
}

async function writeState(state: FivemStateFile): Promise<void> {
  const file = stateFile();
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, file);
      break;
    } catch (err) {
      // Windows: cíl může mít chvilku otevřený jiný proces (čtení) → zkusit znovu.
      if (attempt >= 5) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
  cache = { file, at: Date.now(), state };
}

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;

/** Zámek mezi procesy (web × broadcaster): soubor .lock vytvořený s „wx“. */
async function acquireFileLock(file: string): Promise<() => Promise<void>> {
  const lock = `${file}.lock`;
  await mkdir(path.dirname(lock), { recursive: true });
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const h = await open(lock, "wx");
      await h.writeFile(String(process.pid)).catch(() => {});
      await h.close();
      return () => unlink(lock).catch(() => {});
    } catch {
      const st = await stat(lock).catch(() => null);
      if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        await unlink(lock).catch(() => {});
        continue;
      }
      // Radši zapsat bez zámku než viset (ztratí se nanejvýš jedno současné hlášení).
      if (Date.now() > until) return async () => {};
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

let chain: Promise<unknown> = Promise.resolve();

/** Čti-uprav-zapiš pod zámkem; čte vždy čerstvě ze souboru. */
async function mutate<T>(fn: (s: FivemStateFile, now: number) => T): Promise<T> {
  const job = chain.then(async () => {
    const release = await acquireFileLock(stateFile());
    try {
      const s = await readState(true);
      const now = Date.now();
      const result = fn(s, now);
      prune(s, now);
      await writeState(s);
      return result;
    } finally {
      await release();
    }
  });
  chain = job.catch(() => {});
  return job;
}

const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function prune(s: FivemStateFile, now: number): void {
  s.events = s.events
    .filter((e) => now - e.at < FIVEM_LIMITS.eventMaxAgeMs)
    .sort((a, b) => a.at - b.at)
    .slice(-FIVEM_LIMITS.storedEvents);
}

/** Přidá události (deduplikace: stejný text do 10 min). Vrací počet skutečně přidaných. */
function pushEvents(
  s: FivemStateFile,
  now: number,
  events: { text: string; kind: string | null }[],
  source: FivemEventSource,
): number {
  let added = 0;
  for (const e of events) {
    const key = fold(e.text);
    if (!key) continue;
    if (s.events.some((x) => fold(x.text) === key && now - x.at < FIVEM_LIMITS.dedupeMs)) continue;
    s.events.push({ id: randomUUID(), text: e.text, kind: e.kind, at: now, source, said: false });
    added++;
  }
  return added;
}

// ───────── veřejné API ─────────

/** Uloží ověřené hlášení ze hry. */
export async function applyFivemReport(report: FivemReport): Promise<{ added: number }> {
  return mutate((s, now) => {
    s.lastReportAt = now;
    if (report.serverName) s.serverName = report.serverName;
    if (report.weather) s.weather = { ...report.weather, at: now };
    if (report.clock) s.clock = { ...report.clock, at: now };
    if (report.players) s.players = { ...report.players, at: now };
    return { added: pushEvents(s, now, report.events, "game") };
  });
}

/** Ruční události ze studia (jedna na řádek). */
export async function addManualEvents(texts: unknown[]): Promise<{ added: number }> {
  const events = texts
    .map((t) => sanitizeFivemText(t))
    .filter(Boolean)
    .slice(0, FIVEM_LIMITS.eventsPerRequest)
    .map((text) => ({ text, kind: "manual" }));
  if (!events.length) return { added: 0 };
  return mutate((s, now) => ({ added: pushEvents(s, now, events, "manual") }));
}

/** Označí události jako odvysílané (po vstupu, ve kterém zazněly). */
export async function markEventsSaid(ids: string[]): Promise<number> {
  const set = new Set(ids.filter((x) => typeof x === "string"));
  if (!set.size) return 0;
  return mutate((s, now) => {
    let n = 0;
    for (const e of s.events) {
      if (set.has(e.id) && !e.said) {
        e.said = true;
        e.saidAt = now;
        n++;
      }
    }
    return n;
  });
}

/** Aktuální stav světa: čerstvost počasí / času / hráčů a nové (neodvysílané) události. */
export async function getFivemSnapshot(now: number = Date.now()): Promise<FivemSnapshot> {
  const s = await readState();
  const fresh = (at: number) => now - at <= FIVEM_LIMITS.freshMs;
  const live = s.events.filter((e) => now - e.at < FIVEM_LIMITS.eventMaxAgeMs);
  return {
    serverName: s.serverName,
    lastReportAt: s.lastReportAt,
    weather: s.weather
      ? {
          type: s.weather.type,
          label: fivemWeatherLabel(s.weather.type, s.weather.label),
          temperatureC: s.weather.temperatureC,
          at: s.weather.at,
          fresh: fresh(s.weather.at),
        }
      : null,
    clock: s.clock ? { ...s.clock, fresh: fresh(s.clock.at) } : null,
    players: s.players ? { ...s.players, fresh: fresh(s.players.at) } : null,
    newEvents: live.filter((e) => !e.said).sort((a, b) => a.at - b.at),
    recentEvents: [...live].sort((a, b) => b.at - a.at).slice(0, 10),
  };
}
