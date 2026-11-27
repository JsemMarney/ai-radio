import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getBrokerSecret } from "@/lib/broker-auth";
import { SAMPLE_RATE } from "@/lib/pcm-deck";
import { currentStationId, isDefaultStation, isMultiStation, stationStreamPort } from "@/lib/stations";

/** Prohlížeč posílá mono s16le v 44.1 kHz (převzorkuje si sám). */
const PREBUFFER_SEC = 0.15;
/** Víc v bufferu = klient posílá rychleji než mixer čte → zahodit staré. */
const MAX_BUFFER_SEC = 0.6;
const STALE_MS = 1500;

/**
 * Mikrofon moderátora — malý jitter buffer mezi WebSocketem a mixerem.
 */
export class MicInput {
  private chunks: Int16Array[] = [];
  private head = 0;
  private buffered = 0;
  private started = false;
  private lastDataAt = 0;
  connected = true;

  push(data: Buffer): void {
    const samples = Math.floor(data.length / 2);
    if (!samples) return;
    // Hromadná kopie bajtů místo readInt16LE po vzorcích (stejně jako pcm-deck předpokládá LE hosta).
    const copy = new Int16Array(samples);
    new Uint8Array(copy.buffer).set(data.subarray(0, samples * 2));
    this.chunks.push(copy);
    this.buffered += samples;
    this.lastDataAt = Date.now();

    const max = SAMPLE_RATE * MAX_BUFFER_SEC;
    while (this.buffered > max && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!;
      this.buffered -= dropped.length - this.head;
      this.head = 0;
    }
  }

  /** Mikrofon je připojený a posílá data. */
  get active(): boolean {
    return this.connected && Date.now() - this.lastDataAt < STALE_MS;
  }

  /** Vrátí `n` vzorků (-1…1). Při podtečení doplní ticho. */
  read(n: number): Float32Array {
    const out = new Float32Array(n);
    if (!this.started) {
      if (this.buffered < SAMPLE_RATE * PREBUFFER_SEC) return out;
      this.started = true;
    }
    let i = 0;
    while (i < n && this.chunks.length) {
      const chunk = this.chunks[0]!;
      while (i < n && this.head < chunk.length) {
        out[i++] = chunk[this.head++]! / 32768;
      }
      if (this.head >= chunk.length) {
        this.chunks.shift();
        this.head = 0;
      }
    }
    this.buffered = Math.max(0, this.buffered - i);
    // Buffer došel — znovu nabrat zásobu, ať hlas necuká.
    if (i < n) this.started = false;
    return out;
  }
}

// ───────── vstupenka pro WebSocket (prohlížeč neumí poslat Authorization) ─────────

/** Krátká platnost: vstupenka se použije hned po vyzvednutí. */
const TICKET_TTL_SEC = 20;

export type MicTicketScope = "mic" | "monitor";

function ticketSecret(stationId: string): string | null {
  return getBrokerSecret(stationId) ?? null;
}

/**
 * Podpis zahrnuje účel a (u jiné než výchozí stanice) i id stanice — vstupenka do studia jedné
 * stanice neotevře mikrofon druhé. Výchozí stanice má podpis beze změny.
 */
function signTicket(secret: string, scope: MicTicketScope, exp: number, nonce: string, stationId: string): string {
  const prefix = isDefaultStation(stationId) ? "" : `${stationId}|`;
  return createHmac("sha256", secret).update(`${prefix}${scope}:${exp}:${nonce}`).digest("base64url");
}

/** Vstupenka je jeden řetězec `exp.nonce.podpis`; podpis zahrnuje účel (mic / monitor). */
export function makeMicTicket(scope: MicTicketScope = "mic", stationId: string = currentStationId()): string {
  const secret = ticketSecret(stationId);
  const exp = Math.floor(Date.now() / 1000) + TICKET_TTL_SEC;
  const nonce = randomBytes(12).toString("base64url");
  if (!secret) return `${exp}.${nonce}.dev`;
  return `${exp}.${nonce}.${signTicket(secret, scope, exp, nonce, stationId)}`;
}

/** Použité nonce do expirace (jednorázovost). Hlídá se jen v procesu, který vstupenky ověřuje. */
const usedNonces = new Map<string, number>();
const MAX_USED_NONCES = 5000;

function consumeNonce(nonce: string, exp: number): boolean {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [n, e] of usedNonces) {
    if (e < nowSec) usedNonces.delete(n);
    else break; // vkládáno zhruba podle expirace
  }
  if (usedNonces.has(nonce)) return false;
  if (usedNonces.size >= MAX_USED_NONCES) return false;
  usedNonces.set(nonce, exp);
  return true;
}

export function verifyMicTicket(ticket: string | null, scope: MicTicketScope = "mic", stationId: string = currentStationId()): boolean {
  const secret = ticketSecret(stationId);
  if (!secret) return true; // vývoj bez BROKER_SECRET — stejně jako zbytek API brokeru
  if (!ticket || ticket.length > 200) return false;
  const [expRaw, nonce, sig, extra] = ticket.split(".");
  const exp = Number(expRaw);
  if (extra !== undefined || !nonce || !sig || !Number.isInteger(exp)) return false;
  if (exp < Math.floor(Date.now() / 1000)) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(signTicket(secret, scope, exp, nonce, stationId));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  return consumeNonce(nonce, exp);
}

export function getMicPort(stationId: string = currentStationId()): number {
  return stationStreamPort(stationId);
}

/** Dotaz `station=<id>` pro WebSocket přes startér (jen víc stanic a jiná než výchozí). */
export function micStationQuery(stationId: string = currentStationId()): string {
  return isMultiStation() && !isDefaultStation(stationId) ? `&station=${encodeURIComponent(stationId)}` : "";
}

/** Kam se prohlížeč ve studiu připojí. Za proxy nastav RADIO_MIC_WS_URL. */
/**
 * Mikrofon jde přes stejný port jako web (startér index.js přeposílá /mic
 * na broadcaster) — typicky hosting s jedním portem (Pterodactyl).
 */
export function isMicSameOrigin(): boolean {
  return process.env.RADIO_MIC_PROXY === "1" && !process.env.RADIO_MIC_WS_URL?.trim();
}

export function getMicWsUrl(requestHost?: string | null, stationId: string = currentStationId()): string {
  const explicit = (isDefaultStation(stationId) ? process.env.RADIO_MIC_WS_URL : stationEnvMic(stationId))?.trim();
  if (explicit) return explicit;
  if (isMicSameOrigin() && requestHost) return `ws://${requestHost}/mic`;
  const raw = (requestHost ?? "127.0.0.1").replace(/:\d+$/, "");
  // Broadcaster poslouchá na 127.0.0.1 — "localhost" by mohl vést na ::1.
  const hostname = raw === "localhost" ? "127.0.0.1" : raw;
  return `ws://${hostname}:${getMicPort(stationId)}/mic`;
}

function stationEnvMic(stationId: string): string | undefined {
  return process.env[`RADIO_MIC_WS_URL_${stationId.toUpperCase().replace(/-/g, "_")}`];
}
