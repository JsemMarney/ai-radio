/**
 * Sdílené SSE spojení na broadcaster: JEDNO upstream `/events` na stanici, události se rozesílají
 * všem posluchačům té stanice (fan-out). Dřív měl každý posluchač vlastní spojení na broker
 * (N posluchačů = N spojení + N× serializace stavu v broadcasteru).
 *
 * Chování pro klienta zůstává: hned po připojení dostane poslední stav (broker posílá celé
 * snímky stavu, takže poslední událost = aktuální stav), heartbeat `: hb` po 20 s, při výpadku
 * brokeru `offline` a opakované připojení s odstupem. Klient, který nečte déle než 30 s, se odpojí.
 * Upstream se zavře LINGER_MS po odchodu posledního posluchače (reload stránky ho nezruší).
 * Stav je na globalThis (jedna kopie pro celý proces, i když Next modul načte víckrát).
 */
import { brokerStream } from "@/lib/radio-broker";

type Client = { controller: ReadableStreamDefaultController<Uint8Array>; stalledAt: number; close: () => void };
type Hub = {
  station: string;
  clients: Set<Client>;
  /** Poslední celá událost (`data: …\n\n`) — dostane ji každý nový posluchač. */
  last: Uint8Array | null;
  abort: AbortController;
  heartbeat: ReturnType<typeof setInterval>;
  linger: ReturnType<typeof setTimeout> | null;
};

/** Klient, který nečte déle než tohle, se odpojí (data by se jinak hromadila v paměti). */
const STALL_MS = 30_000;
/** Broker mlčí déle než tohle (keepalive chodí po 25 s) → spojení je mrtvé, připojit znovu. */
const BROKER_IDLE_MS = 70_000;
const HEARTBEAT_MS = 20_000;
const LINGER_MS = Number(process.env.RADIO_SSE_HUB_LINGER_MS) || 15_000;

const encoder = new TextEncoder();
const HB = encoder.encode(": hb\n\n");

const KEY = Symbol.for("ai-radio.sse-hub");
const g = globalThis as unknown as Record<symbol, { hubs: Map<string, Hub>; upstreams: number } | undefined>;
const state = (g[KEY] ??= { hubs: new Map(), upstreams: 0 });

function offlinePayload(): Uint8Array {
  return encoder.encode(
    `data: ${JSON.stringify({
      broadcasting: false,
      nowPlaying: null,
      trackStartedAt: null,
      recentlyPlayed: [],
      listeners: 0,
      queueRemaining: 0,
      offline: true,
    })}\n\n`,
  );
}

/** Pošle klientovi; nečtoucí klient se po STALL_MS odpojí (do té doby se fronta drží — snímky jsou malé). */
function deliver(c: Client, bytes: Uint8Array, now = Date.now()): void {
  if ((c.controller.desiredSize ?? 0) <= 0) {
    if (!c.stalledAt) c.stalledAt = now;
    else if (now - c.stalledAt > STALL_MS) return c.close();
    if (bytes === HB) return; // heartbeat do plné fronty nemá smysl
  } else c.stalledAt = 0;
  try {
    c.controller.enqueue(bytes);
  } catch {
    c.close();
  }
}

function broadcast(hub: Hub, bytes: Uint8Array): void {
  for (const c of hub.clients) deliver(c, bytes);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Smyčka upstreamu stanice: čte /events z brokeru, dělí na celé události a rozesílá. */
async function runUpstream(hub: Hub): Promise<void> {
  const { signal } = hub.abort;
  const decoder = new TextDecoder();
  let attempt = 0;
  while (!signal.aborted) {
    const res = await brokerStream("/events", { station: hub.station, signal });
    if (signal.aborted) {
      res.body?.cancel().catch(() => {});
      break;
    }
    if (res.ok && res.body) {
      state.upstreams++;
      attempt = 0;
      const reader = res.body.getReader();
      let buf = "";
      let idle: ReturnType<typeof setTimeout> | null = null;
      const armIdle = () => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => reader.cancel().catch(() => {}), BROKER_IDLE_MS);
      };
      try {
        armIdle();
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          armIdle();
          buf += decoder.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            // Komentáře (`: keepalive`) brokeru nepřeposílat — klienti mají vlastní heartbeat.
            if (!/^data:/m.test(block)) continue;
            const bytes = encoder.encode(`${block}\n\n`);
            hub.last = bytes;
            broadcast(hub, bytes);
          }
          // Ochrana paměti: nesmyslně dlouhá rozpracovaná událost = rozbité spojení.
          if (buf.length > 2_000_000) break;
        }
      } catch {
        // broker spadl uprostřed streamu (nebo hub končí)
      } finally {
        if (idle) clearTimeout(idle);
        reader.cancel().catch(() => {});
        state.upstreams--;
      }
      if (signal.aborted) break;
      await sleep(1500, signal);
      continue;
    }
    attempt += 1;
    hub.last = offlinePayload();
    broadcast(hub, hub.last);
    await sleep(Math.min(30_000, 2000 * Math.min(attempt, 5)), signal);
  }
}

function getHub(station: string): Hub {
  const existing = state.hubs.get(station);
  if (existing) return existing;
  const created: Hub = {
    station,
    clients: new Set(),
    last: null,
    abort: new AbortController(),
    heartbeat: setInterval(() => {
      for (const c of created.clients) deliver(c, HB);
    }, HEARTBEAT_MS),
    linger: null,
  };
  state.hubs.set(station, created);
  void runUpstream(created)
    .catch(() => {})
    .finally(() => {
      if (created.abort.signal.aborted) return;
      // Nečekaný konec smyčky: zavřít posluchače — EventSource se připojí znovu a vznikne nový hub.
      stopHub(created);
      for (const c of [...created.clients]) c.close();
    });
  return created;
}

function stopHub(hub: Hub): void {
  if (state.hubs.get(hub.station) === hub) state.hubs.delete(hub.station);
  hub.abort.abort();
  clearInterval(hub.heartbeat);
  if (hub.linger) clearTimeout(hub.linger);
}

/**
 * Stream událostí stanice pro jednoho posluchače. `signal` = odchod klienta, `onClose` se zavolá
 * právě jednou (uvolnění slotu v stream-guard).
 */
export function subscribeStationEvents(station: string, signal: AbortSignal | undefined, onClose: () => void): ReadableStream<Uint8Array> {
  let client: Client | null = null;
  let hub: Hub | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", close);
    const h = hub;
    if (h && client && h.clients.delete(client) && !h.clients.size && !h.abort.signal.aborted && !h.linger) {
      h.linger = setTimeout(() => {
        h.linger = null;
        if (!h.clients.size) stopHub(h);
      }, LINGER_MS);
    }
    try {
      client?.controller.close();
    } catch {
      // už zavřeno
    }
    onClose();
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (signal?.aborted) {
          close();
          controller.close();
          return;
        }
        hub = getHub(station);
        if (hub.linger) {
          clearTimeout(hub.linger);
          hub.linger = null;
        }
        client = { controller, stalledAt: 0, close };
        hub.clients.add(client);
        if (hub.last) controller.enqueue(hub.last);
        signal?.addEventListener("abort", close, { once: true });
      },
      cancel() {
        close();
      },
    },
    { highWaterMark: 16 },
  );
}

/** Měření a testy: počet hubů, posluchačů a právě otevřených upstream spojení. */
export function sseHubStats(): { hubs: number; clients: number; upstreams: number } {
  let clients = 0;
  for (const h of state.hubs.values()) clients += h.clients.size;
  return { hubs: state.hubs.size, clients, upstreams: state.upstreams };
}
