"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- čistý CommonJS: běží na serveru bez TypeScriptu */
/**
 * Společná supervize broadcasterů — jeden podproces na stanici.
 *
 * Používá ji deploy/pterodactyl/index.js (Pterodactyl, jde v release ZIPu vedle index.js)
 * i scripts/supervise.ts (VPS, `npm run start`). Čisté funkce testuje scripts/test-stations.ts.
 *
 *  - stanice z config/stations.json (stejná pravidla jako src/lib/stations.ts — shodu hlídá
 *    scripts/test-cleanup-wave-f.ts; sdílet kód nejde, tohle je CJS bez TS; chybí / jedna
 *    stanice = jeden broadcaster přesně jako dřív),
 *  - izolace: každá stanice má vlastní proces, pád jedné nesahá na ostatní ani na web,
 *  - restart s backoffem (1 s → 30 s; po minutě běhu zpět na 1 s),
 *  - rozestup startů (RADIO_STATION_STAGGER_SEC, výchozí 25 s): další stanice startuje až po
 *    rozestupu A po načtení enginu předchozí (/health → booting:false), nejdéle 3× rozestup —
 *    dva enginy nenačítají knihovnu a nestartují enkodéry naráz (2 vCPU),
 *  - hlídání zaseknutí přes GET /health (i jedna stanice),
 *  - upozornění na Discord s názvem stanice, cooldown zvlášť pro každou stanici.
 */
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const STATION_ID_RE = /^[a-z0-9-]{1,24}$/;
// Stejný seznam jako RESERVED_STATION_IDS v src/lib/stations.ts (shodu hlídá scripts/test-cleanup-wave-f.ts).
const RESERVED_STATION_IDS = new Set(["api", "dev", "embed", "player", "privacy", "studio", "terms", "brand", "icons", "fivem"]);
const DEFAULT_STREAM_PORT = 8788;

const envKey = (id) => id.toUpperCase().replace(/-/g, "_");

function portOf(v) {
  const n = typeof v === "string" ? Number(v.trim()) : typeof v === "number" ? v : NaN;
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

function relDirOk(v) {
  return (
    typeof v === "string" &&
    v.trim() !== "" &&
    !/^([a-zA-Z]:|[\\/])/.test(v.trim()) &&
    !v.split(/[\\/]/).includes("..")
  );
}

/**
 * Seznam stanic z obsahu stations.json (už rozparsovaného). Stejná pravidla jako src/lib/stations.ts:
 * výchozí stanice (default:true, jinak první) má port RADIO_STREAM_PORT (výchozí 8788), další
 * RADIO_STREAM_PORT_<ID> nebo streamPort. Vadná stanice se přeskočí; zbude-li jedna → jedna stanice.
 *
 * @returns {{ id: string | null, port: number, isDefault: boolean, name: string }[]}
 */
function parseStationList(raw, env = process.env, log = () => {}) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.stations) ? raw.stations : null;
  const legacyPort = portOf(env.RADIO_STREAM_PORT) ?? DEFAULT_STREAM_PORT;
  const single = () => [{ id: null, port: legacyPort, isDefault: true, name: "", dataDir: "downloads" }];
  if (!list || list.length < 2) return single();
  const explicit = list.findIndex((s) => s && s.default === true);
  const defIndex = explicit >= 0 ? explicit : 0;
  const order = [defIndex, ...list.map((_, i) => i).filter((i) => i !== defIndex)];
  const out = [];
  const ids = new Set();
  const ports = new Set();
  for (const i of order) {
    const s = list[i];
    const isDefault = i === defIndex;
    const id = s && typeof s.id === "string" ? s.id.trim() : "";
    // Sdílená knihovna (`library: "shared"` nebo bez libraryDir) = knihovna výchozí stanice;
    // stav pak v dataDir (výchozí stations/<id>/data). Stará podoba `libraryDir` platí dál.
    const shared = s && (s.library === "shared" || (s.library === undefined && s.libraryDir === undefined));
    const dirsOk = !s
      ? false
      : isDefault
        ? (s.libraryDir === undefined || relDirOk(s.libraryDir)) && (s.dataDir === undefined || relDirOk(s.dataDir))
        : shared
          ? s.dataDir === undefined || relDirOk(s.dataDir)
          : relDirOk(s.libraryDir) && relDirOk(s.dataDir || s.libraryDir);
    const port = isDefault
      ? portOf(env.RADIO_STREAM_PORT) ?? portOf(s && s.streamPort) ?? DEFAULT_STREAM_PORT
      : STATION_ID_RE.test(id)
        ? portOf(env[`RADIO_STREAM_PORT_${envKey(id)}`]) ?? portOf(s && s.streamPort)
        : null;
    if (!STATION_ID_RE.test(id) || RESERVED_STATION_IDS.has(id) || ids.has(id) || !dirsOk || port == null || ports.has(port)) {
      log(`Stanice #${i + 1} (${id || "bez id"}) má vadné id / cesty / port — přeskakuji.`);
      if (isDefault) return single();
      continue;
    }
    ids.add(id);
    ports.add(port);
    // Stavová složka (jen pro záznam upozornění) — stejné výchozí hodnoty jako src/lib/stations.ts.
    const dataDir = String(
      s.dataDir ?? (isDefault ? s.libraryDir ?? "downloads" : shared ? `stations/${id}/data` : s.libraryDir),
    ).replace(/\\/g, "/");
    out.push({
      id,
      port,
      isDefault,
      name: typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 60) : id,
      dataDir,
    });
  }
  return out.length > 1 ? out : single();
}

