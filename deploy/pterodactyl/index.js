"use strict";
/**
 * Miss Radio — startér pro hosting s jedním portem (Pterodactyl, Node.js egg).
 *
 * Spustí:
 *  1. broadcaster (engine rádia) jako podproces na 127.0.0.1:8788 — s config/stations.json
 *     (víc stanic) jeden podproces na stanici (STATION_ID, vlastní port, log [radio:<id>]),
 *  2. web (Next.js) na přiděleném portu serveru,
 *  3. přeposílání mikrofonu ze studia (WebSocket /mic) na broadcaster.
 *
 * ffmpeg/ffprobe bere z npm balíčků, yt-dlp si při prvním startu stáhne do ./bin.
 */
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { fork } = require("node:child_process");

const ROOT = __dirname;
process.chdir(ROOT);
process.env.NODE_ENV = "production";

// .env / .env.local ze složky serveru (Next je načte i sám, broadcaster taky).
try {
  require("@next/env").loadEnvConfig(ROOT, false, { info() {}, error: console.error });
} catch {
  // @next/env je součástí balíčku next — bez něj jen proměnné z panelu
}

const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 8787);
const log = (...args) => console.log("[start]", ...args);

// ───────── stanice (config/stations.json; chybí / jedna stanice = jako dřív) ─────────

// Společná supervize se scripts/supervise.ts (VPS) — viz station-runner.js vedle tohoto souboru.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const runner = require("./station-runner.js");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ytdlpVerify = require("./ytdlp-verify.js");

const STATIONS = runner.loadStations(ROOT, process.env, log);
const MULTI = STATIONS.length > 1;
const DEFAULT_STATION = STATIONS.find((s) => s.isDefault);
const RADIO_PORT = DEFAULT_STATION.port;
process.env.PORT = String(PORT);
process.env.RADIO_STREAM_PORT = String(RADIO_PORT);
process.env.RADIO_BROKER_URL = process.env.RADIO_BROKER_URL || `http://127.0.0.1:${RADIO_PORT}`;
process.env.RADIO_MIC_PROXY = "1";

// ───────── nástroje ─────────

function resolveBinaryFromPackage(envKey, pkg, pick) {
  if (process.env[envKey]) return;
  try {
    const p = pick(require(pkg));
    if (p && fs.existsSync(p)) {
      try {
        fs.chmodSync(p, 0o755);
      } catch {
        // jen pro čtení — zkusíme i tak
      }
      process.env[envKey] = p;
      log(`${envKey} = ${p}`);
    }
  } catch {
    log(`Balíček ${pkg} chybí — spusť "npm install".`);
  }
}

resolveBinaryFromPackage("FFMPEG_PATH", "ffmpeg-static", (m) => m);
resolveBinaryFromPackage("FFPROBE_PATH", "ffprobe-static", (m) => m.path);

/** yt-dlp jako samostatný soubor (nepotřebuje Python). */
async function ensureYtDlp() {
  if (process.env.YTDLP_PATH && fs.existsSync(process.env.YTDLP_PATH)) return;
  const bin = path.join(ROOT, "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  if (!fs.existsSync(bin)) {
    log("Stahuji yt-dlp (s ověřením SHA-256)…");
    const res = await ytdlpVerify.installVerified(bin, log);
    if (!res.ok) {
      log(`yt-dlp se nepodařilo stáhnout/ověřit (${res.reason}) — import ze Spotify nebude fungovat.`);
      return;
    }
  }
  process.env.YTDLP_PATH = bin;
}

/** Build vznikl na jiném počítači — opravit absolutní cestu projektu. */
function fixBuildPaths() {
  const file = path.join(ROOT, ".next", "required-server-files.json");
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data.appDir !== ROOT) {
      data.appDir = ROOT;
      fs.writeFileSync(file, JSON.stringify(data));
    }
  } catch {
    // soubor chybí — nevadí
  }
}

// ───────── broadcaster(y) — jeden proces na stanici (station-runner.js) ─────────

let shuttingDown = false;

/**
 * Izolace: každá stanice vlastní podproces; pád / restart jedné nesahá na ostatní ani na web.
 * Restart s backoffem, rozestup startů (RADIO_STATION_STAGGER_SEC), hlídání /health a upozornění
 * na Discord s názvem stanice — vše v station-runner.js (stejné jako scripts/supervise.ts).
 */
const supervisor = runner.createSupervisor({
  stations: STATIONS,
  env: process.env,
  root: ROOT,
  log,
  spawn: (station, env, piped) =>
    fork(path.join(ROOT, "dist", "broadcaster.cjs"), [], {
      env,
      stdio: piped ? ["inherit", "pipe", "pipe", "ipc"] : "inherit",
    }),
});

// ───────── web + mikrofon na jednom portu ─────────

/** Max. současně přeposlaných WebSocketů studia (mikrofon + odposlechy) — brzda proti zahlcení. */
const MAX_WS_TUNNELS = Number(process.env.RADIO_MIC_MAX_TUNNELS || 8);
let wsTunnels = 0;

