import { isIP } from "node:net";
import { getClientIp } from "@/lib/login-rate-limit";
import {
  STUDIO_COOKIE,
  getStudioPassword,
  getStudioPasswordProblem,
  readCookie,
  verifySession,
  warnStudioPasswordProblem,
} from "@/lib/studio-auth";

/**
 * Společná ochrana studia — používá ji proxy (src/proxy.ts) i route handlery
 * (`requireStudio`, obrana do hloubky pro kritické akce).
 *
 * Záměrně NENÍ chráněné: /api/radio/fivem/report (volá ho server FiveM bez cookies a bez Origin,
 * token si hlídá sama). Studiový stav FiveM je pod /api/radio/ai-dj/fivem → chráněný prefixem.
 */
export const PROTECTED_PREFIXES = [
  "/studio",
  "/api/import",
  "/api/library",
  "/api/jobs",
  "/api/audio",
  "/api/studio/health",
  "/api/studio/audit",
  "/api/studio/suggestions",
  "/api/studio/messages",
  "/api/radio/skip",
  "/api/radio/play",
  "/api/radio/queue/remove",
  "/api/radio/queue/next",
  "/api/radio/queue/move",
  "/api/radio/queue/full",
  "/api/radio/stats",
  "/api/radio/mic-ticket",
  "/api/radio/requests/moderation",
  "/api/radio/requests/decide",
  "/api/radio/requests/voice",
  "/api/radio/requests/play-voice",
  "/api/radio/break",
  "/api/radio/moderator",
  "/api/radio/ticker",
  "/api/radio/listener-stats",
  "/api/radio/ai-dj",
  "/api/radio/activities/moderation",
  "/api/radio/schedule",
  "/api/radio/test-transition",
  "/api/radio/test-midsong",
  "/api/radio/transition-preview",
];

/** Cesty přihlášení — veřejné, ale podléhají IP allowlistu. */
const LOGIN_PATHS = ["/studio/login", "/api/studio/login", "/api/studio/logout"];

/**
 * Kanonický tvar cesty pro rozhodování o ochraně: dekódovat %xx, `\` → `/`, sloučit `//`,
 * vyřešit `.` a `..`, malá písmena, bez koncového `/` a bez přípony posledního segmentu
 * (`/api/radio/play.mp3` → `/api/radio/play`). Radši chránit víc než míň.
 */
