import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Přihlášení do studia.
 *
 * Token v cookie: `v4.<exp>.<id>.<mac>` — `id` je náhodné (128 bitů), `mac` = HMAC(secret,
 * verze+exp+id+otisk hesla). Platný je jen tehdy, když:
 *  - sedí podpis (změna STUDIO_PASSWORD / SESSION_SECRET zneplatní všechna přihlášení),
 *  - nevypršel (`exp`, výchozí 12 h, STUDIO_SESSION_HOURS 1–24),
 *  - jeho `id` je v serverovém seznamu platných session (downloads/.studio-sessions.json) —
 *    odhlášení ho odebere, „odhlásit všude“ smaže celý seznam.
 */

/** V produkci `__Host-` prefix: prohlížeč cookie přijme jen se Secure, Path=/ a bez Domain. */
export const STUDIO_COOKIE =
  process.env.NODE_ENV === "production" ? "__Host-studio_session" : "studio_session";
/** Starší názvy cookie — při přihlášení/odhlášení se mažou. */
export const LEGACY_STUDIO_COOKIES = ["studio_session"].filter((n) => n !== STUDIO_COOKIE);

const SESSION_VERSION = "v4";
/** Maximální počet současně platných přihlášení (nejstarší se zahodí). */
const MAX_SESSIONS = 50;

function sessionHours(): number {
  const n = Number(process.env.STUDIO_SESSION_HOURS ?? 12);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 24) : 12;
}

/** Jak dlouho platí přihlášení (s). */
export const SESSION_TTL_SEC = Math.round(sessionHours() * 3600);

const WEAK_PASSWORDS = new Set([
  "change-me",
  "changeme",
  "password",
  "password123",
  "heslo",
  "heslo123",
  "admin",
  "admin123",
  "administrator",
  "studio",
  "studio123",
  "radio",
  "radio123",
  "missradio",
  "123456",
  "12345678",
  "123456789",
  "1234567890",
  "123456789012",
  "qwerty",
  "qwertyuiop",
  "letmein",
]);

export function getStudioPassword(): string | undefined {
  return process.env.STUDIO_PASSWORD?.trim() || undefined;
}

/** Popis problému s heslem, nebo null když je v pořádku (čistá funkce — kvůli testům). */
export function passwordProblem(password: string | undefined): string | null {
  if (!password) return "STUDIO_PASSWORD není nastavené.";
  const lower = password.toLowerCase();
  if (WEAK_PASSWORDS.has(lower)) return "STUDIO_PASSWORD je výchozí / běžné heslo.";
  if (password.length < 12) return "STUDIO_PASSWORD má méně než 12 znaků.";
  if (new Set(password).size < 5) return "STUDIO_PASSWORD je příliš jednotvárné.";
  return null;
}

/** Popis problému s heslem do studia, nebo null když je v pořádku. */
export function getStudioPasswordProblem(): string | null {
  return passwordProblem(getStudioPassword());
}

let warnedProblem: string | null = null;
/** Problém s heslem vypsat do logu serveru (jednou) — klientovi se posílá jen obecná hláška. */
export function warnStudioPasswordProblem(): void {
  const problem = getStudioPasswordProblem();
  if (!problem || warnedProblem === problem) return;
  warnedProblem = problem;
  const prod = process.env.NODE_ENV === "production";
  console.warn(
    `[studio-auth] ${problem} ${
      prod
        ? "Studio je ZAMČENÉ, dokud nenastavíš silné heslo (min. 12 znaků) a nerestartuješ."
        : "Ve vývoji to projde, v produkci bude studio zamčené."
    }`,
  );
}

function getSessionSecret(): string | undefined {
  return (
    process.env.SESSION_SECRET?.trim() ||
    process.env.STUDIO_PASSWORD?.trim() ||
    undefined
  );
}

/** Změna hesla zneplatní všechna přihlášení (otisk hesla je součástí podpisu). */
export function passwordFingerprint(password: string): string {
  return createHash("sha256").update(`studio:${password}`).digest("hex").slice(0, 16);
}

function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    // Porovnat aspoň se sebou, ať délka neprozradí víc než nutno.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Porovnání hesla v konstantním čase bez ohledu na délku (porovnávají se otisky). */
export function passwordMatches(attempt: string, password: string): boolean {
  const a = createHash("sha256").update(`pw:${attempt}`).digest();
  const b = createHash("sha256").update(`pw:${password}`).digest();
  return timingSafeEqual(a, b);
}

// ───────── tokeny (čisté funkce) ─────────

export type ParsedToken = { exp: number; id: string; mac: string };

export function parseToken(token: string): ParsedToken | null {
  if (token.length > 256) return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== SESSION_VERSION) return null;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || !/^[A-Za-z0-9_-]{16,64}$/.test(parts[2]!) || !parts[3]) return null;
  return { exp, id: parts[2]!, mac: parts[3]! };
}

export function signSessionToken(secret: string, fingerprint: string, id: string, exp: number): string {
  const mac = sign(secret, `${SESSION_VERSION}:${exp}:${id}:${fingerprint}`);
  return `${SESSION_VERSION}.${exp}.${id}.${mac}`;
}