function rejectUpgrade(socket, status) {
  try {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

/**
 * WebSocket smí otevřít jen naše stránka: prohlížeč posílá Origin vždy — musí sedět s Host
 * (stejně jako CSRF kontrola v src/proxy.ts u POST /api/radio/mic-ticket, který už v produkci funguje).
 */
function sameOriginUpgrade(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // ne-prohlížečový klient — rozhodne vstupenka
  try {
    const host = String(req.headers.host || "").toLowerCase();
    const fwd = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
    const o = new URL(origin).host.toLowerCase();
    return o === host || (fwd !== "" && o === fwd);
  } catch {
    return false;
  }
}

/** WebSockety studia (/mic, /monitor) přeposlat na broadcaster (autorizaci vstupenkou dělá broadcaster). */
function proxyMicUpgrade(req, socket, head) {
  socket.on("error", () => socket.destroy());
  // Jen /mic?t=… a /monitor?t=… — bez vstupenky to ani nepřeposílat.
  if (!req.url || req.url.length > 1024 || !/^\/(mic|monitor)\?(.*&)?t=[A-Za-z0-9._-]{10,200}(&|$)/.test(req.url)) {
    rejectUpgrade(socket, "404 Not Found");
    return;
  }
  // Fail-closed: bez tajemství by broadcaster vstupenky neověřoval (vývojový režim).
  if (!process.env.BROKER_SECRET && !process.env.SESSION_SECRET && !process.env.STUDIO_PASSWORD) {
    rejectUpgrade(socket, "503 Service Unavailable");
    return;
  }
  if (!sameOriginUpgrade(req)) {
    rejectUpgrade(socket, "403 Forbidden");
    return;
  }
  if (wsTunnels >= MAX_WS_TUNNELS) {
    rejectUpgrade(socket, "503 Service Unavailable");
    return;
  }
  wsTunnels++;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      wsTunnels--;
    }
  };
  socket.on("close", release);
  // Víc stanic: `&station=<id>` (přidá ho /api/radio/mic-ticket) určuje broadcaster; jinak výchozí stanice.
  const stationMatch = MULTI ? /[?&]station=([a-z0-9-]{1,24})(&|$)/.exec(req.url) : null;
  const target = stationMatch ? STATIONS.find((st) => st.id === stationMatch[1]) : DEFAULT_STATION;
  if (!target) {
    release();
    rejectUpgrade(socket, "404 Not Found");
    return;
  }
  const upstream = net.connect(target.port, "127.0.0.1", () => {
    let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    raw += "\r\n";
    upstream.write(raw);
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  // Nečinný tunel (půl-otevřené spojení) po 10 min zahodit.
  socket.setTimeout(10 * 60_000, () => socket.destroy());
  upstream.setTimeout(10 * 60_000, () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
  upstream.on("close", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
  socket.on("close", () => upstream.destroy());
}

async function main() {
  fixBuildPaths();
  await ensureYtDlp();
  if (MULTI) {
    log(
      `Stanice: ${STATIONS.map((st) => `${st.id} (:${st.port})`).join(", ")}` +
        (supervisor.staggerMs > 0 ? ` — rozestup startů ${supervisor.staggerMs / 1000} s` : ""),
    );
  }
  // Web nečeká na rozestup stanic (start běží na pozadí).
  void supervisor.start();

  const next = require("next");
  const app = next({ dev: false, dir: ROOT, hostname: "0.0.0.0", port: PORT });
  const handle = app.getRequestHandler();
  await app.prepare();

  const server = http.createServer((req, res) => {
    // Víc stanic: stránky závisí na cookie `station`. Next u stránek přepisuje Vary
    // (res.setHeader('Vary', …)) — tady se k němu vždy doplní Cookie (mimo /_next/ statiku).
    if (MULTI && !String(req.url || "").startsWith("/_next/")) {
      const setHeader = res.setHeader.bind(res);
      res.setHeader = (name, value) => {
        if (String(name).toLowerCase() === "vary") {
          const v = Array.isArray(value) ? value.join(", ") : String(value);
          if (!/(^|,\s*)cookie(\s*,|$)/i.test(v)) value = v ? `${v}, Cookie` : "Cookie";
        }
        return setHeader(name, value);
      };
    }
    handle(req, res);
  });
  server.on("upgrade", proxyMicUpgrade);
  server.listen(PORT, "0.0.0.0", () => {
    log(`Miss Radio běží na portu ${PORT} — přehrávač /player, studio /studio`);
  });

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("Vypínám…");
    void supervisor.stop("SIGTERM", 2500);
    server.close();
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // Pterodactyl umí poslat příkaz "stop" do konzole.
  process.stdin.on("data", (d) => {
    if (String(d).trim().toLowerCase() === "stop") shutdown();
  });
}

main().catch((err) => {
  console.error("[start] Start selhal:", err);
  process.exit(1);
});
