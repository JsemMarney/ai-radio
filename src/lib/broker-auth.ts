import type { IncomingMessage } from "node:http";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { currentStationId, isDefaultStation, stationEnv } from "@/lib/stations";

/**
 * Tajemství mezi webem a broadcasterem (Bearer u /api brokeru, podpis vstupenek mikrofonu).
 *
 * Pořadí: BROKER_SECRET → SESSION_SECRET → (jen produkce) odvozené ze STUDIO_PASSWORD →
 * (jen produkce, nic z toho) náhodné pro tento proces = fail-closed: řídicí API brokeru ani
 * mikrofon nepůjdou, dokud se tajemství nenastaví. Ve vývoji bez tajemství zůstává otevřené.
 */
let processRandomSecret: string | null = null;
let warned = false;

/**
 * Ne-výchozí stanice bez vlastního BROKER_SECRET_<ID> v produkci nedostane sdílené tajemství přímo,
 * ale odvozené (HMAC-SHA256 ze sdíleného tajemství a id stanice, hex) — únik tajemství jedné
 * stanice pak neotevře řídicí API ani mikrofon druhé. Výchozí stanice zůstává beze změny.
 */
export function deriveStationSecret(shared: string, stationId: string): string {
  return createHmac("sha256", shared).update(`ai-radio:broker-secret:station:${stationId}`).digest("hex");
}

export function getBrokerSecret(stationId: string = currentStationId()): string | undefined {
  if (isDefaultStation(stationId)) return getSharedBrokerSecret();
  // Další stanice smí mít vlastní BROKER_SECRET_<ID>; jinak (v produkci) odvozené tajemství.
  const own = stationEnv("BROKER_SECRET", stationId)?.trim();
  if (own) return own;
  const base = getSharedBrokerSecret();
  if (!base) return undefined;
  return process.env.NODE_ENV === "production" ? deriveStationSecret(base, stationId) : base;
}

function getSharedBrokerSecret(): string | undefined {
  const explicit = process.env.BROKER_SECRET?.trim() || process.env.SESSION_SECRET?.trim();
  if (explicit) return explicit;
  if (process.env.NODE_ENV !== "production") return undefined;

  const password = process.env.STUDIO_PASSWORD?.trim();
  if (!warned) {
    warned = true;
    console.warn(
      password
        ? "[broker-auth] BROKER_SECRET / SESSION_SECRET chybí — tajemství se odvozuje ze STUDIO_PASSWORD. Nastav vlastní BROKER_SECRET."
        : "[broker-auth] BROKER_SECRET / SESSION_SECRET ani STUDIO_PASSWORD nejsou nastavené — řídicí API brokeru a mikrofon jsou ZAVŘENÉ.",
    );
  }
  if (password) {
    return createHmac("sha256", "ai-radio:broker-secret:v1").update(password).digest("hex");
  }
  processRandomSecret ??= randomBytes(32).toString("hex");
  return processRandomSecret;
}

export function isBrokerAuthEnabled(stationId?: string): boolean {
  return Boolean(getBrokerSecret(stationId));
}

export function brokerAuthHeaders(stationId?: string): Record<string, string> {
  const secret = getBrokerSecret(stationId);
  if (!secret) return {};
  return { Authorization: `Bearer ${secret}` };
}

/** Porovnání otisků stejné délky — neprozradí ani délku tajemství (časem odpovědi). */
export function brokerTokenMatches(token: string, secret: string): boolean {
  const a = createHash("sha256").update(token).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

export function verifyBrokerRequest(req: IncomingMessage): boolean {
  const secret = getBrokerSecret();
  if (!secret) return process.env.NODE_ENV !== "production";

  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return false;

  try {
    return brokerTokenMatches(auth.slice(7), secret);
  } catch {
    return false;
  }
}