/** Načte config/stations.json (nebo STATIONS_FILE) vzhledem k `root`. */
function loadStations(root, env = process.env, log = () => {}) {
  const file = env.STATIONS_FILE ? path.resolve(root, env.STATIONS_FILE) : path.join(root, "config", "stations.json");
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err && err.code !== "ENOENT") log(`config/stations.json nejde načíst (${err.message}) — jedna stanice.`);
  }
  return parseStationList(raw, env, log);
}

/** Čekání před restartem: rychlý pád hned po startu (< 60 s běhu) zdvojnásobí čekání, max 30 s. */
function nextRestartDelay(prevDelayMs, uptimeMs) {
  if (uptimeMs > 60_000) return 1000;
  return Math.min(Math.max(1000, prevDelayMs) * 2, 30_000);
}

/** Rozestup startů stanic v ms (RADIO_STATION_STAGGER_SEC, výchozí 25 s, 0 = všechny naráz, max 10 min). */
function staggerMsFromEnv(env = process.env) {
  const raw = env.RADIO_STATION_STAGGER_SEC;
  if (raw === undefined || String(raw).trim() === "") return 25_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 25_000;
  return Math.min(n, 600) * 1000;
}

/** Env podprocesu stanice. Jedna stanice: beze změny. Víc stanic: STATION_ID (+ port u dalších stanic). */
function childEnv(baseEnv, station, multi) {
  if (!multi) return baseEnv;
  return {
    ...baseEnv,
    STATION_ID: station.id,
    // Bez DeprecationWarning z knihoven (např. DEP0180) — jen šum v konzoli.
    NODE_OPTIONS: `${baseEnv.NODE_OPTIONS ? baseEnv.NODE_OPTIONS + " " : ""}--no-deprecation`,
    ...(station.isDefault ? {} : { [`RADIO_STREAM_PORT_${envKey(station.id)}`]: String(station.port) }),
  };
}

/** Jméno stanice do upozornění — výchozí stanice „Miss Radio“ jako dřív (alerts.ts dělá totéž). */
function alertTitle(station, multi) {
  if (!multi || station.isDefault) return "Miss Radio";
  return station.name || station.id;
}

/** Výstup podprocesu po řádcích s prefixem [radio:<id>]. */
function pipeWithPrefix(stream, out, prefix) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      out.write(`${prefix} ${buf.slice(0, nl)}\n`);
      buf = buf.slice(nl + 1);
    }
    if (buf.length > 64 * 1024) {
      out.write(`${prefix} ${buf}\n`);
      buf = "";
    }
  });
  stream.on("end", () => {
    if (buf) out.write(`${prefix} ${buf}\n`);
  });
}

/**
 * Upozornění na Discord (DISCORD_WEBHOOK_URL). Cooldown 10 min zvlášť pro každý klíč (stanici) —
 * padající BARZ tak neumlčí hlášení o Miss Radio. RADIO_NO_ALERTS=1 = nic neposílat (vývoj, testy).
 */
function makeDiscordAlerter(env = process.env, cooldownMs = 10 * 60_000, now = Date.now) {
  const last = new Map();
  return function alert(key, title, message) {
    if (env.RADIO_NO_ALERTS === "1") return false;
    const url = String(env.DISCORD_WEBHOOK_URL || "").trim();
    if (!/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url)) return false;
    const t = now();
    if (t - (last.get(key) ?? -Infinity) < cooldownMs) return false;
    last.set(key, t);
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: `📻 **${title}** — ${message}`.slice(0, 1900), allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
    return true;
  };
}