export function normalizePath(pathname: string): string {
  let p = pathname;
  for (let i = 0; i < 3; i++) {
    try {
      const d = decodeURIComponent(p);
      if (d === p) break;
      p = d;
    } catch {
      break;
    }
  }
  p = p.replace(/\\/g, "/").split(/[?#]/)[0]!;
  const out: string[] = [];
  for (const seg of p.split("/")) {
    const s = seg.trim();
    if (!s || s === ".") continue;
    if (s === "..") {
      out.pop();
      continue;
    }
    out.push(s.toLowerCase());
  }
  if (out.length) {
    // `;jsessionid`-style parametry a přípona posledního segmentu pryč.
    const last = out[out.length - 1]!.split(";")[0]!;
    out[out.length - 1] = last.replace(/\.[a-z0-9]{1,6}$/, "") || last;
  }
  return `/${out.join("/")}`;
}

export function isProtectedPath(pathname: string): boolean {
  // Zakódované `/`, `\` nebo tečky uvnitř segmentu (`..%2F..%2Fx`) Next předá routě jako jeden parametr,
  // ale normalizePath by je rozložil na jinou cestu a ochranu by minul. Takové cesty pod /api a /studio
  // jsou vždy chráněné (a nikdy nejsou legitimní).
  if (/%(?:2f|5c|2e|00)/i.test(pathname) && /^\/(?:api|studio)(?:\/|$)/i.test(pathname)) return true;
  const p = normalizePath(pathname);
  if (p === "/studio/login") return false;
  return PROTECTED_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
}

/** Celá oblast studia (chráněné cesty + přihlášení) — pro IP allowlist a X-Robots-Tag. */
export function isStudioAreaPath(pathname: string): boolean {
  const p = normalizePath(pathname);
  return isProtectedPath(p) || LOGIN_PATHS.includes(p) || p === "/api/studio" || p.startsWith("/api/studio/");
}

// ───────── CSRF ─────────

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF: měnící požadavek musí přijít z naší stránky. Prohlížeč posílá
 * `Origin` (a `Sec-Fetch-Site`) u každého cross-site POST — ty odmítneme.
 */
export function isCrossSiteRequest(method: string, headers: Headers): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return false;
  const origin = headers.get("origin");
  if (origin) {
    if (origin === "null") return true;
    try {
      return new URL(origin).host.toLowerCase() !== (headers.get("host") ?? "").toLowerCase();
    } catch {
      return true;
    }
  }
  const site = headers.get("sec-fetch-site");
  return site === "cross-site" || site === "same-site";
}

// ───────── IP allowlist (STUDIO_ALLOWED_IPS) ─────────

export type AllowRule = { kind: "exact"; ip: string } | { kind: "cidr4"; base: number; mask: number };

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function canonicalIp(ip: string): string {
  const t = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return t.startsWith("::ffff:") && isIP(t.slice(7)) === 4 ? t.slice(7) : t;
}

/** "1.2.3.4, 10.0.0.0/8, 2001:db8::1" → pravidla. Neplatné položky se přeskočí (a vypíšou). */
export function parseAllowlist(raw: string | undefined): { rules: AllowRule[]; invalid: string[] } {
  const rules: AllowRule[] = [];
  const invalid: string[] = [];
  for (const item of (raw ?? "").split(/[,\s]+/)) {
    const entry = item.trim();
    if (!entry) continue;
    const [addr, bitsRaw] = entry.split("/");
    const ip = canonicalIp(addr ?? "");
    if (bitsRaw === undefined) {
      if (isIP(ip)) rules.push({ kind: "exact", ip });
      else invalid.push(entry);
      continue;
    }
    const bits = Number(bitsRaw);
    const base = ipv4ToInt(ip);
    if (base === null || !/^\d{1,2}$/.test(bitsRaw) || bits < 0 || bits > 32) {
      invalid.push(entry); // CIDR jen pro IPv4; IPv6 zadej celou adresu
      continue;
    }
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    rules.push({ kind: "cidr4", base: (base & mask) >>> 0, mask });
  }
  return { rules, invalid };
}

export function ipMatchesAllowlist(ip: string | null, rules: AllowRule[]): boolean {
  if (!ip) return false;
  const c = canonicalIp(ip);
  const v4 = ipv4ToInt(c);
  return rules.some((r) =>
    r.kind === "exact" ? r.ip === c : v4 !== null && ((v4 & r.mask) >>> 0) === r.base,
  );
}

let allowCache: { raw: string; rules: AllowRule[] } | null = null;
function allowRules(): AllowRule[] {
  const raw = process.env.STUDIO_ALLOWED_IPS ?? "";
  if (allowCache?.raw === raw) return allowCache.rules;
  const { rules, invalid } = parseAllowlist(raw);
  if (invalid.length) console.warn(`[studio-auth] STUDIO_ALLOWED_IPS: neplatné položky ${invalid.join(", ")}`);
  if (raw.trim() && !rules.length) {
    console.warn("[studio-auth] STUDIO_ALLOWED_IPS neobsahuje žádnou platnou adresu — studio je zavřené všem.");
  }
  if (raw.trim() && !process.env.TRUST_PROXY) {
    console.warn("[studio-auth] STUDIO_ALLOWED_IPS bez TRUST_PROXY: IP klienta není známá → studio je zavřené všem.");
  }
  allowCache = { raw, rules };
  return rules;
}

/** true = allowlist vypnutý, nebo IP klienta je v něm. Bez známé IP (TRUST_PROXY) fail-closed. */
export function isStudioIpAllowed(request: Request): boolean {
  if (!(process.env.STUDIO_ALLOWED_IPS ?? "").trim()) return true;
  return ipMatchesAllowlist(getClientIp(request), allowRules());
}

// ───────── session ─────────

/** Token studia z cookie požadavku. */
export function studioTokenFrom(request: Request): string | undefined {
  return readCookie(request.headers.get("cookie"), STUDIO_COOKIE);
}

function noStore(body: object, status: number): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * Ověření studiové session přímo v route handleru (obrana do hloubky — nespoléhat jen na proxy).
 * Vrátí odpověď s chybou, nebo null, když je vše v pořádku.
 *
 *   const denied = await requireStudio(request);
 *   if (denied) return denied;
 */
export async function requireStudio(request: Request): Promise<Response | null> {
  if (!isStudioIpAllowed(request)) return noStore({ error: "Nenalezeno." }, 404);
  if (isCrossSiteRequest(request.method, request.headers)) {
    return noStore({ error: "Požadavek z cizí stránky byl zablokován." }, 403);
  }
  if (getStudioPasswordProblem()) {
    warnStudioPasswordProblem();
    if (process.env.NODE_ENV === "production") {
      return noStore({ error: "Studio je dočasně nedostupné." }, 503);
    }
  }
  const password = getStudioPassword();
  if (!password) return null; // vývoj bez hesla
  if (await verifySession(studioTokenFrom(request), password)) return null;
  return noStore({ error: "Neautorizováno." }, 401);
}
