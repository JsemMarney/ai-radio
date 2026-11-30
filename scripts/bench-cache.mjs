/**
 * Měření sdílené cache webu: kolik dotazů dojde na broadcaster a jaká je latence při N souběžných
 * posluchačích. Bez závislostí (node fetch + http).
 *
 *   node scripts/bench-cache.mjs [--web http://127.0.0.1:8797] [--upstream http://127.0.0.1:8790]
 *                                [--proxy-port 8798] [--station northstar] [--n 50] [--rounds 2]
 *
 * Skript spustí počítací proxy (--proxy-port → --upstream = skutečný broadcaster stanice). Web musí
 * běžet s RADIO_BROKER_URL_<STANICE>=http://127.0.0.1:<proxy-port> (u výchozí stanice RADIO_BROKER_URL)
 * a s RADIO_SSE_MAX_PER_IP ≥ N (všechna spojení jdou z jedné IP). Knihovna má limit 120/min na IP,
 * proto výchozí 2 kola po 50.
 */
import http from "node:http";

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const WEB = arg("web", "http://127.0.0.1:8797");
const UPSTREAM = new URL(arg("upstream", "http://127.0.0.1:8790"));
const PROXY_PORT = Number(arg("proxy-port", "8798"));
const STATION = arg("station", "northstar");
const N = Number(arg("n", "50"));
const ROUNDS = Number(arg("rounds", "2"));

/** Počty dotazů na broadcaster podle cesty (bez query) + právě otevřená /events spojení. */
const counts = new Map();
let openEvents = 0;
let maxOpenEvents = 0;

const proxy = http.createServer((req, res) => {
  const p = (req.url ?? "/").split("?")[0];
  counts.set(p, (counts.get(p) ?? 0) + 1);
  const isEvents = p === "/events";
  if (isEvents) maxOpenEvents = Math.max(maxOpenEvents, ++openEvents);
  let closed = false;
  const done = () => {
    if (closed) return;
    closed = true;
    if (isEvents) openEvents--;
  };
  const up = http.request(
    { host: UPSTREAM.hostname, port: UPSTREAM.port, path: req.url, method: req.method, headers: req.headers },
    (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      ur.pipe(res);
      ur.on("close", done);
    },
  );
  up.on("error", () => {
    done();
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  res.on("close", () => {
    done();
    up.destroy();
  });
  req.pipe(up);
});

const snapshot = () => new Map(counts);
const delta = (before, path) => (counts.get(path) ?? 0) - (before.get(path) ?? 0);
const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : NaN;
};

async function burst(url) {
  const lat = [];
  const statuses = new Map();
  await Promise.all(
    Array.from({ length: N }, async () => {
      const t0 = performance.now();
      try {
        const r = await fetch(`${WEB}${url}`, { headers: { "x-station": STATION } });
        await r.arrayBuffer();
        statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
      } catch {
        statuses.set("err", (statuses.get("err") ?? 0) + 1);
      }
      lat.push(performance.now() - t0);
    }),
  );
  return { lat, statuses };
}

const ENDPOINTS = [
  ["/api/radio/status", "/status"],
  ["/api/nowplaying", "/status"],
  ["/api/radio/queue?limit=5", "/queue"],
  ["/api/radio/activities", "/activities"],
  ["/api/radio/library", "/library"],
  ["/api/stations?live=1", "/status"],
];

async function main() {
  await new Promise((r) => proxy.listen(PROXY_PORT, "127.0.0.1", r));
  // Zahřátí (kompilace / první spojení) — do čísel se nepočítá.
  for (const [url] of ENDPOINTS) await fetch(`${WEB}${url}`, { headers: { "x-station": STATION } }).then((r) => r.arrayBuffer()).catch(() => {});
  await new Promise((r) => setTimeout(r, 11_000)); // ať vyprší krátké cache ze zahřátí

  console.log(`web ${WEB} · stanice ${STATION} · N=${N} souběžně × ${ROUNDS} kola\n`);
  console.log("endpoint".padEnd(28), "dotazů".padStart(7), "broker".padStart(7), "p50 ms".padStart(8), "p95 ms".padStart(8), " stavy");
  for (const [url, upstreamPath] of ENDPOINTS) {
    const before = snapshot();
    const all = [];
    const st = new Map();
    for (let i = 0; i < ROUNDS; i++) {
      const { lat, statuses } = await burst(url);
      all.push(...lat);
      for (const [k, v] of statuses) st.set(k, (st.get(k) ?? 0) + v);
    }
    console.log(
      url.padEnd(28),
      String(N * ROUNDS).padStart(7),
      String(delta(before, upstreamPath)).padStart(7),
      pct(all, 50).toFixed(1).padStart(8),
      pct(all, 95).toFixed(1).padStart(8),
      ` ${[...st].map(([k, v]) => `${k}×${v}`).join(" ")}`,
    );
    await new Promise((r) => setTimeout(r, 11_000));
  }

  // SSE: N posluchačů naráz → kolik spojení otevře web na broadcaster?
  const before = snapshot();
  maxOpenEvents = openEvents;
  const ctrls = [];
  let firstEvents = 0;
  await Promise.all(
    Array.from({ length: N }, async () => {
      const c = new AbortController();
      ctrls.push(c);
      try {
        const r = await fetch(`${WEB}/api/radio/events`, { headers: { "x-station": STATION }, signal: c.signal });
        if (r.status !== 200 || !r.body) return;
        const reader = r.body.getReader();
        const { value } = await reader.read();
        if (value && new TextDecoder().decode(value).includes("data:")) firstEvents++;
      } catch {
        // abort
      }
    }),
  );
  await new Promise((r) => setTimeout(r, 2_000));
  console.log(
    `\nSSE /api/radio/events: ${N} klientů, ${firstEvents} dostalo hned stav, spojení na broker: ${delta(before, "/events")} (max. souběžně ${maxOpenEvents})`,
  );
  for (const c of ctrls) c.abort();
  await new Promise((r) => setTimeout(r, 500));
  proxy.close();
  process.exit(0);
}

void main();
