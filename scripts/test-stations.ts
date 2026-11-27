/**
 * Testy registru stanic (víc rádií v jedné instanci) — čisté funkce, bez sítě a bez serveru.
 *
 *   npx tsx scripts/test-stations.ts      (nebo npm run test:stations)
 *
 * Pokrývá: režim jedné stanice bez stations.json (= původní chování), načtení dvou stanic,
 * prioritu resolveStationId (?station= > x-station > cookie > výchozí), neplatná id → další
 * zdroj / výchozí, stationPaths(miss) == původní downloads/, odmítnutí path traversal
 * (id i cesty v konfiguraci), kolize portů, kontext požadavku (withStation / runWithStation)
 * a směrování getDownloadsDir / getDataDir / brokeru podle stanice. Sdílená knihovna: `library:
 * "shared"`, žánrový filtr (rap/hip-hop → barz, ostatní a bez žánru → miss, ruční `stations` má
 * přednost, neznámá / traversal id), zámky info.json a pronájem společné práce mezi procesy.
 * Exit code 1, když cokoli selže.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const env = process.env as Record<string, string | undefined>;
const tmp = mkdtempSync(path.join(os.tmpdir(), "stations-test-"));
delete env.STATION_ID;
delete env.RADIO_STREAM_PORT;
delete env.RADIO_BROKER_URL;
delete env.RADIO_STREAM_PORT_BARZ;
delete env.RADIO_BROKER_URL_BARZ;
delete env.STATION_NAME;

let failed = 0;
let passed = 0;
function check(name: string, cond: boolean): void {
  if (cond) passed++;
  else {
    failed++;
    console.error(`  ✗ ${name}`);
  }
}
function section(name: string): void {
  console.log(`• ${name}`);
}

function writeStations(name: string, data: unknown): string {
  const f = path.join(tmp, name);
  writeFileSync(f, JSON.stringify(data), "utf8");
  return f;
}

const MISS = {
  id: "miss",
  default: true,
  name: "Miss Radio",
  tagline: "Hraje, co si přeješ",
  logoUrl: "/brand/logo.svg",
  colors: { accent: "#e5202e" },
  libraryDir: "downloads",
  dataDir: "downloads",
  streamPort: 8788,
};
const BARZ = {
  id: "barz",
  name: "BARZ",
  tagline: "Rap. Hip-hop. Non-stop.",
  logoUrl: "/brand/barz/logo.svg",
  genre: "rap / hip-hop",
  colors: { accent: "#8b5cf6", accentSoft: "#c4b5fd", accent2: "#c6ff3d", bg: "#0a0a0f", bgMid: "#11111a", bgPanel: "#181824" },
  libraryDir: "stations/barz/downloads",
  dataDir: "stations/barz/data",
  streamPort: 8789,
};

function req(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { headers });
}

async function main(): Promise<void> {
  const st = await import("../src/lib/stations");
  const lib = await import("../src/lib/library");
  const broker = await import("../src/lib/radio-broker");
  const cfg = await import("../src/lib/station-config");
  const signing = await import("../src/lib/link-signing");

  section("bez stations.json = jedna stanice jako dřív");
  env.STATIONS_FILE = path.join(tmp, "neexistuje.json");
  st.reloadStations();
  check("jedna stanice", st.listStations().length === 1 && !st.isMultiStation());
  check("výchozí id miss", st.defaultStation().id === "miss");
  check("knihovna = cwd/downloads", lib.getDownloadsDir() === path.join(process.cwd(), "downloads"));
  check("data = cwd/downloads", lib.getDataDir() === path.join(process.cwd(), "downloads"));
  check("broker URL výchozí", broker.getBrokerUrl() === "http://127.0.0.1:8788");
  check("port výchozí 8788", broker.getStreamPort() === 8788);
  check("?station= se v režimu jedné stanice ignoruje", st.resolveStationId(req("http://x/player?station=barz")) === "miss");
  check("jméno Miss Radio", cfg.getStationConfig().name === "Miss Radio" && cfg.getStationConfig().colorAccent === "#e5202e");
  check("podpis streamu beze změny", signing.streamSigningKey("/api/radio/stream") === "/api/radio/stream");
  env.STATION_NAME = "Test FM";
  st.reloadStations();
  check("STATION_NAME z env platí", cfg.getStationConfig().name === "Test FM");
  delete env.STATION_NAME;

  section("jedna stanice v souboru = jako dřív");
  env.STATIONS_FILE = writeStations("one.json", [MISS]);
  st.reloadStations();
  check("jedna stanice", !st.isMultiStation() && st.listStations().length === 1);

  section("dvě stanice");
  env.STATIONS_FILE = writeStations("two.json", [MISS, BARZ]);
  st.reloadStations();
  check("víc stanic", st.isMultiStation() && st.listStations().length === 2);
  check("výchozí miss", st.defaultStation().id === "miss" && st.isDefaultStation("miss") && !st.isDefaultStation("barz"));
  const missPaths = st.stationPaths("miss");
  check("stationPaths(miss).libraryDir == původní", missPaths.libraryDir === path.join(process.cwd(), "downloads"));
  check("stationPaths(miss).dataDir == původní", missPaths.dataDir === path.join(process.cwd(), "downloads"));
  const barzPaths = st.stationPaths("barz");
  check("barz knihovna", barzPaths.libraryDir === path.join(process.cwd(), "stations", "barz", "downloads"));
  check("barz data", barzPaths.dataDir === path.join(process.cwd(), "stations", "barz", "data"));
  check("port barz 8789", st.stationStreamPort("barz") === 8789 && st.stationStreamPort("miss") === 8788);
  check("broker barz", st.stationBrokerUrl("barz") === "http://127.0.0.1:8789");
  env.RADIO_STREAM_PORT_BARZ = "9100";
  st.reloadStations();
  check("RADIO_STREAM_PORT_BARZ přebije streamPort", st.stationStreamPort("barz") === 9100);
  delete env.RADIO_STREAM_PORT_BARZ;
  st.reloadStations();

  section("broker secret per stanice");
  const auth = await import("../src/lib/broker-auth");
  const prevEnv = { n: env.NODE_ENV, b: env.BROKER_SECRET, s: env.SESSION_SECRET, bb: env.BROKER_SECRET_BARZ };
  delete env.SESSION_SECRET;
  delete env.BROKER_SECRET_BARZ;
  env.BROKER_SECRET = "shared-secret";
  (env as Record<string, string | undefined>).NODE_ENV = "production";
  check("miss (výchozí) = sdílené tajemství", auth.getBrokerSecret("miss") === "shared-secret");
  const derived = auth.getBrokerSecret("barz");
  check("barz v produkci = odvozené, ne sdílené", !!derived && derived !== "shared-secret" && /^[0-9a-f]{64}$/.test(derived));
  check("odvození je stabilní a závisí na id", derived === auth.deriveStationSecret("shared-secret", "barz") && derived !== auth.deriveStationSecret("shared-secret", "jina"));
  env.BROKER_SECRET_BARZ = "own-barz";
  check("BROKER_SECRET_BARZ má přednost", auth.getBrokerSecret("barz") === "own-barz");
  delete env.BROKER_SECRET_BARZ;
  (env as Record<string, string | undefined>).NODE_ENV = "development";
  check("mimo produkci barz = sdílené (beze změny)", auth.getBrokerSecret("barz") === "shared-secret");
  (env as Record<string, string | undefined>).NODE_ENV = prevEnv.n;
  env.BROKER_SECRET = prevEnv.b;
  env.SESSION_SECRET = prevEnv.s;
  env.BROKER_SECRET_BARZ = prevEnv.bb;
  for (const k of ["BROKER_SECRET", "SESSION_SECRET", "BROKER_SECRET_BARZ"]) if (env[k] === undefined) delete env[k];

  section("resolveStationId — priorita a neplatná id");
  check("nic → výchozí", st.resolveStationId(req("http://x/player")) === "miss");
  check("query", st.resolveStationId(req("http://x/player?station=barz")) === "barz");
  check("hlavička", st.resolveStationId(req("http://x/api/radio/status", { "x-station": "barz" })) === "barz");
  check("cookie", st.resolveStationId(req("http://x/api/radio/status", { cookie: "a=1; station=barz; b=2" })) === "barz");
  check("query > hlavička", st.resolveStationId(req("http://x/?station=miss", { "x-station": "barz" })) === "miss");
  check("hlavička > cookie", st.resolveStationId(req("http://x/", { "x-station": "miss", cookie: "station=barz" })) === "miss");
  check("query > cookie", st.resolveStationId(req("http://x/?station=barz", { cookie: "station=miss" })) === "barz");
  check("neznámé id v query → další zdroj (cookie)", st.resolveStationId(req("http://x/?station=nope", { cookie: "station=barz" })) === "barz");
  check("neznámé id všude → výchozí", st.resolveStationId(req("http://x/?station=nope", { "x-station": "zzz", cookie: "station=xxx" })) === "miss");
  check("velká písmena se sjednotí", st.resolveStationId(req("http://x/?station=BARZ")) === "barz");
  for (const evil of ["../downloads", "..%2F..%2Fetc", "barz/../miss", "barz\\..", "/etc/passwd", "barz%00", "a".repeat(25), "", " ", "BARZ;rm"]) {
    check(`traversal/neplatné „${evil.slice(0, 20)}“ → výchozí`, st.resolveStationId(req(`http://x/?station=${encodeURIComponent(evil)}`, { "x-station": evil.replace(/[^\x20-\x7e]/g, "") })) === "miss");
    check(`getStation(„${evil.slice(0, 20)}“) = null`, st.getStation(evil) === null);
  }
  let threw = false;
  try {
    st.stationPaths("../downloads");
  } catch {
    threw = true;
  }
  check("stationPaths s neznámým id hází", threw);
  check("isValidStationId whitelist", st.isValidStationId("barz") && !st.isValidStationId("radio") && !st.isValidStationId(42));

  section("kontext požadavku");
  check("mimo kontext = výchozí", st.currentStationId() === "miss" && lib.getDataDir() === missPaths.dataDir);
  const handler = st.withStation(async (request: Request) => {
    void request;
    await new Promise((r) => setTimeout(r, 5));
    return { id: st.currentStationId(), lib: lib.getDownloadsDir(), data: lib.getDataDir(), broker: broker.getBrokerUrl() };
  });
  const [a, b] = await Promise.all([
    handler(req("http://x/api/library?station=barz")),
    handler(req("http://x/api/library", { cookie: "station=miss" })),
  ]);
  check("souběžné požadavky se nepletou (barz)", a.id === "barz" && a.lib === barzPaths.libraryDir && a.data === barzPaths.dataDir && a.broker === "http://127.0.0.1:8789");
  check("souběžné požadavky se nepletou (miss)", b.id === "miss" && b.lib === missPaths.libraryDir && b.broker === "http://127.0.0.1:8788");
  const later = await st.runWithStation("barz", () => new Promise<string>((r) => setTimeout(() => r(st.currentStationId()), 5)));
  check("kontext přežije timer", later === "barz");
  check("runWithStation s neplatným id → výchozí", st.runWithStation("../x", () => st.currentStationId()) === "miss");
  check("značka barz", cfg.getStationConfig("barz").colorAccent === "#8b5cf6" && cfg.getStationConfig("barz").colorAccent2 === "#c6ff3d");
  check("logo barz bez souboru → logo výchozí stanice (nebo vlastní, když existuje)", ["/brand/logo.svg", "/brand/barz/logo.svg"].includes(cfg.getStationConfig("barz").logoUrl.split("?")[0]!));
  check("podpis streamu barz zahrnuje stanici", signing.streamSigningKey("/api/radio/stream", "barz") !== "/api/radio/stream");
  check("veřejný seznam bez cest", st.publicStations("barz").every((p) => !("libraryDirRel" in p) && !("streamPort" in p)) && st.publicStations("barz").find((p) => p.current)?.id === "barz");

  section("env STATION_ID (broadcaster)");
  env.STATION_ID = "barz";
  check("STATION_ID=barz", st.currentStationId() === "barz" && lib.getDataDir() === barzPaths.dataDir);
  env.STATION_ID = "../../etc";
  check("neplatné STATION_ID → výchozí", st.currentStationId() === "miss");
  delete env.STATION_ID;

  section("vadná konfigurace");
  env.STATIONS_FILE = writeStations("evil-dir.json", [MISS, { ...BARZ, libraryDir: "../outside", dataDir: "stations/barz/data" }]);
  st.reloadStations();
  check("libraryDir s .. → stanice odmítnuta", !st.isMultiStation() && st.getStation("barz") === null);
  env.STATIONS_FILE = writeStations("abs-dir.json", [MISS, { ...BARZ, dataDir: "C:/Windows" }]);
  st.reloadStations();
  check("absolutní dataDir → odmítnuta", st.getStation("barz") === null);
  env.STATIONS_FILE = writeStations("port.json", [MISS, { ...BARZ, streamPort: 8788 }]);
  st.reloadStations();
  check("kolize portu s výchozí → odmítnuta", st.getStation("barz") === null && st.stationStreamPort("miss") === 8788);
  env.STATIONS_FILE = writeStations("same-dir.json", [MISS, { ...BARZ, libraryDir: "downloads", dataDir: "downloads" }]);
  st.reloadStations();
  check("sdílená složka s výchozí → odmítnuta", st.getStation("barz") === null);
  env.STATIONS_FILE = writeStations("bad-id.json", [MISS, { ...BARZ, id: "../barz" }]);
  st.reloadStations();
  check("neplatné id v konfiguraci → odmítnuto", !st.isMultiStation());
  env.STATIONS_FILE = writeStations("bad-color.json", [MISS, { ...BARZ, colors: { accent: "red;background:url(x)" } }]);
  st.reloadStations();
  check("neplatná barva → výchozí barva", cfg.getStationConfig("barz").colorAccent === "#e5202e");
  env.STATIONS_FILE = writeStations("broken.json", "{");
  writeFileSync(env.STATIONS_FILE, "{not json", "utf8");
  st.reloadStations();
  check("rozbitý JSON → jedna stanice", !st.isMultiStation() && st.defaultStation().id === "miss");

  await sharedLibraryTests(st, lib);
  await supervisorTests();
  await liveAndAirplayTests(st);
}

type FakeChild = import("node:events").EventEmitter & {
  station: string;
  killed: string | null;
  kill: (sig?: string) => boolean;
  stdout: null;
  stderr: null;
};

async function supervisorTests(): Promise<void> {
  const { createRequire } = await import("node:module");
  const { EventEmitter } = await import("node:events");
  const runner = createRequire(__filename)("../deploy/pterodactyl/station-runner.js") as {
    parseStationList: (raw: unknown, env?: Record<string, string | undefined>) => { id: string | null; port: number; isDefault: boolean; name: string; dataDir: string }[];
    nextRestartDelay: (prev: number, uptime: number) => number;
    staggerMsFromEnv: (env: Record<string, string | undefined>) => number;
    childEnv: (base: Record<string, string | undefined>, st: { id: string | null; isDefault: boolean; port: number }, multi: boolean) => Record<string, string | undefined>;
    alertTitle: (st: { id: string | null; isDefault: boolean; name: string }, multi: boolean) => string;
    makeDiscordAlerter: (env: Record<string, string | undefined>, cooldownMs?: number, now?: () => number) => (key: string, title: string, msg: string) => boolean;
    recordCrash: (root: string, st: { dataDir: string }, msg: string, now?: number) => void;
    createSupervisor: (o: Record<string, unknown>) => {
      radios: { station: { id: string }; child: FakeChild | null; restartDelay: number; restarts: number }[];
      start: () => Promise<void>;
      stop: (sig?: string, graceMs?: number) => Promise<unknown>;
      staggerMs: number;
    };
  };

  section("supervize stanic (station-runner.js — index.js i supervise.ts)");
  const none = runner.parseStationList(null, {});
  check("bez stations.json → jeden broadcaster, port 8788", none.length === 1 && none[0]!.id === null && none[0]!.port === 8788);
  check("jedna stanice v souboru → jeden broadcaster", runner.parseStationList([MISS], {}).length === 1);
  check("RADIO_STREAM_PORT platí i v režimu jedné stanice", runner.parseStationList(null, { RADIO_STREAM_PORT: "18788" })[0]!.port === 18788);
  const two = runner.parseStationList([MISS_SHARED, BARZ_SHARED], { RADIO_STREAM_PORT: "18788", RADIO_STREAM_PORT_BARZ: "18789" });
  check("dvě stanice, výchozí první", two.length === 2 && two[0]!.id === "miss" && two[0]!.isDefault && two[1]!.id === "barz");
  check("porty z env (RADIO_STREAM_PORT / _BARZ)", two[0]!.port === 18788 && two[1]!.port === 18789);
  check("dataDir: miss = downloads, barz = stations/barz/data", two[0]!.dataDir === "downloads" && two[1]!.dataDir === "stations/barz/data");
  const shDefault = runner.parseStationList([{ ...BARZ_SHARED }, { ...MISS_SHARED, default: true }], {});
  check("default:true vyhraje nad pořadím", shDefault[0]!.id === "miss" && shDefault[0]!.port === 8788);
  check("kolize portu → druhá stanice vypadne → jedna", runner.parseStationList([MISS_SHARED, { ...BARZ_SHARED, streamPort: 8788 }], {}).length === 1);
  check("traversal v dataDir → přeskočeno", runner.parseStationList([MISS_SHARED, { ...BARZ_SHARED, dataDir: "../x" }], {}).length === 1);
  check("neplatné id → přeskočeno", runner.parseStationList([MISS_SHARED, { ...BARZ_SHARED, id: "../barz" }], {}).length === 1);
  check("vadná výchozí stanice → jedna stanice jako dřív", runner.parseStationList([{ ...MISS_SHARED, id: "" }, BARZ_SHARED], {})[0]!.id === null);
  check("backoff: rychlý pád zdvojnásobí (1→2→4 s)", runner.nextRestartDelay(1000, 500) === 2000 && runner.nextRestartDelay(2000, 500) === 4000);
  check("backoff: strop 30 s", runner.nextRestartDelay(30_000, 100) === 30_000 && runner.nextRestartDelay(20_000, 100) === 30_000);
  check("backoff: po minutě běhu zpět na 1 s", runner.nextRestartDelay(30_000, 61_000) === 1000);
  check("rozestup: výchozí 25 s", runner.staggerMsFromEnv({}) === 25_000 && runner.staggerMsFromEnv({ RADIO_STATION_STAGGER_SEC: "" }) === 25_000);
  check("rozestup: 0 = naráz, nesmysl = výchozí, strop 10 min", runner.staggerMsFromEnv({ RADIO_STATION_STAGGER_SEC: "0" }) === 0 && runner.staggerMsFromEnv({ RADIO_STATION_STAGGER_SEC: "x" }) === 25_000 && runner.staggerMsFromEnv({ RADIO_STATION_STAGGER_SEC: "9999" }) === 600_000);
  const base = { A: "1", RADIO_LAZY_ENCODERS: "1" };
  check("env jedné stanice beze změny (stejný objekt)", runner.childEnv(base, none[0]!, false) === base);
  const eB = runner.childEnv(base, two[1]!, true);
  check("env barz: STATION_ID + RADIO_STREAM_PORT_BARZ, RADIO_LAZY_ENCODERS zděděno", eB.STATION_ID === "barz" && eB.RADIO_STREAM_PORT_BARZ === "18789" && eB.RADIO_LAZY_ENCODERS === "1");
  const eM = runner.childEnv(base, two[0]!, true);
  check("env miss: STATION_ID, bez _MISS portu", eM.STATION_ID === "miss" && !("RADIO_STREAM_PORT_MISS" in eM));
  check("název do upozornění: výchozí Miss Radio, další svým jménem", runner.alertTitle(two[0]!, true) === "Miss Radio" && runner.alertTitle(two[1]!, true) === "BARZ" && runner.alertTitle(none[0]!, false) === "Miss Radio");

  // Upozornění: cooldown zvlášť pro každou stanici (fetch podvržený — nic se neposílá ven).
  const realFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
    sent.push(String(init?.body ?? ""));
    return new Response("{}");
  }) as typeof fetch;
  try {
    let t = 0;
    const alert = runner.makeDiscordAlerter({ DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/x" }, 600_000, () => t);
    const r1 = alert("crash:barz", "BARZ", "spadlo");
    const r2 = alert("crash:barz", "BARZ", "spadlo znovu");
    const r3 = alert("crash:miss", "Miss Radio", "spadlo");
    t = 600_001;
    const r4 = alert("crash:barz", "BARZ", "po cooldownu");
    check("alert: cooldown jen pro stejnou stanici", r1 && !r2 && r3 && r4 && sent.length === 3);
    check("alert: zpráva nese název stanice", sent[0]!.includes("**BARZ**") && sent[1]!.includes("**Miss Radio**"));
    check("alert: RADIO_NO_ALERTS=1 nic neposílá", !runner.makeDiscordAlerter({ DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/x", RADIO_NO_ALERTS: "1" })("k", "t", "m"));
    check("alert: bez webhooku nic", !runner.makeDiscordAlerter({})("k", "t", "m") && !runner.makeDiscordAlerter({ DISCORD_WEBHOOK_URL: "https://evil.example/x" })("k", "t", "m"));
  } finally {
    globalThis.fetch = realFetch;
  }

  const crashRoot = path.join(tmp, "crash-root");
  runner.recordCrash(crashRoot, { dataDir: "stations/barz/data" }, "pád 1", 1_000_000);
  runner.recordCrash(crashRoot, { dataDir: "stations/barz/data" }, "pád 2 (do 5 min)", 1_060_000);
  runner.recordCrash(crashRoot, { dataDir: "stations/barz/data" }, "pád 3", 1_000_000 + 6 * 60_000);
  runner.recordCrash(crashRoot, { dataDir: "../outside" }, "traversal", 1_000_000);
  const crashLog = JSON.parse(readFileSync(path.join(crashRoot, "stations", "barz", "data", "alerts-log.json"), "utf8")) as { message: string }[];
  check("záznam pádu do alerts-log.json stanice (dedupe 5 min, nejnovější první)", crashLog.length === 2 && crashLog[0]!.message === "pád 3");
  check("záznam pádu: dataDir s .. se nezapíše", !existsSync(path.join(tmp, "outside")));

  // Izolace a rozestup: falešné procesy, žádný skutečný broadcaster.
  const spawned: FakeChild[] = [];
  const probes: string[] = [];
  const healthy = new Set<number>();
  const fake = (station: { id: string }) => {
    const c = new EventEmitter() as FakeChild;
    c.station = station.id;
    c.killed = null;
    c.stdout = null;
    c.stderr = null;
    c.kill = (sig = "SIGTERM") => {
      c.killed = sig;
      setTimeout(() => c.emit("exit", null, sig), 5);
      return true;
    };
    spawned.push(c);
    return c;
  };
  const logs: string[] = [];
  const sup = runner.createSupervisor({
    stations: two,
    env: { RADIO_NO_ALERTS: "1" },
    staggerMs: 60,
    log: (...a: unknown[]) => logs.push(a.join(" ")),
    spawn: (stn: { id: string }) => fake(stn),
    probe: async (port: number) => {
      probes.push(String(port));
      return { ok: healthy.has(port), booting: !healthy.has(port) };
    },
    healthIntervalMs: 3_600_000,
  });
  const started = Date.now();
  const startP = sup.start();
  await new Promise((r) => setTimeout(r, 20));
  check("rozestup: nejdřív jen výchozí stanice", spawned.length === 1 && spawned[0]!.station === "miss");
  await new Promise((r) => setTimeout(r, 80));
  check("rozestup: barz čeká na engine miss (/health booting)", spawned.length === 1 && probes.includes("18788"));
  healthy.add(18788);
  await startP;
  check("rozestup: barz startuje po načtení miss", spawned.length === 2 && spawned[1]!.station === "barz" && Date.now() - started >= 60);
  const missChild = spawned[0]!;
  const barzChild = spawned[1]!;
  barzChild.emit("exit", 1, null);
  check("pád barz: miss běží dál (stejný proces, nezabitý)", sup.radios[0]!.child === missChild && missChild.killed === null);
  check("pád barz: barz čeká na restart s backoffem (2 s)", sup.radios[1]!.child === null && sup.radios[1]!.restartDelay === 2000 && sup.radios[1]!.restarts === 1);
  await new Promise((r) => setTimeout(r, 2150));
  check("pád barz: po backoffu nový proces barz", spawned.length === 3 && spawned[2]!.station === "barz" && sup.radios[1]!.child === spawned[2]);
  check("pád barz: miss ani tehdy nerestartován", spawned.filter((c) => c.station === "miss").length === 1);
  await sup.stop("SIGTERM", 200);
  check("stop: oba procesy dostaly SIGTERM, žádný restart", missChild.killed === "SIGTERM" && spawned[2]!.killed === "SIGTERM" && spawned.length === 3);
  await new Promise((r) => setTimeout(r, 30));
  check("stop: po ukončení se nic nespouští", spawned.length === 3);
}

async function liveAndAirplayTests(st: typeof import("../src/lib/stations")): Promise<void> {
  const live = await import("../src/lib/station-live");
  const alerts = await import("../src/lib/alerts");
  const air = await import("../src/lib/station-airplay");

  section("živý přehled stanic (GET /api/stations?live=1)");
  const s1 = live.summarizeStatus({ broadcasting: true, listeners: 7, queueRemaining: 12, nowPlaying: { artist: "Yzomandias", title: "Bůh\nsex", uuid: "x", thumbnail: "/secret" } });
  check("vysílá + posluchači + co hraje", s1.onAir && s1.listeners === 7 && s1.nowPlaying?.artist === "Yzomandias" && s1.nowPlaying?.title === "Bůh sex");
  check("ven jen interpret a název (bez uuid / obalu)", JSON.stringify(s1.nowPlaying) === JSON.stringify({ artist: "Yzomandias", title: "Bůh sex" }));
  check("booting / offline → nevysílá", !live.summarizeStatus({ broadcasting: true, booting: true }).onAir && !live.summarizeStatus({ broadcasting: true, offline: true }).onAir);
  check("nesmysl → offline, nedosažitelná", !live.summarizeStatus(null).reachable && !live.summarizeStatus("x").onAir);
  check("záporní / necelí posluchači se ořežou", live.summarizeStatus({ broadcasting: true, listeners: -3 }).listeners === 0 && live.summarizeStatus({ broadcasting: true, listeners: 2.7 }).listeners === 2);
  check("bez názvu skladby → nowPlaying null", live.summarizeStatus({ broadcasting: true, nowPlaying: { artist: "A", title: "" } }).nowPlaying === null);
  check("timeout na broadcaster 1,5 s, cache krátká", live.STATIONS_LIVE_TIMEOUT_MS === 1500 && live.STATIONS_LIVE_TTL_MS <= 15_000);

  section("záznam upozornění pro studio (alerts-log.json)");
  const e = (at: number, key: string) => ({ at, key, message: `${key}@${at}` });
  let log = alerts.appendAlertEntry([], e(1000, "a"));
  log = alerts.appendAlertEntry(log, e(2000, "a"));
  check("stejný klíč do 5 min jen jednou", log.length === 1);
  log = alerts.appendAlertEntry(log, e(3000, "b"));
  log = alerts.appendAlertEntry(log, e(1000 + 5 * 60_000, "a"));
  check("jiný klíč / po 5 min zapsáno, nejnovější první", log.length === 3 && log[0]!.key === "a" && log[1]!.key === "b");
  let many: ReturnType<typeof alerts.appendAlertEntry> = [];
  for (let i = 0; i < 40; i++) many = alerts.appendAlertEntry(many, e(i * 1000, `k${i}`));
  check("strop 30 záznamů", many.length === 30 && many[0]!.key === "k39");
  check("poškozené záznamy se zahodí", alerts.appendAlertEntry([null as never, { at: "x" } as never], e(1, "z")).length === 1);

  section("nepřekrývání stanic (station-airplay.ts)");
  const U1 = "aaaaaaaa-0000-4000-8000-000000000001";
  const U2 = "aaaaaaaa-0000-4000-8000-000000000002";
  const now = 10_000_000;
  const marks = [
    { station: "barz", at: now, entries: [{ uuid: U1, until: now + 60_000 }, { uuid: U2, until: now - 1 }, { uuid: "../x", until: now + 60_000 }] },
    { station: "miss", at: now, entries: [{ uuid: U2, until: now + 60_000 }] },
  ];
  const blockedMiss = air.blockedByOtherStations(marks, "miss", now);
  check("miss blokuje, co hraje barz (jen platné záznamy)", blockedMiss.has(U1) && !blockedMiss.has(U2) && blockedMiss.size === 1);
  check("vlastní záznam stanici neblokuje", !air.blockedByOtherStations(marks, "barz", now).has(U1));
  check("strop 45 min i při chybném until", air.blockedByOtherStations([{ station: "barz", at: now, entries: [{ uuid: U1, until: now + 10 * 3600_000 }] }], "miss", now + 46 * 60_000).size === 0);
  check("cooldown = konec skladby + délka skladby", air.airplayUntil(now - 60_000, 200, now) === now - 60_000 + 400_000);
  check("neznámá délka → 8 min", air.airplayUntil(null, null, now) === now + 8 * 60_000);
  const cat = [U1, U2, "c1", "c2", "c3", "c4"];
  check("vyřadí jen blokované z katalogu", JSON.stringify(air.airplayExclusions(new Set([U1, "jinde"]), cat, new Set())) === JSON.stringify([U1]));
  check("málo kandidátů → nevyřadí nic (radši opakování než ticho)", air.airplayExclusions(new Set([U1, U2]), [U1, U2, "c1", "c2"], new Set(["c1"])).length === 0);

  const cwd = process.cwd();
  const work = path.join(tmp, "airplay");
  mkdirSync(path.join(work, "downloads"), { recursive: true });
  process.chdir(work);
  try {
    env.STATIONS_FILE = writeStations("shared.json", [MISS_SHARED, BARZ_SHARED]);
    st.reloadStations();
    check("pojistka zapnutá jen u víc stanic", air.isAirplayGuardEnabled());
    env.RADIO_STATION_NO_OVERLAP = "0";
    check("RADIO_STATION_NO_OVERLAP=0 vypne", !air.isAirplayGuardEnabled());
    delete env.RADIO_STATION_NO_OVERLAP;
    check("soubor v kořeni sdílené knihovny", air.airplayFile("barz") === path.join(work, "downloads", ".airplay-barz.json"));
    let threwAir = false;
    try {
      air.airplayFile("../x");
    } catch {
      threwAir = true;
    }
    check("airplayFile odmítne neznámé id", threwAir);
    await st.runWithStation("barz", () => air.publishAirplay([{ uuid: U1.toUpperCase(), until: Date.now() + 60_000 }, { uuid: "bad", until: 1 }]));
    const fromMiss = await st.runWithStation("miss", () => air.readOtherAirplay());
    check("miss čte záznam barz (UUID malými, nesmysl pryč)", fromMiss.length === 1 && fromMiss[0]!.station === "barz" && fromMiss[0]!.entries.length === 1 && fromMiss[0]!.entries[0]!.uuid === U1);
    check("barz nečte sám sebe", (await st.runWithStation("barz", () => air.readOtherAirplay())).length === 0);
    check("blokováno pro miss", air.blockedByOtherStations(fromMiss, "miss", Date.now()).has(U1));
    env.STATIONS_FILE = writeStations("legacy-own.json", [MISS, BARZ]);
    st.reloadStations();
    check("vlastní knihovna barz (libraryDir) → záznamy se nesdílí", (await st.runWithStation("miss", () => air.readOtherAirplay())).length === 0);
    env.STATIONS_FILE = writeStations("one-air.json", [MISS_SHARED]);
    st.reloadStations();
    check("jedna stanice → pojistka vypnutá", !air.isAirplayGuardEnabled());
  } finally {
    process.chdir(cwd);
  }
}

const RAP = ["rap", "hip hop", "hip-hop", "hiphop", "trap", "drill", "boom bap", "grime", "český rap", "slovenský rap"];
const MISS_SHARED = { ...MISS, library: "shared", genres: { exclude: RAP, includeUntagged: true } };
const { libraryDir: _legacyLib, ...BARZ_BASE } = BARZ;
void _legacyLib;
const BARZ_SHARED = { ...BARZ_BASE, library: "shared", genres: { include: RAP, includeUntagged: false } };

async function sharedLibraryTests(
  st: typeof import("../src/lib/stations"),
  lib: typeof import("../src/lib/library"),
): Promise<void> {
  const flt = await import("../src/lib/station-filter");
  const locks = await import("../src/lib/file-lock");

  section("sdílená knihovna — konfigurace");
  env.STATIONS_FILE = writeStations("shared.json", [MISS_SHARED, BARZ_SHARED]);
  st.reloadStations();
  check("dvě stanice se sdílenou knihovnou", st.isMultiStation() && st.getStation("barz")?.sharedLibrary === true);
  check("barz knihovna = downloads/ (sdílená)", st.stationPaths("barz").libraryDir === path.join(process.cwd(), "downloads"));
  check("barz data zůstává vlastní", st.stationPaths("barz").dataDir === path.join(process.cwd(), "stations", "barz", "data"));
  check("miss beze změny", st.stationPaths("miss").libraryDir === path.join(process.cwd(), "downloads") && st.stationPaths("miss").dataDir === path.join(process.cwd(), "downloads"));
  check("žánrový filtr barz načten", st.getStation("barz")?.genres?.include?.includes("hip hop") === true && st.getStation("barz")?.genres?.includeUntagged === false);
  check("žánrový filtr miss načten", st.getStation("miss")?.genres?.exclude?.includes("rap") === true && st.getStation("miss")?.genres?.includeUntagged === true);
  env.STATIONS_FILE = writeStations("shared-nodata.json", [MISS_SHARED, { ...BARZ_SHARED, dataDir: undefined }]);
  st.reloadStations();
  check("sdílená bez dataDir → stations/<id>/data", st.stationPaths("barz").dataDir === path.join(process.cwd(), "stations", "barz", "data"));
  env.STATIONS_FILE = writeStations("shared-implicit.json", [MISS, { ...BARZ_BASE }]);
  st.reloadStations();
  check("bez library i libraryDir = sdílená", st.getStation("barz")?.sharedLibrary === true && st.stationPaths("barz").libraryDir === path.join(process.cwd(), "downloads"));
  env.STATIONS_FILE = writeStations("shared-datadir-clash.json", [MISS_SHARED, { ...BARZ_SHARED, dataDir: "downloads" }]);
  st.reloadStations();
  check("sdílená s dataDir = downloads → odmítnuta (stav by se pletl)", st.getStation("barz") === null);
  env.STATIONS_FILE = writeStations("shared-evil-data.json", [MISS_SHARED, { ...BARZ_SHARED, dataDir: "../x" }]);
  st.reloadStations();
  check("sdílená s dataDir .. → odmítnuta", st.getStation("barz") === null);
  env.STATIONS_FILE = writeStations("weird-library.json", [MISS_SHARED, { ...BARZ_SHARED, library: "own" }]);
  st.reloadStations();
  check("library jiná než shared bez libraryDir → odmítnuta", st.getStation("barz") === null);
  env.STATIONS_FILE = writeStations("legacy.json", [MISS, BARZ]);
  st.reloadStations();
  check("stará podoba libraryDir funguje (vlastní knihovna)", st.getStation("barz")?.sharedLibrary === false && st.stationPaths("barz").libraryDir === path.join(process.cwd(), "stations", "barz", "downloads"));
  check("parseGenreFilter: nesmysl → bez filtru", st.parseGenreFilter("rap") === undefined && st.parseGenreFilter({ include: [1, ""] }) === undefined);
  check("parseGenreFilter: malá písmena, bez duplicit", JSON.stringify(st.parseGenreFilter({ include: ["Rap", "rap", " Trap "] })?.include) === JSON.stringify(["rap", "trap"]));

  section("žánrový filtr (rap/hip-hop → barz, ostatní → miss)");
  env.STATIONS_FILE = writeStations("shared.json", [MISS_SHARED, BARZ_SHARED]);
  st.reloadStations();
  const T = (over: Record<string, unknown> = {}) => ({ uuid: "00000000-0000-4000-8000-000000000001", artist: "Někdo", ...over });
  const both = (track: ReturnType<typeof T>, ctx: Parameters<typeof flt.stationAllows>[2] = {}) =>
    `${flt.stationAllows("miss", track, ctx) ? "M" : "-"}${flt.stationAllows("barz", track, ctx) ? "B" : "-"}`;
  check("AI „český rap“ → jen barz", both(T(), { aiGenre: "český rap" }) === "-B");
  check("AI „hip hop“ → jen barz", both(T(), { aiGenre: "hip hop" }) === "-B");
  check("info genres „Hip-Hop/Rap“ → jen barz", both(T({ genres: ["Hip-Hop/Rap"] })) === "-B");
  check("info genre „trap“ → jen barz", both(T({ genre: "trap" })) === "-B");
  check("„czech drill“ → barz", both(T(), { aiGenre: "czech drill" }) === "-B");
  check("pop → jen miss", both(T(), { aiGenre: "pop" }) === "M-");
  check("rock / edm / r&b → jen miss", ["rock", "edm", "r&b", "drum and bass", "trance"].every((g) => both(T(), { aiGenre: g }) === "M-"));
  check("bez žánru → jen miss", both(T()) === "M-");
  check("info genres má přednost před AI", both(T({ genres: ["pop"] }), { aiGenre: "hip hop" }) === "M-");
  check("ruční [barz] přebije pop", both(T({ stations: ["barz"] }), { aiGenre: "pop" }) === "-B");
  check("ruční [miss] přebije rap", both(T({ stations: ["miss"] }), { aiGenre: "český rap" }) === "M-");
  check("ruční [miss, barz] = obě", both(T({ stations: ["miss", "barz"] }), { aiGenre: "pop" }) === "MB");
  check("ruční [] = nikde", both(T({ stations: [] }), { aiGenre: "pop" }) === "--");
  check("ruční jen s neznámou stanicí → automatika", both(T({ stations: ["zrusena"] }), { aiGenre: "pop" }) === "M-");
  check("ruční s traversal id → ignorováno", both(T({ stations: ["../barz", "barz/.."] }), { aiGenre: "rap" }) === "-B");
  check("ruční neplatný typ → automatika", both(T({ stations: "barz" }), { aiGenre: "pop" }) === "M-");
  for (const evil of ["../miss", "barz/../miss", "BARZ", "", "nope", "miss\0"]) {
    check(`stationAllows(„${evil}“) = false`, !flt.stationAllows(evil, T(), { aiGenre: "pop" }) && !flt.stationAllows(evil, T(), { aiGenre: "rap" }));
  }
  check("celá slova: grape / trance / drum and bass ≠ rap/drill", !flt.genreMatches("grape", RAP) && !flt.genreMatches("trance", RAP) && !flt.genreMatches("drum and bass", RAP));
  check("diakritika a pomlčky: „Slovenský RAP“, „hip-hop“", flt.genreMatches("Slovenský RAP", ["slovensky rap"]) && flt.genreMatches("hip-hop", ["hip hop"]));
  const rapper = { uuid: "00000000-0000-4000-8000-000000000002", artist: "Yzomandias" };
  const fresh = { uuid: "00000000-0000-4000-8000-000000000003", artist: "Yzomandias feat. Nik Tendo" };
  const idx = flt.buildArtistGenreIndex([rapper, fresh], (u) => (u === rapper.uuid ? "český rap" : null));
  check("bez žánru, ale interpret rapuje → barz (žánr interpreta)", both(fresh, { artistIndex: idx }) === "-B");
  check("žánr interpreta: zdroj „artist“", flt.trackGenreTags(fresh, null, idx).source === "artist");
  check("stationsForTrack pořadí jako stations.json", JSON.stringify(flt.stationsForTrack(T({ stations: ["barz", "miss"] }))) === JSON.stringify(["miss", "barz"]));
  env.STATIONS_FILE = writeStations("one-shared.json", [MISS_SHARED]);
  st.reloadStations();
  check("jedna stanice: hraje vše (i rap)", flt.stationAllows("miss", T(), { aiGenre: "rap" }) && flt.stationAllows("miss", T({ stations: ["barz"] })));

  section("souběh: zámky a info.json");
  const cwd = process.cwd();
  const work = path.join(tmp, "work");
  mkdirSync(path.join(work, "downloads"), { recursive: true });
  process.chdir(work);
  try {
    env.STATIONS_FILE = writeStations("shared.json", [MISS_SHARED, BARZ_SHARED]);
    st.reloadStations();
    const uuid = "11111111-2222-4333-8444-555555555555";
    await lib.writeTrackInfo({ uuid, title: "A", artist: "B", status: "ready", createdAt: "x", updatedAt: "x" } as never);
    // Dvě souběžné změny různých polí (jako dvě stanice) — žádná se nesmí ztratit.
    await Promise.all([
      lib.updateTrackInfo(uuid, { stations: ["barz"] }),
      lib.updateTrackInfo(uuid, { playDuration: 123 }),
      st.runWithStation("barz", () => lib.updateTrackInfo(uuid, { trimStart: 1 })),
    ]);
    const raw = JSON.parse(readFileSync(path.join(work, "downloads", uuid, "info.json"), "utf8")) as Record<string, unknown>;
    check("souběžné updateTrackInfo nic neztratí", JSON.stringify(raw.stations) === '["barz"]' && raw.playDuration === 123 && raw.trimStart === 1 && raw.title === "A");
    await lib.updateTrackInfo(uuid, { stations: undefined });
    const raw2 = JSON.parse(readFileSync(path.join(work, "downloads", uuid, "info.json"), "utf8")) as Record<string, unknown>;
    check("stations: undefined = zpět na automatiku (pole pryč)", !("stations" in raw2) && raw2.playDuration === 123);
    check("updateTrackInfo u neexistující skladby → null, složku nezaloží", (await lib.updateTrackInfo("99999999-2222-4333-8444-555555555555", { plays: 1 } as never)) === null && !existsSync(path.join(work, "downloads", "99999999-2222-4333-8444-555555555555")));
    check("žádný zbylý zámek", !existsSync(path.join(work, "downloads", uuid, "info.json.lock")));
    const lease = lib.libraryLeasePath("tempo-scan");
    check("pronájem v kořeni sdílené knihovny (i pro barz)", st.runWithStation("barz", () => lib.libraryLeasePath("tempo-scan")) === lease);
    check("pronájem: první volání ho získá", await locks.tryLease(lease, 60_000));
    check("pronájem: stejný proces ho prodlouží", await locks.tryLease(lease, 60_000));
    writeFileSync(lease, JSON.stringify({ owner: "jiny:proces", until: Date.now() + 60_000 }), "utf8");
    check("pronájem drží jiný proces → ne", !(await locks.tryLease(lease, 60_000)));
    writeFileSync(lease, JSON.stringify({ owner: "jiny:proces", until: Date.now() - 1 }), "utf8");
    check("prošlý pronájem jiného procesu → převzít", await locks.tryLease(lease, 60_000));
    let threwLease = false;
    try {
      lib.libraryLeasePath("../x");
    } catch {
      threwLease = true;
    }
    check("libraryLeasePath odmítne traversal", threwLease);
    // Výlučnost zámku: dvě kritické sekce se nepřekryjí.
    let inside = 0;
    let overlap = false;
    const crit = () =>
      locks.withFileLock(path.join(work, "x.lock"), async () => {
        inside++;
        if (inside > 1) overlap = true;
        await new Promise((r) => setTimeout(r, 30));
        inside--;
      });
    await Promise.all([crit(), crit(), crit()]);
    check("withFileLock: sekce se nepřekrývají", !overlap);
  } finally {
    process.chdir(cwd);
  }
}

main()
  .catch((err) => {
    failed++;
    console.error("Test spadl:", err);
  })
  .finally(() => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // nevadí
    }
    console.log(`\n${passed} OK, ${failed} chyb`);
    process.exit(failed ? 1 : 0);
  });
