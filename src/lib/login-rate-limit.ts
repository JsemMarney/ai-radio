import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

type Bucket = { count: number; resetAt: number };

/**
 * Odložený zápis stavu: paměť je zdroj pravdy, na disk se zapisuje nejvýš 1× za FLUSH_MS
 * (atomicky tmp + rename) a ještě při ukončení procesu (exit / SIGTERM / SIGINT).
 */
const FLUSH_MS = 2000;
const pendingFlushers = new Set<() => void>();
let exitHooked = false;

function flushAllPersisted(): void {
  for (const f of [...pendingFlushers]) f();
}

function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", flushAllPersisted);
  for (const [sig, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
    const handler = () => {
      flushAllPersisted();
      // Náš handler potlačil výchozí ukončení — pokud nikdo jiný signál neřeší, skončit sami.
      if (process.listenerCount(sig) <= 1) process.exit(code);
    };
    process.on(sig, handler);
  }
}

class DebouncedJsonFile {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private readonly flusher = () => this.flush();

  constructor(
    private readonly file: string | undefined,
    private readonly snapshot: () => unknown,
  ) {}

  markDirty(): void {
    if (!this.file) return;
    this.dirty = true;
    pendingFlushers.add(this.flusher);
    hookExit();
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), FLUSH_MS);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.file || !this.dirty) return;
    this.dirty = false;
    pendingFlushers.delete(this.flusher);
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(tmp, JSON.stringify(this.snapshot()), "utf8");
      renameSync(tmp, this.file);
    } catch {
      // limit funguje dál v paměti
      try {
        unlinkSync(tmp);
      } catch {
        // nic
      }
    }
  }
}

/**
 * IP klienta. Hlavičky (`cf-connecting-ip`, `x-forwarded-for`) si klient může vymyslet,
 * takže jim věříme jen za vlastní reverse proxy:
 *  - TRUST_PROXY=cloudflare → jen `cf-connecting-ip` (web je dostupný VÝHRADNĚ přes Cloudflare),
 *  - TRUST_PROXY=xff        → jen poslední záznam `x-forwarded-for` / `x-real-ip` (nginx, Caddy…),
 *  - TRUST_PROXY=1          → původní chování: `cf-connecting-ip`, jinak poslední XFF.
 * Bez proxy IP neznáme a vrací se null.
 */
export function getClientIp(request: Request): string | null {
  return clientIpFromHeaders(request.headers, process.env.TRUST_PROXY);
}

/**
 * Text varování, když je produkce bez TRUST_PROXY (jinak null). Bez proxy neznáme IP klientů:
 * limity (přání, vzkazy, login, obálky) sdílí všichni posluchači dohromady a limit SSE/streamu na IP
 * se neuplatní (platí jen globální strop). Čistá funkce kvůli testům.
 */
export function trustProxyWarning(env: Record<string, string | undefined>): string | null {
  if (env.NODE_ENV !== "production") return null;
  if (env.NEXT_PHASE === "phase-production-build") return null;
  if ((env.TRUST_PROXY ?? "").trim()) return null;
  return (
    "[security] TRUST_PROXY není nastaveno (produkce): IP klientů je neznámá → všichni posluchači sdílí " +
    "jednu skupinu limitů (přání, vzkazy, login, obálky) a per-IP limit streamu i SSE slotů se neuplatní " +
    "(platí jen globální strop). Za Cloudflare/nginx nastav TRUST_PROXY=cloudflare|xff (viz .env.example); " +
    "bez proxy to nech být."
  );
}

let trustProxyWarned = false;
/** Jednorázově zaloguje trustProxyWarning (volá se při načtení modulu = start webu). */
export function warnTrustProxyOnce(env: Record<string, string | undefined> = process.env): void {
  if (trustProxyWarned) return;
  const msg = trustProxyWarning(env);
  if (!msg) return;
  trustProxyWarned = true;
  console.warn(msg);
}
warnTrustProxyOnce();

/** Čistá varianta getClientIp (kvůli testům). */
export function clientIpFromHeaders(h: Headers, trustProxy: string | undefined): string | null {
  const mode = (trustProxy ?? "").trim().toLowerCase();
  if (mode !== "1" && mode !== "cloudflare" && mode !== "xff") return null;
  const clean = (v: string | null | undefined) => {
    const t = v?.trim();
    return t && t.length <= 64 && /^[0-9a-fA-F:.]+$/.test(t) ? t : null;
  };
  if (mode !== "xff") {
    const cf = clean(h.get("cf-connecting-ip"));
    if (cf) return cf;
    if (mode === "cloudflare") return null;
  }
  const last = h
    .get("x-forwarded-for")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .at(-1);
  return clean(last) || clean(h.get("x-real-ip"));
}

/**
 * Klíč pro méně citlivé limity (přání, vzkazy). Bez důvěryhodné proxy IP neznáme —
 * pak se místo jedné sdílené skupiny použije hrubý otisk User-Agent + Accept-Language,
 * ať jeden člověk neblokuje všechny ostatní.
 */
