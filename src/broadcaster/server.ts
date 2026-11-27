import http, {
  type IncomingMessage,
  type ServerResponse,
  type Server,
} from "node:http";
import { createReadStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { pipeline } from "node:stream";
import { IcyStreamEncoder, icyMetaInterval } from "@/lib/icy-stream";
import {
  getIcecastListenUrl,
  getIcecastSecretProblem,
  isIcecastEnabled,
  waitForIcecastReady,
} from "@/lib/icecast-config";
import {
  fetchIcecastListeners,
  getCachedIcecastListeners,
} from "@/lib/icecast-stats";
import { IcecastSource } from "@/lib/icecast-source";
import { getStreamPort } from "@/lib/radio-broker";
import { QUEUE_DISPLAY_SIZE } from "@/lib/radio-playlist";
import { areSongRequestsEnabled } from "@/lib/song-requests";
import { getRadioEngine, type RadioStatus } from "@/lib/radio-engine";
import {
  refreshBroadcastLock,
  tryAcquireBroadcastLock,
} from "@/lib/radio-state";
import { verifyBrokerRequest } from "@/lib/broker-auth";
import { deleteLibraryTrack, getDataDir, getDownloadsDir, isTrackId, readTrackInfo } from "@/lib/library";
import { pruneFailedTracks } from "@/lib/prune";
import path from "node:path";
import { verifyMicTicket } from "@/lib/mic-input";
import { voiceNotePath } from "@/lib/voice-notes";
import { WsConnection } from "@/lib/ws-lite";
import type { Duplex } from "node:stream";
import { getStationConfig } from "@/lib/station-config";
import { startBackupScheduler } from "@/lib/backup-scheduler";
import { c, installConsoleFormat, radioLog } from "@/lib/radio-log";
import { formatBitrateKbps, type StreamFormat } from "@/lib/stream-encoder";
import { startRadioWatchdog, stopRadioWatchdog } from "@/lib/watchdog";
import { LISTENER_KEY_HEADER, streamListenerKey } from "@/lib/listener-keys";
import { noteListenerKey } from "@/lib/listener-stats";

type SseClient = ServerResponse;

type StreamClient = {
  res: ServerResponse;
  icy: IcyStreamEncoder | null;
  closed: boolean;
};

const sseClients = new Set<SseClient>();
const streamClients = new Set<StreamClient>();
let httpServer: Server | null = null;
let lockTimer: ReturnType<typeof setInterval> | null = null;
let lastIcyTitle = "";
let icecastSource: IcecastSource | null = null;
let icecastStatsTimer: ReturnType<typeof setInterval> | null = null;
let detachIcecastSink: (() => void) | null = null;
let lastReportedIcecastListeners = -1;

function withStreamMeta(status: RadioStatus): RadioStatus & {
  streamUrl: string;
  icecastLive: boolean;
} {
  const icecastLive = Boolean(icecastSource?.isConnected);
  if (isIcecastEnabled() && icecastLive) {
    return {
      ...status,
      listeners: getCachedIcecastListeners(),
      streamUrl: getIcecastListenUrl(),
      icecastLive: true,
    };
  }
  return { ...status, streamUrl: "/stream", icecastLive: false };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

/** Strop těla požadavku (hlasovka v base64 má jednotky MB) — ochrana paměti. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Tělo požadavku je příliš velké."));
        return;
      }
      chunks.push(Buffer.from(c));
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Soubor → odpověď; chyba čtení ani předčasné odpojení klienta nenechá otevřený deskriptor. */
function pipeFile(file: string, res: ServerResponse, onDone?: () => void): void {
  pipeline(createReadStream(file), res, () => onDone?.());
}

/** SSE klient, který nečte (mrtvé spojení bez FIN), by jinak hromadil zprávy v paměti. */
const SSE_MAX_PENDING = 256 * 1024;
/** Strop souběžných SSE klientů v broadcasteru (web drží jedno spojení na posluchače). */
const SSE_MAX_CLIENTS = Number(process.env.RADIO_SSE_MAX) > 0 ? Number(process.env.RADIO_SSE_MAX) + 200 : 1000;

function pushSse(status: ReturnType<ReturnType<typeof getRadioEngine>["getStatus"]>): void {
  const enriched = withStreamMeta(status);
  const payload = `data: ${JSON.stringify(enriched)}\n\n`;
  for (const client of sseClients) {
    if (client.writableLength > SSE_MAX_PENDING) {
      sseClients.delete(client);
      client.destroy();
      continue;
    }
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }

  const title = getRadioEngine().getIcyTitle();
  const art = getRadioEngine().getIcyArt();
  if (`${title}|${art}` !== lastIcyTitle) {
    lastIcyTitle = `${title}|${art}`;
    icecastSource?.setTitle(title);
    for (const client of streamClients) {
      if (client.closed || !client.icy) continue;
      client.icy.setTitle(title, art);
    }
  }
}

/** Klient, který nepřevezme data po tuto dobu, se odpojí (zombie / nečtoucí spojení). */
const STREAM_STALL_MS = Number(process.env.RADIO_STREAM_STALL_MS) > 0 ? Number(process.env.RADIO_STREAM_STALL_MS) : 20_000;

async function writeChunk(res: ServerResponse, chunk: Buffer): Promise<void> {
  if (!res.writable) return;
  const ok = res.write(chunk);
  if (!ok) {
    // Čekat na "drain" — ale i na "close", jinak by pumpa po odpojení pomalého
    // klienta visela navždy (drain už nikdy nepřijde). Bez odběru dat > STREAM_STALL_MS → chyba (odpojit).
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Klient nečte data."));
      }, STREAM_STALL_MS);
      const done = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        clearTimeout(timer);
        res.off("drain", done);
        res.off("close", done);
      };
      res.on("drain", done);
      res.on("close", done);
    });
  }
}

function isLocalAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.replace(/^::ffff:/, "");
  return a === "127.0.0.1" || a === "::1" || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
}

/**
 * Unikátní posluchači za den: klíč od webové vrstvy (hlavička) věříme jen z lokální sítě,
 * jinak (přímé spojení) se bere IP+UA ze socketu. Do paměti jde jen přesolený otisk.
 */
function noteStreamListener(req: IncomingMessage): void {
  try {
    const remote = req.socket.remoteAddress;
    const header = req.headers[LISTENER_KEY_HEADER];
    const fromProxy = typeof header === "string" && header.length > 0 && header.length <= 128 && isLocalAddress(remote);
    if (fromProxy) {
      noteListenerKey(header);
    } else if (remote && !isLocalAddress(remote)) {
      noteListenerKey(streamListenerKey(remote, String(req.headers["user-agent"] ?? "")));
    }
  } catch {
    // statistika nesmí shodit stream
  }
}

function handleStream(
  req: IncomingMessage,
  res: ServerResponse,
  format: StreamFormat = "mp3",
): void {
  const engine = getRadioEngine();
  if (format !== "mp3" && !engine.hasFormat(format) && !engine.hasFormat("aac")) {
    sendJson(res, 404, { error: "AAC stream je vypnutý (RADIO_AAC=0)." });
    return;
  }
  if (format === "mp3" && isIcecastEnabled() && icecastSource?.isConnected) {
    const listenUrl = getIcecastListenUrl();
    res.writeHead(302, {
      Location: listenUrl,
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(`Přesměrování na Icecast: ${listenUrl}`);
    return;
  }

  noteStreamListener(req);

  const station = getStationConfig();
  const wantsIcy =
    String(req.headers["icy-metadata"] ?? "").toLowerCase() === "1";

  const webPort = process.env.PORT ?? "8787";
  const headers: Record<string, string> = {
    "Content-Type": format === "mp3" ? "audio/mpeg" : "audio/aac",
    "Cache-Control": "no-cache, no-store, must-revalidate, private",
    Pragma: "no-cache",
    Expires: "0",
    Connection: "keep-alive",
    "Transfer-Encoding": "chunked",
    "Access-Control-Allow-Origin": "*",
    "Accept-Ranges": "none",
    "icy-name": station.name,
    "icy-genre": "Various",
    "icy-br": String(formatBitrateKbps(format)),
    "icy-url": `http://127.0.0.1:${webPort}/player`,
    "icy-pub": "1",
  };

  if (wantsIcy) {
    headers["icy-metaint"] = String(icyMetaInterval());
  }

  res.writeHead(200, headers);

  const socket = res.socket;
  socket?.setNoDelay(true);
  socket?.setTimeout(0);

  const icy = wantsIcy ? new IcyStreamEncoder() : null;
  if (icy) icy.setTitle(engine.getIcyTitle(), engine.getIcyArt());

  const client: StreamClient = { res, icy, closed: false };
  streamClients.add(client);

  // ?burst=N — kolik sekund zvuku poslat hned (přehrávač při změně kvality).
  const burstRaw = Number(new URL(req.url ?? "/", "http://x").searchParams.get("burst"));
  const body = engine.subscribe(
    format,
    Number.isFinite(burstRaw) && burstRaw > 0 ? Math.min(burstRaw, 8) : undefined,
  );
  const reader = body.getReader();

  const pump = (): void => {
    reader
      .read()
      .then(async ({ done, value }) => {
        if (client.closed || done) {
          if (!client.closed) res.end();
          return;
        }
        if (value) {
          const buf = Buffer.from(value);
          try {
            if (icy) {
              for (const part of icy.encode(buf)) {
                await writeChunk(res, part);
              }
            } else {
              await writeChunk(res, buf);
            }
          } catch {
            // Chyba zápisu / klient nečte > STREAM_STALL_MS → spojení zrušit.
            client.closed = true;
            streamClients.delete(client);
            reader.cancel().catch(() => {});
            res.destroy();
            return;
          }
        }
        pump();
      })
      .catch(() => {
        client.closed = true;
        streamClients.delete(client);
        if (!res.writableEnded) res.end();
      });
  };

  pump();

  const cleanup = () => {
    client.closed = true;
    streamClients.delete(client);
    reader.cancel().catch(() => {});
  };

  req.on("close", cleanup);
  res.on("close", cleanup);
}

function handleEvents(_req: IncomingMessage, res: ServerResponse): void {
  if (sseClients.size >= SSE_MAX_CLIENTS) {
    res.writeHead(503, { "Retry-After": "30", "Cache-Control": "no-store" });
    res.end("Příliš mnoho SSE spojení.");
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });

  sseClients.add(res);
  res.write(`data: ${JSON.stringify(withStreamMeta(getRadioEngine().getStatus()))}\n\n`);

  let stuck = 0;
  const keepAlive = setInterval(() => {
    // Fronta se mezi dvěma keepalive (2× 25 s) nevyprázdnila → klient nečte, odpojit.
    stuck = res.writableLength > 0 ? stuck + 1 : 0;
    if (stuck >= 2) {
      clearInterval(keepAlive);
      sseClients.delete(res);
      res.destroy();
      return;
    }
    try {
      res.write(": keepalive\n\n");
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(res);
    }
  }, 25_000);

  res.on("close", () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const engine = getRadioEngine();

  const isControlRoute =
    (req.method === "POST" &&
      url.pathname !== "/request" &&
      !url.pathname.startsWith("/request/")) ||
    url.pathname === "/transition-preview" ||
    url.pathname === "/queue/full" ||
    url.pathname === "/stats" ||
    url.pathname === "/requests/moderation" ||
    url.pathname === "/break/beds" ||
    url.pathname === "/requests/voice" ||
    url.pathname === "/listener-stats" ||
    url.pathname === "/ai-dj" ||
    url.pathname === "/activities/moderation" ||
    url.pathname === "/schedule";

  if (isControlRoute && !verifyBrokerRequest(req)) {
    sendJson(res, 401, { error: "Neautorizováno." });
    return;
  }

  if (req.method === "GET" && url.pathname === "/stream") {
    handleStream(req, res, "mp3");
    return;
  }

  if (req.method === "GET" && url.pathname === "/stream.aac") {
    handleStream(req, res, "aac");
    return;
  }

  if (req.method === "GET" && url.pathname === "/stream.hi.aac") {
    handleStream(req, res, "aac-hi");
    return;
  }

  if (req.method === "GET" && url.pathname === "/stream.lo.aac") {
    handleStream(req, res, "aac-lo");
    return;
  }

  if (req.method === "GET" && url.pathname === "/queue/full") {
    sendJson(res, 200, { items: await engine.getStudioQueue(), now: engine.getNowTempo() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/stats/reset") {
    sendJson(res, 200, await engine.resetPlayStats());
    return;
  }

  if (req.method === "GET" && url.pathname === "/stats") {
    sendJson(res, 200, await engine.getLibraryStats());
    return;
  }

  // Zdraví skladby ze studia: povolit / zrušit povolení / znovu zkontrolovat.
  if (req.method === "POST" && url.pathname === "/stats/health") {
    try {
      const body = JSON.parse(await readBody(req)) as { uuid?: string; action?: string };
      const uuid = body.uuid?.trim();
      const action = body.action;
      if (!isTrackId(uuid) || (action !== "allow" && action !== "block" && action !== "recheck")) {
        sendJson(res, 400, { error: "Chybí uuid nebo akce (allow / block / recheck)." });
        return;
      }
      const out = await engine.trackHealthAction(uuid, action);
      sendJson(res, out.ok ? 200 : 400, out);
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  if (
    req.method === "POST" &&
    (url.pathname === "/queue/next" || url.pathname === "/queue/move")
  ) {
    try {
      const body = JSON.parse(await readBody(req)) as { uuid?: string; toIndex?: number };
      const uuid = body.uuid?.trim();
      if (!isTrackId(uuid)) {
        sendJson(res, 400, { error: "Chybí nebo neplatné uuid." });
        return;
      }
      const ok =
        url.pathname === "/queue/next"
          ? await engine.playNext(uuid)
          : await engine.moveInQueue(uuid, Number(body.toIndex ?? 0));
      sendJson(res, ok ? 200 : 400, ok ? { ok } : { ok, error: "Akce se nepovedla." });
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/status") {
    const status = withStreamMeta(engine.getStatus());
    if (isIcecastEnabled()) {
      status.listeners = await fetchIcecastListeners();
    }
    sendJson(res, 200, status);
    return;
  }

  if (req.method === "GET" && url.pathname === "/events") {
    handleEvents(req, res);
    return;
  }

  if (req.method === "POST" && url.pathname === "/skip") {
    engine.skip();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "POST" && url.pathname === "/play") {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as { uuid?: string };
      const uuid = body.uuid?.trim();
      if (!isTrackId(uuid)) {
        sendJson(res, 400, { error: "Chybí nebo neplatné uuid." });
        return;
      }
      engine.playNow(uuid);
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/queue") {
    const limit = Math.min(
      QUEUE_DISPLAY_SIZE,
      Number(url.searchParams.get("limit") ?? QUEUE_DISPLAY_SIZE) || QUEUE_DISPLAY_SIZE,
    );
    const preview = await engine.getQueuePreview(limit);
    sendJson(res, 200, preview);
    return;
  }

  if (req.method === "GET" && url.pathname === "/library") {
    const tracks = await engine.getLibrary();
    sendJson(res, 200, { requests: areSongRequestsEnabled(), tracks });
    return;
  }

  if (req.method === "GET" && url.pathname === "/requests") {
    if (!areSongRequestsEnabled()) {
      sendJson(res, 200, { enabled: false, tracks: [], pending: 0 });
      return;
    }
    const search = url.searchParams.get("search") ?? undefined;
    const limit = Math.min(60, Number(url.searchParams.get("limit") ?? 40) || 40);
    const tracks = await engine.getRequestableTracks(search, limit);
    sendJson(res, 200, {
      enabled: true,
      tracks,
      pending: engine.getStatus().requestsPending,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/request") {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as {
        uuid?: string;
        from?: unknown;
        message?: unknown;
        voice?: unknown;
      };
      const uuid = body.uuid?.trim();
      if (!isTrackId(uuid)) {
        sendJson(res, 400, { error: "Chybí nebo neplatné uuid." });
        return;
      }
      const result = await engine.submitListenerRequest({
        uuid,
        from: body.from,
        message: body.message,
        voice: body.voice,
      });
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  // Týdenní žebříček kvízu a otázka dne (veřejné čtení).
  if (req.method === "GET" && url.pathname === "/activities") {
    sendJson(res, 200, engine.getActivities());
    return;
  }

  // Studio: kontrola odpovědí, tipů a žebříčku.
  if (req.method === "GET" && url.pathname === "/activities/moderation") {
    sendJson(
      res,
      200,
      engine.getActivityModeration({
        limit: url.searchParams.get("limit"),
        offset: url.searchParams.get("offset"),
      }),
    );
    return;
  }
  if (req.method === "POST" && url.pathname === "/activities/moderate") {
    try {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const result = engine.moderateActivity({
        target: body.target,
        id: body.id,
        hidden: body.hidden,
        action: body.action,
      });
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { ok: false, error: "Neplatný JSON." });
    }
    return;
  }

  // Upozornění na kvíz: veřejný klíč (GET) a přihlášení / odhlášení odběru (POST přes broker).
  if (req.method === "GET" && url.pathname === "/push") {
    sendJson(res, 200, { publicKey: await engine.push.publicKey() });
    return;
  }
  if (req.method === "POST" && url.pathname === "/push") {
    try {
      const body = JSON.parse(await readBody(req)) as { endpoint?: unknown; off?: unknown; site?: unknown };
      if (typeof body.endpoint !== "string") {
        sendJson(res, 400, { ok: false, error: "Chybí odběr." });
        return;
      }
      if (body.off === true) {
        await engine.push.unsubscribe(body.endpoint);
        sendJson(res, 200, { ok: true });
        return;
      }
      const result = await engine.push.subscribe(
        body.endpoint,
        typeof body.site === "string" ? body.site : undefined,
      );
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { ok: false, error: "Neplatný JSON." });
    }
    return;
  }

  // Odpověď na otázku dne z webu (přes podepsaný broker).
  if (req.method === "POST" && url.pathname === "/activities/answer") {
    try {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const result = engine.answerQuestion({
        name: body.name,
        text: body.text,
        voter: body.voter,
        net: body.net,
      });
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { ok: false, error: "Neplatný JSON." });
    }
    return;
  }

  // Tip do kvízu z webu (přes podepsaný broker — voter je otisk IP posluchače).
  if (req.method === "POST" && url.pathname === "/quiz") {
    try {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const result = engine.submitQuizAnswer({
        id: body.id,
        name: body.name,
        year: body.year,
        answer: body.answer,
        voter: body.voter,
        net: body.net,
      });
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { ok: false, error: "Neplatný JSON." });
    }
    return;
  }

  // Hlasovka k přání — jen pro studio (přehrání do sluchátek).
  if (req.method === "GET" && url.pathname === "/requests/voice") {
    const file = voiceNotePath(url.searchParams.get("id") ?? "");
    if (!file) {
      sendJson(res, 404, { error: "Hlasovka nenalezena." });
      return;
    }
    res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=3600" });
    // pipeline: chyba čtení (soubor mezitím smazán) neshodí proces nezachyceným "error".
    pipeFile(file, res);
    return;
  }

  if (req.method === "POST" && url.pathname === "/requests/play-voice") {
    try {
      const body = JSON.parse(await readBody(req)) as { id?: string; stop?: boolean };
      if (body.stop) {
        engine.stopVoiceNote();
        sendJson(res, 200, { ok: true });
        return;
      }
      const result = await engine.playVoiceNote(String(body.id ?? ""));
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/moderator") {
    try {
      const body = JSON.parse(await readBody(req)) as { name?: unknown };
      const result = engine.setModerator(body.name);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/ticker") {
    try {
      const body = JSON.parse(await readBody(req)) as { messages?: unknown };
      const result = engine.setTickerMessages(body.messages);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  if (url.pathname === "/ai-dj" && req.method === "GET") {
    sendJson(res, 200, engine.getAiDjState());
    return;
  }

  if (url.pathname === "/ai-dj" && req.method === "POST") {
    try {
      sendJson(res, 200, await engine.setAiDjSettings(JSON.parse(await readBody(req))));
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  if (url.pathname === "/ai-dj/now" && req.method === "POST") {
    // Studio: {"quiz":"year"|"artist"} = kvíz na další písničku.
    // {"focus":"sport"|…} = vstup na zvolené téma.
    let quiz: "year" | "artist" | undefined;
    let focus: "music" | "vibe" | "time-weather" | "news" | "sport" | "trivia" | "invite" | "chat" | undefined;
    let draft = false;
    try {
      const body = JSON.parse((await readBody(req)) || "{}") as {
        quiz?: unknown;
        focus?: unknown;
        draft?: unknown;
      };
      draft = body.draft === true;
      if (body.quiz === "year" || body.quiz === "artist") quiz = body.quiz;
      if (
        body.focus === "music" ||
        body.focus === "vibe" ||
        body.focus === "time-weather" ||
        body.focus === "news" ||
        body.focus === "sport" ||
        body.focus === "trivia" ||
        body.focus === "invite" ||
        body.focus === "chat"
      )
        focus = body.focus;
    } catch {
      // prázdné tělo = běžný vstup
    }
    const result = await engine.aiDjNow({ quiz, focus, draft });
    sendJson(res, result.ok ? 200 : 400, result);
    return;
  }

  if (url.pathname === "/ai-dj/draft" && req.method === "POST") {
    // Studio: {"id","lines":[…]} = schválit (upravený) návrh, {"id","discard":true} = zahodit.
    let body: { id?: unknown; lines?: unknown; discard?: unknown } = {};
    try {
      body = JSON.parse((await readBody(req)) || "{}") as typeof body;
    } catch {
      sendJson(res, 400, { ok: false, error: "Neplatný požadavek." });
      return;
    }
    const result = await engine.aiDjDraft(body);
    sendJson(res, result.ok ? 200 : 400, result);
    return;
  }

  if (req.method === "GET" && url.pathname === "/listener-stats") {
    sendJson(res, 200, engine.getListenerStats());
    return;
  }

  if (url.pathname === "/schedule") {
    if (req.method === "GET") {
      sendJson(res, 200, { entries: engine.getSchedule() });
      return;
    }
    if (req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req)) as { entries?: unknown };
        const result = await engine.setSchedule(body.entries);
        sendJson(res, result.ok ? 200 : 400, result);
      } catch {
        sendJson(res, 400, { error: "Neplatný JSON." });
      }
      return;
    }
  }

  if (req.method === "GET" && url.pathname === "/break/beds") {
    sendJson(res, 200, { beds: engine.getBedOptions() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/break") {
    try {
      const body = JSON.parse(await readBody(req)) as {
        action?: string;
        bed?: unknown;
        bedLevelDb?: unknown;
      };
      const result = await engine.controlBreak(String(body.action ?? ""), body);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  // Posluchač se ptá na stav svých přání (zná jen svoje id).
  if (req.method === "GET" && url.pathname === "/requests/status") {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
    sendJson(res, 200, { requests: engine.getRequestStatuses(ids) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/requests/moderation") {
    sendJson(res, 200, engine.getModerationList());
    return;
  }

  if (req.method === "POST" && url.pathname === "/requests/decide") {
    try {
      const body = JSON.parse(await readBody(req)) as { id?: string; approve?: boolean };
      if (typeof body.id !== "string" || typeof body.approve !== "boolean") {
        sendJson(res, 400, { error: "Chybí id nebo rozhodnutí." });
        return;
      }
      const result = await engine.decideRequest(body.id, body.approve);
      sendJson(res, result.ok ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/queue/remove") {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as { uuid?: string };
      const uuid = body.uuid?.trim();
      if (!isTrackId(uuid)) {
        sendJson(res, 400, { error: "Chybí nebo neplatné uuid." });
        return;
      }
      const ok = await engine.removeFromQueue(uuid);
      sendJson(res, ok ? 200 : 404, { ok });
    } catch {
      sendJson(res, 400, { error: "Neplatný JSON." });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/test-transition") {
    engine.testTransition();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "POST" && url.pathname === "/test-midsong") {
    engine.testMidsong();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "GET" && url.pathname === "/transition-preview") {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    const previewPath = await engine.renderTransitionPreview(from, to);
    if (!previewPath) {
      sendJson(res, 400, { error: "Nelze vygenerovat náhled přechodu." });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Cache-Control": "no-store",
      Connection: "close",
    });

    // pipeline zavře soubor i při odpojení klienta (pipe() by ho nechal otevřený
    // a na Windows by unlink selhal) a při chybě čtení ukončí odpověď.
    pipeFile(previewPath, res, () => {
      void unlink(previewPath).catch(() => {});
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true, pid: process.pid });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

async function shutdown(): Promise<void> {
  stopRadioWatchdog();
  if (lockTimer) {
    clearInterval(lockTimer);
    lockTimer = null;
  }
  if (icecastStatsTimer) {
    clearInterval(icecastStatsTimer);
    icecastStatsTimer = null;
  }
  detachIcecastSink?.();
  detachIcecastSink = null;
  await icecastSource?.stop();
  icecastSource = null;

  for (const client of sseClients) {
    try {
      client.end();
    } catch {
      // ignore
    }
  }
  sseClients.clear();
  streamClients.clear();

  if (httpServer) {
    await new Promise<void>((resolve) => {
      httpServer!.close(() => resolve());
    });
    httpServer = null;
  }

  await getRadioEngine().stop();
}

let micConnection: WsConnection | null = null;

/** Mikrofon moderátora ze studia: WebSocket /mic?t=<vstupenka>. */
function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  // HTTP server po "upgrade" odebere ze socketu svůj error listener — ECONNRESET
  // bez posluchače by byl nezachycená výjimka a shodil proces.
  socket.on("error", () => socket.destroy());
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (url.pathname === "/monitor") {
    handleMonitorUpgrade(url, req, socket, head);
    return;
  }
  if (url.pathname !== "/mic") {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return;
  }
  if (!verifyMicTicket(url.searchParams.get("t"), "mic")) {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }

  const engine = getRadioEngine();
  micConnection?.close(4000); // nový moderátor přebírá mikrofon
  const mic = engine.attachMic();
  const conn = WsConnection.accept(req, socket, head, {
    onBinary: (data) => mic.push(data),
    onText: (text) => {
      try {
        engine.setMicSettings(JSON.parse(text) as Record<string, unknown>);
      } catch {
        // neplatné nastavení ignorovat
      }
    },
    onClose: () => {
      engine.detachMic(mic);
      if (micConnection === conn) micConnection = null;
    },
  });
  if (!conn) {
    // Neplatný handshake — mikrofon by jinak zůstal připojený v enginu napořád.
    engine.detachMic(mic);
    return;
  }
  micConnection = conn;
}

/** ~0,7 s zvuku ve frontě socketu = pomalé spojení → raději zahazovat než zpožďovat. */
const MONITOR_MAX_PENDING = 64 * 1024;

/** Přímý odposlech mixu pro studio: WebSocket /monitor?t=<vstupenka>, mono PCM s16le 44,1 kHz. */
function handleMonitorUpgrade(url: URL, req: IncomingMessage, socket: Duplex, head: Buffer): void {
  if (!verifyMicTicket(url.searchParams.get("t"), "monitor")) {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }
  const engine = getRadioEngine();
  let off: (() => void) | null = null;
  const conn = WsConnection.accept(req, socket, head, {
    onClose: () => off?.(),
  });
  if (!conn) return;
  conn.sendText(JSON.stringify({ sampleRate: 44100, listenerDelaySec: engine.getListenerDelaySec() }));
  off = engine.addMonitor((pcm) => {
    if (conn.pendingBytes > MONITOR_MAX_PENDING) return;
    conn.sendBinary(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  });
}

/** Napojí plné API na existující HTTP server a spustí engine na pozadí. */
export function attachBroadcasterEngine(server: Server): void {
  installConsoleFormat();
  httpServer = server;
  server.removeAllListeners("upgrade");
  server.on("upgrade", handleUpgrade);
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, pid: process.pid, booting: false });
      return;
    }
    // Výjimka v enginu (čtení souboru, JSON…) nesmí skončit jako unhandledRejection —
    // to by v Node ≥15 shodilo celý broadcaster.
    handleRequest(req, res).catch((error: unknown) => {
      console.error(`[broadcaster] ${req.method} ${url.pathname} selhal:`, error instanceof Error ? error.message : error);
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { error: "Interní chyba." });
    });
  });

  const port = getStreamPort();
  if (isIcecastEnabled()) {
    radioLog("📡", "Icecast zapnutý", `posluchači: ${getIcecastListenUrl()} (do startu Icecastu :8788/stream)`);
  } else {
    radioLog("📡", "Stream (live)", `http://127.0.0.1:${port}/stream`);
  }
  radioLog("📡", "Status / SSE", `http://127.0.0.1:${port}/events`);

  const engine = getRadioEngine();
  engine.onStatusChange = pushSse;

  const icecastSecretProblem = isIcecastEnabled() ? getIcecastSecretProblem() : null;
  if (icecastSecretProblem) {
    radioLog.err("Icecast vypnut", `${icecastSecretProblem} · stream jede jen přímo z broadcasteru`);
  }

  if (isIcecastEnabled() && !icecastSecretProblem) {
    void (async () => {
      const ready = await waitForIcecastReady(15_000);
      if (!ready) {
        radioLog.warn("Icecast neběží", "stream jede přímo přes http://127.0.0.1:8788/stream");
        return;
      }
      icecastSource = new IcecastSource();
      await icecastSource.start();
      // Sink se napojí vždy: write() zahazuje data, dokud source není připojený,
      // a pozdější reconnect (bez limitu pokusů) pak rovnou dostane zvuk.
      detachIcecastSink = engine.attachSink((chunk) => {
        icecastSource?.write(Buffer.from(chunk));
      });
      icecastStatsTimer = setInterval(() => {
        void fetchIcecastListeners().then((count) => {
          if (count === lastReportedIcecastListeners) return;
          lastReportedIcecastListeners = count;
          pushSse(engine.getStatus());
        });
      }, 5_000);
    })();
  }

  radioLog("⏳", c.dim("Načítám knihovnu a spouštím engine…"));
  void engine
    .start()
    .then(() => {
      radioLog.ok("Engine běží — vysílám");
      startBackupScheduler();
      void runFailedPrune();
    })
    .catch((error: unknown) => {
      // Nevysílá se, ale ne schválně → za 30 s řízený restart (s limitem restartů za hodinu).
      const msg = error instanceof Error ? error.message : String(error);
      radioLog.err(`ENGINE NENASTARTOVAL: ${msg.slice(0, 200)}`, "za 30 s zkusím řízený restart procesu");
      setTimeout(() => {
        void startRadioWatchdog(engine).restart("start", `engine nenastartoval (${msg})`);
      }, 30_000).unref();
    })
    // Hlídač vysílání (watchdog.ts) — sám nic nedělá, dokud engine nevysílá.
    .finally(() => startRadioWatchdog(engine));
}

/** @deprecated použij scripts/broadcaster.ts bootstrap */
/** Při startu (max 1× / 24 h, vypnutí RADIO_PRUNE_FAILED=0): smaže staré failed skladby bez audia. */
async function runFailedPrune(): Promise<void> {
  try {
    const n = await pruneFailedTracks({
      libraryDir: getDownloadsDir(),
      markerFile: path.join(getDataDir(), "prune-failed.json"),
      readInfo: readTrackInfo,
      remove: deleteLibraryTrack,
    });
    if (n !== null) radioLog("🧹", c.dim(`Úklid failed skladeb: smazáno ${n}`));
  } catch (err) {
    console.warn("[prune] úklid failed skladeb selhal:", err);
  }
}

export async function startBroadcaster(): Promise<void> {
  console.log("[broadcaster] Spouštím…");

  const locked = await tryAcquireBroadcastLock();
  if (!locked) {
    console.error("[broadcaster] Jiný broadcaster už běží (lock).");
    process.exit(1);
  }

  lockTimer = setInterval(() => {
    void refreshBroadcastLock();
  }, 15_000);

  const port = getStreamPort();
  httpServer = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer!.once("error", reject);
    httpServer!.listen(port, "127.0.0.1", () => resolve());
  });

  await attachBroadcasterEngine(httpServer);

  const onSignal = () => {
    void shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}