/** GET /health broadcasteru → { ok, booting } (chyba / timeout = ok:false). */
function probeHealth(port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        if (body.length < 4096) body += c;
      });
      res.on("end", () => {
        let booting = true;
        try {
          booting = JSON.parse(body).booting !== false;
        } catch {
          // neznámá odpověď — bereme jako „ještě startuje“
        }
        resolve({ ok: res.statusCode === 200, booting });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve({ ok: false, booting: true }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Zapíše pád do `<dataDir>/alerts-log.json` stanice (stejný formát jako src/lib/alerts.ts) —
 * studio ho ukáže v kartě Stanice i bez Discordu. Chyba zápisu nevadí.
 */
function recordCrash(root, station, message, now = Date.now()) {
  if (!root || !station || !station.dataDir || !relDirOk(station.dataDir)) return;
  const file = path.join(root, ...station.dataDir.split("/"), "alerts-log.json");
  try {
    let list = [];
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(raw)) list = raw.filter((e) => e && typeof e.at === "number" && typeof e.message === "string");
    } catch {
      // žádný / poškozený log
    }
    if (list.some((e) => e.key === "supervisor-crash" && Math.abs(now - e.at) < 5 * 60_000)) return;
    list = [{ at: now, key: "supervisor-crash", message: String(message).slice(0, 400) }, ...list]
      .sort((a, b) => b.at - a.at)
      .slice(0, 30);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list));
    fs.renameSync(tmp, file);
  } catch {
    // jen informace pro studio
  }
}

/**
 * Supervize broadcasterů.
 *
 * @param {object} o
 * @param {{ id: string | null, port: number, isDefault: boolean, name: string }[]} o.stations
 * @param {(station: object, env: NodeJS.ProcessEnv, piped: boolean) => import("node:child_process").ChildProcess} o.spawn
 * @param {(...args: unknown[]) => void} o.log
 * @param {NodeJS.ProcessEnv} [o.env]
 * @param {number} [o.staggerMs]
 * @param {(key: string, title: string, message: string) => void} [o.alert]
 * @param {(port: number) => Promise<{ ok: boolean, booting: boolean }>} [o.probe]
 * @param {number} [o.healthIntervalMs]
 * @param {string} [o.root] kořen instalace (záznam pádů do alerts-log.json stanice)
 */
