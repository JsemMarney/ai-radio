import { cookies } from "next/headers";
import {
  LEGACY_STUDIO_COOKIES,
  STUDIO_COOKIE,
  getStudioPassword,
  revokeAllSessions,
  revokeSession,
  verifySession,
} from "@/lib/studio-auth";
import { getClientIp } from "@/lib/login-rate-limit";
import { appendAudit } from "@/lib/audit-log";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/studio/logout           → odhlásí toto zařízení
 * POST /api/studio/logout?all=1     → „odhlásit všude“ (zneplatní všechna přihlášení do studia)
 */
async function handlePOST(request: Request) {
  const all = new URL(request.url).searchParams.get("all") === "1";
  const jar = await cookies();
  const token = jar.get(STUDIO_COOKIE)?.value;
  const password = getStudioPassword();
  // Odvolat jen platný token — jinak by šlo zaplnit seznam smetím / odhlásit ostatní bez přihlášení.
  const valid = Boolean(password && token && (await verifySession(token, password)));
  if (valid) {
    if (all) revokeAllSessions();
    else revokeSession(token);
    void appendAudit({ action: all ? "studio-logout-all" : "studio-logout", ip: getClientIp(request) });
  }
  // `__Host-` cookie prohlížeč smaže jen se Secure + Path=/ → mazat přes set s maxAge 0.
  jar.set(STUDIO_COOKIE, "", {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
  for (const legacy of LEGACY_STUDIO_COOKIES) jar.delete(legacy);
  return Response.json(
    { ok: true, ...(all ? { all: valid } : {}) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
