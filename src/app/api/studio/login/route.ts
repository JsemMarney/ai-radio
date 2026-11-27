import { cookies } from "next/headers";
import {
  LEGACY_STUDIO_COOKIES,
  SESSION_TTL_SEC,
  STUDIO_COOKIE,
  createSession,
  getStudioPassword,
  getStudioPasswordProblem,
  passwordMatches,
  verifySession,
  warnStudioPasswordProblem,
} from "@/lib/studio-auth";
import {
  checkLoginRateLimit,
  clearLoginAttempts,
  getClientIp,
  recordLoginFailure,
} from "@/lib/login-rate-limit";
import { isCrossSiteRequest, isStudioIpAllowed } from "@/lib/studio-guard";
import { appendAudit } from "@/lib/audit-log";
import { readBodyCapped } from "@/lib/fivem-report";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
/** Stejná odpověď pro všechny „nejde to“ stavy — ven se neprozrazuje konfigurace. */
const UNAVAILABLE = "Přihlášení je dočasně nedostupné.";

function json(body: object, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

async function handlePOST(request: Request) {
  if (!isStudioIpAllowed(request)) return json({ error: "Nenalezeno." }, 404);
  // Proxy už CSRF hlídá; tady znovu (login nesmí jít „podstrčit“ z cizí stránky).
  if (isCrossSiteRequest(request.method, request.headers)) {
    return json({ error: "Požadavek z cizí stránky byl zablokován." }, 403);
  }

  const ip = getClientIp(request);
  const password = getStudioPassword();
  const problem = getStudioPasswordProblem();
  if (problem) warnStudioPasswordProblem();

  if (!password) {
    if (process.env.NODE_ENV === "production") return json({ error: UNAVAILABLE }, 503);
    return json({ ok: true }); // vývoj bez hesla
  }
  if (problem && process.env.NODE_ENV === "production") {
    return json({ error: UNAVAILABLE }, 503);
  }

  // Zámek se kontroluje PŘED heslem — během zámku neprojde ani správné heslo
  // (jinak by šlo hádat dál a podle odpovědi poznat trefu).
  const limit = checkLoginRateLimit(ip);
  if (!limit.allowed) {
    return json(
      { error: `Příliš mnoho pokusů. Zkus znovu za ${Math.max(1, Math.ceil(limit.retryAfterSec / 60))} min.` },
      429,
      { "Retry-After": String(limit.retryAfterSec) },
    );
  }

  const raw = await readBodyCapped(request, 4 * 1024).catch(() => null);
  let attempt = "";
  if (raw !== null) {
    try {
      const body = JSON.parse(raw) as { password?: unknown } | null;
      if (body && typeof body.password === "string") attempt = body.password.slice(0, 512);
    } catch {
      // neplatné tělo = špatné heslo
    }
  }

  if (!attempt || !passwordMatches(attempt, password)) {
    const lock = recordLoginFailure(ip);
    void appendAudit({
      action: "studio-login-fail",
      detail: lock.locked ? `zámek (${lock.scope === "ip" ? "IP" : "globální"})` : undefined,
      ip,
    });
    // Zpomalit hádání.
    await new Promise((r) => setTimeout(r, 400 + Math.floor(Math.random() * 200)));
    return json({ error: "Špatné heslo." }, 401);
  }

  clearLoginAttempts(ip);
  let token: string;
  try {
    token = createSession(password);
  } catch (err) {
    console.error("[studio-auth] Nepodařilo se zapsat session:", err instanceof Error ? err.message : err);
    return json({ error: UNAVAILABLE }, 500);
  }
  const jar = await cookies();
  // Vždy nové náhodné id (žádná session fixation); starší název cookie pryč.
  for (const legacy of LEGACY_STUDIO_COOKIES) jar.delete(legacy);
  jar.set(STUDIO_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_SEC,
  });
  void appendAudit({ action: "studio-login-ok", ip });

  return json({ ok: true, warning: problem ? "Heslo do studia je slabé — změň ho." : null });
}

async function handleGET() {
  const password = getStudioPassword();
  const jar = await cookies();
  const token = jar.get(STUDIO_COOKIE)?.value;
  return json({
    authenticated: await verifySession(token, password),
    authRequired: Boolean(password),
  });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
export const GET = withStation(handleGET);