function createSupervisor(o) {
  const stations = o.stations;
  const multi = stations.length > 1;
  const env = o.env || process.env;
  const staggerMs = o.staggerMs ?? staggerMsFromEnv(env);
  const probe = o.probe || probeHealth;
  const alert = o.alert || makeDiscordAlerter(env);
  const healthIntervalMs = o.healthIntervalMs ?? 30_000;
  let stopping = false;
  let healthTimer = null;
  const radios = stations.map((station) => ({
    station,
    child: null,
    restartDelay: 1000,
    startedAt: 0,
    healthFails: 0,
    restarts: 0,
    timer: null,
  }));
  // Víc stanic: štítek [miss] / [barz] zarovnaný a v barvě stanice (NO_COLOR = bez barev), ať je konzole čitelná.
  const idWidth = Math.max(...stations.map((s) => String(s.id).length));
  const COLORS = ["1;36", "1;35", "1;33", "1;32"];
  const labelOf = (st) => {
    if (!multi) return "Broadcaster";
    const tag = `[${String(st.id).padEnd(idWidth)}]`;
    if (process.env.NO_COLOR) return tag;
    const i = Math.max(0, stations.findIndex((s) => s.id === st.id));
    return `[${COLORS[i % COLORS.length]}m${tag}[0m`;
  };

  function startOne(radio) {
    if (stopping) return;
    radio.timer = null;
    const { station } = radio;
    const label = labelOf(station);
    let child;
    try {
      child = o.spawn(station, childEnv(env, station, multi), multi);
    } catch (err) {
      o.log(`${label} nejde spustit (${err && err.message}) — zkusím za ${radio.restartDelay / 1000} s.`);
      radio.timer = setTimeout(() => startOne(radio), radio.restartDelay);
      return;
    }
    if (multi && child.stdout && child.stderr) {
      pipeWithPrefix(child.stdout, process.stdout, label);
      pipeWithPrefix(child.stderr, process.stderr, label);
    }
    radio.child = child;
    radio.startedAt = Date.now();
    radio.healthFails = 0;
    // „error“ (fork selhal / kill selhal) a „exit“ vedou k jedinému restartu (flag `handled`).
    let handled = false;
    const onGone = (code, signal, errMsg) => {
      if (handled) return;
      handled = true;
      if (radio.child === child) radio.child = null;
      if (stopping) return;
      const uptime = Date.now() - radio.startedAt;
      // Čekání před tímto restartem: 1 s → 2 → 4 … 30 s (po minutě běhu zpět na 1 s).
      const wait = uptime > 60_000 ? 1000 : radio.restartDelay;
      radio.restartDelay = nextRestartDelay(wait, uptime);
      radio.restarts += 1;
      // Windows hlásí zabitý proces jako 4294967295 → ukázat jako -1.
      const shown = typeof code === "number" && code > 0x7fffffff ? code - 0x100000000 : code;
      const how = errMsg ? `chyba procesu: ${errMsg}` : signal ? `signál ${signal}` : `kód ${shown}`;
      o.log(`${label} skončil (${how}), restart za ${wait / 1000} s…`);
      // Kód 75 = řízený restart hlídačem (watchdog.ts) — ten už upozornění poslal sám.
      if (code !== 75) {
        const msg = `🔴 Vysílání${multi ? ` (stanice ${station.id})` : ""} spadlo (${how}) — restartuji za ${wait / 1000} s.${multi ? " Ostatní stanice a web běží dál." : ""}`;
        alert(`crash:${station.id ?? "default"}`, alertTitle(station, multi), msg);
        recordCrash(o.root, station, `Proces broadcasteru skončil (${how}) — supervize ho restartuje.`);
      }
      radio.timer = setTimeout(() => startOne(radio), wait);
    };
    child.on("error", (err) => {
      o.log(`${label} chyba procesu: ${err && err.message}`);
      // Proces se vůbec nespustil (bez pid) → „exit“ nepřijde, restart naplánovat tady.
      if (!child.pid) onGone(null, null, err && err.message);
    });
    child.on("exit", (code, signal) => onGone(code, signal));
  }

  /** Čeká na načtený engine stanice (/health booting:false) nebo na `maxMs`. */
  async function waitEngineReady(radio, maxMs) {
    const deadline = Date.now() + maxMs;
    while (!stopping && Date.now() < deadline) {
      if (radio.child) {
        const h = await probe(radio.station.port);
        if (h.ok && !h.booting) return true;
      }
      await sleep(Math.min(2000, Math.max(50, deadline - Date.now())));
    }
    return false;
  }

  async function startAll() {
    for (let i = 0; i < radios.length; i++) {
      if (stopping) return;
      const radio = radios[i];
      if (i > 0 && staggerMs > 0) {
        const prev = radios[i - 1];
        const t0 = Date.now();
        await sleep(staggerMs);
        // Po rozestupu ještě počkat na engine předchozí stanice (nejdéle do 3× rozestupu celkem).
        const ready = await waitEngineReady(prev, Math.max(0, staggerMs * 3 - (Date.now() - t0)));
        o.log(
          `Start stanice ${radio.station.id} po ${Math.round((Date.now() - t0) / 1000)} s` +
            (ready ? ` (engine ${prev.station.id} načtený).` : ` (engine ${prev.station.id} ještě nenaběhl — startuji i tak).`),
        );
      }
      startOne(radio);
    }
  }

  /**
   * Zaseknutý proces (6× po sobě bez /health, ~3 min, běží > 2 min) → restart jen jeho. Platí i pro jednu
   * stanici; pomalý start nevadí: /health během načítání odpovídá (booting:true) a hlídá se až po 2 min běhu.
   */
  function startHealthChecks() {
    healthTimer = setInterval(() => {
      for (const radio of radios) {
        if (!radio.child || Date.now() - radio.startedAt < 120_000) continue;
        void probe(radio.station.port).then((h) => {
          if (h.ok) {
            radio.healthFails = 0;
            return;
          }
          radio.healthFails += 1;
          if (radio.healthFails === 3) o.log(`${labelOf(radio.station)} neodpovídá na /health…`);
          if (radio.healthFails >= 6 && radio.child) {
            o.log(`${labelOf(radio.station)} zaseknutý — restartuji jen tuhle stanici.`);
            radio.healthFails = 0;
            radio.child.kill("SIGTERM");
            const stuck = radio.child;
            // Nereaguje ani na SIGTERM → po 10 s natvrdo.
            setTimeout(() => {
              if (radio.child === stuck) stuck.kill("SIGKILL");
            }, 10_000).unref();
          }
        });
      }
    }, healthIntervalMs);
    healthTimer.unref?.();
  }

  return {
    radios,
    multi,
    staggerMs,
    start() {
      startHealthChecks();
      return startAll();
    },
    /** Ukončí všechny broadcastery (SIGTERM); po `graceMs` natvrdo. Vrací Promise po skončení všech. */
    stop(signal = "SIGTERM", graceMs = 5000) {
      stopping = true;
      if (healthTimer) clearInterval(healthTimer);
      const waits = [];
      for (const radio of radios) {
        if (radio.timer) clearTimeout(radio.timer);
        const child = radio.child;
        if (!child) continue;
        waits.push(
          new Promise((resolve) => {
            child.once("exit", resolve);
            try {
              child.kill(signal);
            } catch {
              resolve();
            }
            setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // už neběží
              }
              resolve();
            }, graceMs).unref();
          }),
        );
      }
      return Promise.all(waits);
    },
  };
}

module.exports = {
  STATION_ID_RE,
  alertTitle,
  childEnv,
  createSupervisor,
  loadStations,
  makeDiscordAlerter,
  nextRestartDelay,
  parseStationList,
  pipeWithPrefix,
  probeHealth,
  recordCrash,
  staggerMsFromEnv,
};
