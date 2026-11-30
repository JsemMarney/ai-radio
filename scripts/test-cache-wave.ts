/**
 * Testy sdílené cache webu a SSE fan-outu (bez skutečného broadcasteru — falešné brokery na
 * náhodných portech).
 *   npx tsx scripts/test-cache-wave.ts   (nebo npm run test:cache)
 *
 * Pokrývá: TTL, single-flight (N souběžných = 1 výpočet), izolaci stanic, invalidaci, necacheování
 * chyb, strop položek, hlavičky Cache-Control / Vary, ETag/304 knihovny, invalidaci přání po POST,
 * a SSE hub (N posluchačů = 1 spojení na broker, poslední stav pro nového, úklid po odchodu).
 */
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const env = process.env as Record<string, string | undefined>;
const tmp = mkdtempSync(path.join(os.tmpdir(), "cache-wave-"));
const file = path.join(tmp, "two.json");
const base = { colors: { accent: "#e5202e" }, tagline: "t", logoUrl: "/brand/logo.svg" };
writeFileSync(
  file,
  JSON.stringify([
    { ...base, id: "miss", default: true, name: "Miss", libraryDir: "downloads", dataDir: "downloads", streamPort: 8788 },
    { ...base, id: "barz", name: "BARZ", libraryDir: "stations/barz/downloads", dataDir: "stations/barz/data", streamPort: 8789 },
  ]),
  "utf8",
);
env.STATIONS_FILE = file;
env.RADIO_SSE_HUB_LINGER_MS = "100";
delete env.STATION_ID;
delete env.RADIO_BROKER_SECRET;
delete env.DEBUG_CACHE;

let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) console.log(`  ok   ${name}`);
  else {
    failed++;
    console.log(`  FAIL ${name}`);
  }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Falešný broker stanice: počítá dotazy podle cesty, /events drží otevřené a umí poslat událost. */