export function getBestEffortIp(request: Request): string {
  return getClientIp(request) ?? fallbackFingerprint(request.headers);
}

export function fallbackFingerprint(h: Headers): string {
  const ua = (h.get("user-agent") ?? "").slice(0, 200);
  const lang = (h.get("accept-language") ?? "").slice(0, 100);
  return `fp:${createHash("sha256").update(`${ua}|${lang}`).digest("hex").slice(0, 16)}`;
}

class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private readonly store: DebouncedJsonFile;

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly file?: string,
  ) {
    this.store = new DebouncedJsonFile(file, () => Object.fromEntries(this.buckets));
    this.load();
  }

  /** Okamžitě zapíše čekající stav (testy, řízené ukončení). */
  flush(): void {
    this.store.flush();
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<
        string,
        Bucket
      >;
      const now = Date.now();
      for (const [k, b] of Object.entries(raw)) {
        if (b.resetAt > now) this.buckets.set(k, b);
      }
    } catch {
      // poškozený soubor — začít načisto
    }
  }

  private save(): void {
    this.store.markDirty();
  }

  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const b = this.buckets.get(key);
    if (!b || now >= b.resetAt) return { allowed: true, retryAfterSec: 0 };
    if (b.count >= this.max) {
      return {
        allowed: false,
        retryAfterSec: Math.ceil((b.resetAt - now) / 1000),
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  hit(key: string): void {
    const now = Date.now();
    const b = this.buckets.get(key);
    if (!b || now >= b.resetAt) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
    } else {
      b.count += 1;
    }
    for (const [k, v] of this.buckets)
      if (v.resetAt <= now) this.buckets.delete(k);
    // Pevný strop (spoofované klíče): smazat nejstarší.
    if (this.buckets.size > 50_000) {
      let over = this.buckets.size - 50_000;
      for (const k of this.buckets.keys()) {
        this.buckets.delete(k);
        if (--over <= 0) break;
      }
    }
    this.save();
  }

  clear(key: string): void {
    if (this.buckets.delete(key)) this.save();
  }
}

const stateFile = (name: string) => path.join(process.cwd(), "downloads", name);

// ───────── přihlášení do studia: eskalující zámek ─────────

export type LockoutPolicy = {
  /** Kolik špatných pokusů spustí další stupeň zámku. */
  threshold: number;
  /** Délky zámku po stupních (poslední se opakuje). */
  locksMs: number[];
  /** Po jak dlouhém klidu se stupeň vynuluje. */
  decayMs: number;
};

type LockState = { fails: number; level: number; lockedUntil: number; lastFail: number };

/**
 * Zámek po N špatných pokusech: 1. zámek 1 min → 2. 15 min → 3. a další 1 h.
 * Stav jde do souboru (přežije restart), hodiny jdou podvrhnout kvůli testům.
 */
export class LoginLockout {
  private states = new Map<string, LockState>();
  private readonly store: DebouncedJsonFile;

  constructor(
    private readonly policy: LockoutPolicy,
    private readonly file?: string,
    private readonly now: () => number = Date.now,
  ) {
    this.store = new DebouncedJsonFile(file, () => Object.fromEntries(this.states));
    this.load();
  }

