import { brokerStream } from "@/lib/radio-broker";
import { acquireSseSlot, clientIp } from "@/lib/stream-guard";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-store",
  Connection: "keep-alive",
} as const;

function offlinePayload(): string {
  return `data: ${JSON.stringify({
    broadcasting: false,
    nowPlaying: null,
    trackStartedAt: null,
    recentlyPlayed: [],
    listeners: 0,
    queueRemaining: 0,
    offline: true,
  })}\n\n`;
}

/** Drží jedno SSE spojení — při výpadku brokera pošle offline a znovu zkusí připojit. */
async function handleGET(request: Request) {
  const slot = acquireSseSlot(clientIp(request));
  if (!slot.ok) {
    return new Response("Příliš mnoho otevřených spojení.", {
      status: 429,
      headers: { "Retry-After": "30", "Cache-Control": "no-store" },
    });
  }
  const encoder = new TextEncoder();
  // Odchod posluchače hned zavře i spojení na broker (jinak by viselo do dalšího keepalive).
  const abort = new AbortController();
  const onClientAbort = () => abort.abort();
  /** Klient, který nečte déle než tohle, se odpojí (data by se jinak hromadila v paměti). */
  const STALL_MS = 30_000;
  /** Broker mlčí déle než tohle (keepalive chodí po 25 s) → spojení je mrtvé, připojit znovu. */
  const BROKER_IDLE_MS = 70_000;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  request.signal?.addEventListener("abort", onClientAbort, { once: true });

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (abort.signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        abort.signal.removeEventListener("abort", done);
        resolve();
      }
      abort.signal.addEventListener("abort", done, { once: true });
    });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let attempt = 0;

      // Heartbeat směrem ke klientovi (drží spojení přes proxy), jen když klient čte.
      heartbeat = setInterval(() => {
        try {
          if ((controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(": hb\n\n"));
        } catch {
          // zavřeno
        }
      }, 20_000);

      /** Počká, až klient přečte frontu; po STALL_MS nečtení vrátí false (odpojit). */
      const waitForReader = async (): Promise<boolean> => {
        let waited = 0;
        while ((controller.desiredSize ?? 0) <= 0) {
          if (abort.signal.aborted) return false;
          if (waited >= STALL_MS) return false;
          await sleep(250);
          waited += 250;
        }
        return true;
      };

      while (!abort.signal.aborted) {
        const res = await brokerStream("/events", { signal: abort.signal });
        if (abort.signal.aborted) {
          res.body?.cancel().catch(() => {});
          break;
        }

        if (res.ok && res.body) {
          attempt = 0;
          const reader = res.body.getReader();
          let idle: ReturnType<typeof setTimeout> | null = null;
          const armIdle = () => {
            if (idle) clearTimeout(idle);
            idle = setTimeout(() => reader.cancel().catch(() => {}), BROKER_IDLE_MS);
          };

          try {
            armIdle();
            while (!abort.signal.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              armIdle();
              if (value?.byteLength) {
                // Pomalý / nečtoucí klient: pumpovat jen při volné frontě, jinak odpojit.
                if (!(await waitForReader())) {
                  abort.abort();
                  break;
                }
                controller.enqueue(value);
              }
            }
          } catch {
            // broker spadl uprostřed streamu (nebo posluchač odešel)
          } finally {
            if (idle) clearTimeout(idle);
            reader.cancel().catch(() => {});
          }

          if (abort.signal.aborted) break;
          await sleep(1500);
          continue;
        }

        attempt += 1;
        try {
          controller.enqueue(encoder.encode(offlinePayload()));
        } catch {
          break;
        }

        const waitMs = Math.min(30_000, 2000 * Math.min(attempt, 5));
        await sleep(waitMs);
      }

      request.signal?.removeEventListener("abort", onClientAbort);
      if (heartbeat) clearInterval(heartbeat);
      slot.release();
      try {
        controller.close();
      } catch {
        // already closed
      }
    },
    cancel() {
      abort.abort();
      if (heartbeat) clearInterval(heartbeat);
      slot.release();
    },
  }, { highWaterMark: 16 });

  return new Response(stream, { headers: SSE_HEADERS });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