/** Ověří podpis a expiraci; vrátí rozparsovaný token, nebo null. Neřeší seznam session. */
export function checkSessionToken(
  token: string,
  secret: string,
  fingerprint: string,
  nowSec: number,
): ParsedToken | null {
  const parsed = parseToken(token);
  if (!parsed) return null;
  if (parsed.exp <= nowSec) return null;
  // Delší platnost, než dovoluje nastavení, se nevydává — podezřelé.
  if (parsed.exp > nowSec + SESSION_TTL_SEC + 60) return null;
  const expected = sign(secret, `${SESSION_VERSION}:${parsed.exp}:${parsed.id}:${fingerprint}`);
  return safeEqual(parsed.mac, expected) ? parsed : null;
}

// ───────── serverový seznam platných session ─────────

type SessionRecord = { exp: number; created: number };
type SessionMap = Record<string, SessionRecord>;

function stateDir(): string {
  return process.env.STUDIO_AUTH_STATE_DIR?.trim() || path.join(process.cwd(), "downloads");
}

function sessionsPath(): string {
  return path.join(stateDir(), ".studio-sessions.json");
}

/** Do souboru jde jen otisk id — kdo by ho přečetl, token z něj nesestaví. */
function idKey(id: string): string {
  return createHash("sha256").update(`sid:${id}`).digest("hex").slice(0, 40);
}

let sessionsCache: { file: string; mtimeMs: number; size: number; map: SessionMap } | null = null;

function readSessions(): SessionMap {
  const file = sessionsPath();
  if (!existsSync(file)) {
    sessionsCache = null;
    return {};
  }
  try {
    const st = statSync(file);
    if (
      sessionsCache &&
      sessionsCache.file === file &&
      sessionsCache.mtimeMs === st.mtimeMs &&
      sessionsCache.size === st.size
    ) {
      return sessionsCache.map;
    }
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const map: SessionMap = {};
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        const r = v as Partial<SessionRecord> | null;
        if (r && typeof r.exp === "number") map[k] = { exp: r.exp, created: Number(r.created) || 0 };
      }
    }
    sessionsCache = { file, mtimeMs: st.mtimeMs, size: st.size, map };
    return map;
  } catch {
    // Poškozený soubor = nikdo není přihlášený (fail-closed).
    return {};
  }
}

function writeSessions(map: SessionMap): void {
  const file = sessionsPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const data = JSON.stringify(map);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // Windows umí rename odmítnout (soubor zrovna čte jiný proces) — zapsat napřímo.
    writeFileSync(file, data, { encoding: "utf8", mode: 0o600 });
  }
  sessionsCache = null;
}

function pruned(map: SessionMap, nowSec: number): SessionMap {
  const out: SessionMap = {};
  const alive = Object.entries(map)
    .filter(([, r]) => r.exp > nowSec)
    .sort((a, b) => b[1].created - a[1].created)
    .slice(0, MAX_SESSIONS);
  for (const [k, r] of alive) out[k] = r;
  return out;
}

// ───────── veřejné API ─────────

/** Vydá nový token a zapíše session do serverového seznamu. */
export function createSession(password: string): string {
  const secret = getSessionSecret();
  if (!secret) throw new Error("Chybí SESSION_SECRET / STUDIO_PASSWORD.");
  const now = Math.floor(Date.now() / 1000);
  const exp = now + SESSION_TTL_SEC;
  const id = randomBytes(18).toString("base64url");
  const map = pruned(readSessions(), now);
  map[idKey(id)] = { exp, created: now };
  writeSessions(pruned(map, now));
  return signSessionToken(secret, passwordFingerprint(password), id, exp);
}

/** @deprecated Použij createSession — zůstává kvůli kompatibilitě importů. */
export function makeSessionToken(password: string): string {
  return createSession(password);
}

export async function verifySession(
  token: string | undefined,
  password: string | undefined,
): Promise<boolean> {
  if (!password) return true; // vývoj bez hesla (produkci zamyká proxy / requireStudio)
  if (!token) return false;
  const secret = getSessionSecret();
  if (!secret) return false;
  const now = Math.floor(Date.now() / 1000);
  const parsed = checkSessionToken(token, secret, passwordFingerprint(password), now);
  if (!parsed) return false;
  const rec = readSessions()[idKey(parsed.id)];
  return Boolean(rec && rec.exp > now);
}

/** Odhlášení — token přestane platit i kdyby ho někdo zkopíroval. */
export function revokeSession(token: string | undefined): void {
  if (!token) return;
  const parsed = parseToken(token);
  if (!parsed) return;
  const map = readSessions();
  const key = idKey(parsed.id);
  if (!(key in map)) return;
  const next = { ...map };
  delete next[key];
  writeSessions(pruned(next, Math.floor(Date.now() / 1000)));
}

/** „Odhlásit všude“ — zneplatní všechna přihlášení do studia. */
export function revokeAllSessions(): void {
  writeSessions({});
}

/** Počet aktuálně platných přihlášení (pro audit). */
export function countActiveSessions(): number {
  return Object.keys(pruned(readSessions(), Math.floor(Date.now() / 1000))).length;
}

export function isStudioAuthEnabled(): boolean {
  return Boolean(getStudioPassword());
}

/** Hodnota cookie z hlavičky `Cookie` (pro route handlery s holým Request). */
export function readCookie(cookieHeader: string | null | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return undefined;
}