  /** Okamžitě zapíše čekající stav (testy, řízené ukončení). */
  flush(): void {
    this.store.flush();
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, LockState>;
      for (const [k, s] of Object.entries(raw)) {
        if (s && typeof s.lockedUntil === "number" && typeof s.lastFail === "number") {
          this.states.set(k, {
            fails: Number(s.fails) || 0,
            level: Number(s.level) || 0,
            lockedUntil: s.lockedUntil,
            lastFail: s.lastFail,
          });
        }
      }
      this.prune();
    } catch {
      // poškozený soubor — začít načisto
    }
  }

  private save(): void {
    this.store.markDirty();
  }

  private prune(): void {
    const now = this.now();
    for (const [k, s] of this.states) {
      if (s.lockedUntil <= now && now - s.lastFail > this.policy.decayMs) this.states.delete(k);
    }
    // Pojistka proti nafouknutí (střídání IP): nejstarší pryč.
    if (this.states.size > 10_000) {
      const sorted = [...this.states.entries()].sort((a, b) => a[1].lastFail - b[1].lastFail);
      for (const [k] of sorted.slice(0, this.states.size - 10_000)) this.states.delete(k);
    }
  }

  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const s = this.states.get(key);
    const now = this.now();
    if (s && s.lockedUntil > now) {
      return { allowed: false, retryAfterSec: Math.ceil((s.lockedUntil - now) / 1000) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  /** Zapíše špatný pokus; vrátí, zda se právě zamklo a na jak dlouho. */
  fail(key: string): { locked: boolean; level: number; retryAfterSec: number } {
    const now = this.now();
    let s = this.states.get(key);
    if (!s || (s.lockedUntil <= now && now - s.lastFail > this.policy.decayMs)) {
      s = { fails: 0, level: 0, lockedUntil: 0, lastFail: now };
    }
    s.fails += 1;
    s.lastFail = now;
    let locked = false;
    if (s.fails >= this.policy.threshold) {
      const locks = this.policy.locksMs;
      s.level = Math.min(s.level + 1, locks.length);
      s.lockedUntil = now + locks[s.level - 1]!;
      s.fails = 0;
      locked = true;
    }
    this.states.set(key, s);
    this.prune();
    this.save();
    return {
      locked,
      level: s.level,
      retryAfterSec: locked ? Math.ceil((s.lockedUntil - now) / 1000) : 0,
    };
  }

  clear(key: string): void {
    if (this.states.delete(key)) this.save();
  }
}

const MIN = 60 * 1000;
export const LOGIN_LOCK_STEPS_MS = [1 * MIN, 15 * MIN, 60 * MIN];

/** Na jednu IP (jen za důvěryhodnou proxy, jinak IP neznáme). */
const perIp = new LoginLockout(
  { threshold: 5, locksMs: LOGIN_LOCK_STEPS_MS, decayMs: 24 * 60 * MIN },
  stateFile(".login-lockout.json"),
);
/**
 * Pro všechny dohromady — brzda, i když IP neznáme nebo ji útočník střídá.
 * Vyšší práh: jinak by kdokoli pár pokusy zamkl studio i majiteli (přihlášení zůstávají platná).
 */
const global = new LoginLockout(
  {
    threshold: Math.max(5, Number(process.env.STUDIO_LOGIN_GLOBAL_THRESHOLD ?? 20) || 20),
    locksMs: LOGIN_LOCK_STEPS_MS,
    decayMs: 24 * 60 * MIN,
  },
  stateFile(".login-lockout-global.json"),
);
const GLOBAL_KEY = "*";

export function checkLoginRateLimit(ip: string | null): {
  allowed: boolean;
  retryAfterSec: number;
} {
  const g = global.check(GLOBAL_KEY);
  const i = ip ? perIp.check(ip) : { allowed: true, retryAfterSec: 0 };
  if (!g.allowed || !i.allowed) {
    return { allowed: false, retryAfterSec: Math.max(g.retryAfterSec, i.retryAfterSec) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

/** Vrátí, zda špatný pokus právě spustil zámek (kvůli auditu). */
export function recordLoginFailure(ip: string | null): { locked: boolean; scope: "ip" | "global" | null } {
  const g = global.fail(GLOBAL_KEY);
  const i = ip ? perIp.fail(ip) : null;
  if (i?.locked) return { locked: true, scope: "ip" };
  if (g.locked) return { locked: true, scope: "global" };
  return { locked: false, scope: null };
}

/** Úspěšné přihlášení vynuluje zámek IP i globální počítadlo (heslo zná jen majitel). */
export function clearLoginAttempts(ip: string | null): void {
  if (ip) perIp.clear(ip);
  global.clear(GLOBAL_KEY);
}

// ───────── přání posluchačů ─────────

/** Přání na jednu IP za hodinu (RADIO_REQUESTS_PER_HOUR, výchozí 1). */
const requestLimiter = new RateLimiter(
  Math.max(1, Number(process.env.RADIO_REQUESTS_PER_HOUR ?? 1) || 1),
  60 * 60 * 1000,
);

export function checkSongRequestLimit(ip: string): {
  allowed: boolean;
  retryAfterSec: number;
} {
  return requestLimiter.check(ip);
}

export function recordSongRequest(ip: string): void {
  requestLimiter.hit(ip);
}

// ───────── návrhy písniček do knihovny ─────────

const suggestLimiter = new RateLimiter(
  Number(process.env.RADIO_SUGGESTIONS_PER_IP ?? 5) || 5,
  60 * 60 * 1000,
);
const searchLimiter = new RateLimiter(40, 60 * 1000);

export function checkSuggestLimit(ip: string): {
  allowed: boolean;
  retryAfterSec: number;
} {
  return suggestLimiter.check(ip);
}

export function recordSuggest(ip: string): void {
  suggestLimiter.hit(ip);
}

/** Hledání na Spotify — ochrana API klíče před spamem. */
export function hitSearchLimit(ip: string): boolean {
  const r = searchLimiter.check(ip);
  if (!r.allowed) return false;
  searchLimiter.hit(ip);
  return true;
}

// ───────── vzkazy moderátorovi ─────────

const messageLimiter = new RateLimiter(
  Number(process.env.RADIO_MESSAGES_PER_IP ?? 3) || 3,
  10 * 60 * 1000,
);

export function checkMessageLimit(ip: string): {
  allowed: boolean;
  retryAfterSec: number;
} {
  return messageLimiter.check(ip);
}

export function recordMessage(ip: string): void {
  messageLimiter.hit(ip);
}