function fakeBroker(station: string) {
  const hits = new Map<string, number>();
  const sse = new Set<http.ServerResponse>();
  let requestsPending = 0;
  const server = http.createServer((req, res) => {
    const p = (req.url ?? "/").split("?")[0]!;
    hits.set(p, (hits.get(p) ?? 0) + 1);
    if (p === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ station, n: 0 })}\n\n`);
      sse.add(res);
      res.on("close", () => sse.delete(res));
      return;
    }
    // Malé zpoždění, ať se souběžné dotazy opravdu potkají.
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (p === "/status") res.end(JSON.stringify({ station, broadcasting: true, listeners: 3 }));
      else if (p === "/library") res.end(JSON.stringify({ requests: true, tracks: [{ uuid: station }] }));
      else if (p === "/requests") res.end(JSON.stringify({ enabled: true, tracks: [], pending: requestsPending }));
      else if (p === "/request") {
        requestsPending++;
        res.end(JSON.stringify({ ok: true }));
      } else res.end(JSON.stringify({ station, path: p }));
    }, 20);
  });
  return {
    hits,
    sse,
    server,
    count: (p: string) => hits.get(p) ?? 0,
    push: (obj: unknown) => {
      for (const r of sse) r.write(`: keepalive\n\ndata: ${JSON.stringify(obj)}\n\n`);
    },
    listen: () => new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port))),
  };
}

/** Přečte z SSE streamu text, dokud nesplní podmínku (nebo timeout). */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, acc: { text: string }, cond: (t: string) => boolean, ms = 2000): Promise<boolean> {
  const dec = new TextDecoder();
  const deadline = Date.now() + ms;
  while (!cond(acc.text)) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    const r = await Promise.race([reader.read(), wait(left).then(() => null)]);
    if (!r || r.done) return cond(acc.text);
    acc.text += dec.decode(r.value, { stream: true });
  }
  return true;
}

async function main(): Promise<void> {
  const miss = fakeBroker("miss");
  const barz = fakeBroker("barz");
  env.RADIO_BROKER_URL = `http://127.0.0.1:${await miss.listen()}`;
  env.RADIO_BROKER_URL_BARZ = `http://127.0.0.1:${await barz.listen()}`;

  const st = await import("../src/lib/stations");
  st.reloadStations();
  const sc = await import("../src/lib/shared-cache");

  // --- jádro cache ---
  let clock = 1_000_000;
  sc.__setSharedCacheClock(() => clock);
  let n = 0;
  const load = async () => {
    n++;
    await wait(10);
    return { v: n };
  };
  const results = await Promise.all(Array.from({ length: 50 }, () => sc.sharedCached("t:a", 1000, load)));
  check("single-flight: 50 souběžných = 1 výpočet", n === 1 && results.every((r) => r === results[0]));
  check("loads čítač = 1", sc.sharedCacheLoads("t:a") === 1);
  await sc.sharedCached("t:a", 1000, load);
  check("TTL: v platnosti z cache", n === 1);
  clock += 1001;
  await sc.sharedCached("t:a", 1000, load);
  check("TTL: po vypršení nový výpočet", n === 2);
  sc.invalidateShared("t:");
  await sc.sharedCached("t:a", 1000, load);
  check("invalidace prefixem → nový výpočet", n === 3);
  let fails = 0;
  const failing = async () => {
    fails++;
    return null;
  };
  await sc.sharedCached("t:f", 1000, failing);
  await sc.sharedCached("t:f", 1000, failing);
  check("selhání (null) se necacheuje", fails === 2);
  await sc.sharedCached("t:x", 1000, async () => {
    throw new Error("boom");
  });
  check("výjimka = null, necacheuje se", (await sc.sharedCached("t:x", 1000, async () => 7)) === 7);
  for (let i = 0; i < sc.SHARED_CACHE_MAX_ENTRIES + 20; i++) await sc.sharedCached(`cap:${i}`, 60_000, async () => i);
  let reloaded = false;
  await sc.sharedCached("cap:0", 60_000, async () => ((reloaded = true), 0));
  check("strop položek: nejstarší vypadne", reloaded);
  sc.__setSharedCacheClock(null);
  sc.__resetSharedCache();

  // --- izolace stanic ---
  const keyMiss = st.runWithStation("miss", () => sc.stationKey("x"));
  const keyBarz = st.runWithStation("barz", () => sc.stationKey("x"));
  check("stationKey nese stanici", keyMiss === "miss:x" && keyBarz === "barz:x");

  // --- hlavičky ---
  const h = sc.publicCacheHeaders(2, 5);
  check("Cache-Control public + s-maxage + swr", h["Cache-Control"] === "public, max-age=2, s-maxage=2, stale-while-revalidate=5");
  check("Vary: Cookie, X-Station (víc stanic)", /cookie/i.test(h.Vary ?? "") && /x-station/i.test(h.Vary ?? ""));
  check("Vary bez duplicit", sc.publicCacheHeaders(5, 30, "Cookie").Vary!.split(",").length === 2);

  // --- skutečné route handlery proti falešným brokerům ---
  const r = (url: string, hd: Record<string, string> = {}) => new Request(url, { headers: hd });
  // GET bez parametru v typu (handler nečte request), withStation ho ale z requestu potřebuje.
  const status = (await import("../src/app/api/radio/status/route")) as unknown as { GET: (q: Request) => Promise<Response> };
  const nowplaying = await import("../src/app/api/nowplaying/route");
  const resM = await Promise.all(Array.from({ length: 50 }, () => status.GET(r("http://x/api/radio/status", { "x-station": "miss" }))));
  const resB = await Promise.all(Array.from({ length: 50 }, () => status.GET(r("http://x/api/radio/status", { "x-station": "barz" }))));
  const bodiesM = await Promise.all(resM.map((x) => x.json() as Promise<{ station?: string }>));
  const bodiesB = await Promise.all(resB.map((x) => x.json() as Promise<{ station?: string }>));
  check("status: 50 posluchačů miss = 1 dotaz na broker", miss.count("/status") === 1);
  check("status: 50 posluchačů barz = 1 dotaz na broker", barz.count("/status") === 1);
  check("status: stanice se nemíchají", bodiesM.every((b) => b.station === "miss") && bodiesB.every((b) => b.station === "barz"));
  const vary = resM[0]!.headers.get("vary") ?? "";
  check("status: Vary Cookie + X-Station", /cookie/i.test(vary) && /x-station/i.test(vary));
  check("status: public s-maxage", /public/.test(resM[0]!.headers.get("cache-control") ?? "") && /s-maxage=2/.test(resM[0]!.headers.get("cache-control") ?? ""));
  await nowplaying.GET(r("http://x/api/nowplaying", { "x-station": "miss" }));
  check("nowplaying sdílí stav se /status (žádný další dotaz)", miss.count("/status") === 1);

  // knihovna: ETag → 304
  const library = await import("../src/app/api/radio/library/route");
  const l1 = await library.GET(r("http://x/api/radio/library", { "x-station": "barz" }));
  const etag = l1.headers.get("etag") ?? "";
  const l2 = await library.GET(r("http://x/api/radio/library", { "x-station": "barz", "if-none-match": etag }));
  check("knihovna: ETag + 304 bez těla", !!etag && l2.status === 304 && (await l2.text()) === "");
  const l3 = await library.GET(r("http://x/api/radio/library", { "x-station": "miss", "if-none-match": etag }));
  check("knihovna: ETag jiné stanice neplatí (200)", l3.status === 200 && ((await l3.json()) as { tracks: { uuid: string }[] }).tracks[0]!.uuid === "miss");
  check("knihovna: 1 dotaz na broker na stanici", barz.count("/library") === 1 && miss.count("/library") === 1);

  // přání: cache + invalidace po POST /request
  const requests = await import("../src/app/api/radio/requests/route");
  const request = await import("../src/app/api/radio/request/route");
  const q1 = (await (await requests.GET(r("http://x/api/radio/requests?search=a", { "x-station": "miss" }))).json()) as { pending: number };
  await requests.GET(r("http://x/api/radio/requests?search=a", { "x-station": "miss" }));
  check("přání: druhý dotaz z cache", miss.count("/requests") === 1);
  await requests.GET(r("http://x/api/radio/requests?search=b", { "x-station": "miss" }));
  check("přání: jiné hledání = jiný klíč", miss.count("/requests") === 2);
  const songs = await import("../src/lib/song-requests");
  if (songs.areSongRequestsEnabled()) {
    const post = await request.POST(
      new Request("http://x/api/radio/request", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-station": "miss" },
        body: JSON.stringify({ uuid: "00000000-0000-4000-8000-000000000001" }),
      }),
    );
    const q2 = (await (await requests.GET(r("http://x/api/radio/requests?search=a", { "x-station": "miss" }))).json()) as { pending: number };
    check("přání: po úspěšném POST se cache zahodí", post.status === 200 && q2.pending === q1.pending + 1);
  } else {
    console.log("  skip přání vypnutá — invalidace po POST netestována");
  }

  // --- SSE hub ---
  const hub = await import("../src/lib/sse-hub");
  const released: number[] = [];
  const subs = Array.from({ length: 20 }, (_, i) => {
    const ac = new AbortController();
    const stream = hub.subscribeStationEvents("miss", ac.signal, () => released.push(i));
    return { ac, reader: stream.getReader(), acc: { text: "" } };
  });
  const gotFirst = await Promise.all(subs.map((s) => readUntil(s.reader, s.acc, (t) => t.includes('"n":0'))));
  check("SSE: 20 posluchačů dostalo stav", gotFirst.every(Boolean));
  check("SSE: 1 spojení na broker", miss.count("/events") === 1 && miss.sse.size === 1);
  miss.push({ station: "miss", n: 1 });
  const gotPush = await Promise.all(subs.map((s) => readUntil(s.reader, s.acc, (t) => t.includes('"n":1'))));
  check("SSE: událost došla všem", gotPush.every(Boolean));
  check("SSE: keepalive brokeru se nepřeposílá", subs.every((s) => !s.acc.text.includes("keepalive")));
  const late = hub.subscribeStationEvents("miss", undefined, () => {});
  const lateAcc = { text: "" };
  const lateReader = late.getReader();
  check("SSE: nový posluchač hned dostane poslední stav", await readUntil(lateReader, lateAcc, (t) => t.includes('"n":1') && !t.includes('"n":0')));
  const other = hub.subscribeStationEvents("barz", undefined, () => {});
  const otherAcc = { text: "" };
  const otherReader = other.getReader();
  check("SSE: jiná stanice = vlastní spojení a data", (await readUntil(otherReader, otherAcc, (t) => t.includes('"barz"'))) && !otherAcc.text.includes('"miss"') && barz.count("/events") === 1);
  check("SSE stats: 2 huby, 22 posluchačů", hub.sseHubStats().hubs === 2 && hub.sseHubStats().clients === 22);

  for (const s of subs) s.ac.abort();
  await lateReader.cancel();
  await otherReader.cancel();
  check("SSE: odchod uvolní sloty (onClose jednou)", released.length === 20 && new Set(released).size === 20);
  await wait(400);
  check("SSE: po odchodu všech se upstream zavře", miss.sse.size === 0 && barz.sse.size === 0 && hub.sseHubStats().hubs === 0);

  // výpadek brokeru → offline
  barz.server.close();
  for (const c of barz.sse) c.destroy();
  barz.server.closeAllConnections?.();
  await wait(50);
  const down = hub.subscribeStationEvents("barz", undefined, () => {});
  const downReader = down.getReader();
  const downAcc = { text: "" };
  check("SSE: nedostupný broker → offline událost", await readUntil(downReader, downAcc, (t) => t.includes('"offline":true')));
  await downReader.cancel();
  await wait(300);

  miss.server.close();
  miss.server.closeAllConnections?.();
  console.log(failed ? `\n${failed} selhalo` : "\nVše prošlo");
  process.exit(failed ? 1 : 0);
}

void main();
