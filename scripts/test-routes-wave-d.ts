/**
 * Testy vlny D (bez sítě): explicitní stanice vyhrává nad cookie, Vary u cacheovaných odpovědí,
 * publicError nevrací interní text.
 *   npx tsx scripts/test-routes-wave-d.ts   (nebo npm run test:routes-d)
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const env = process.env as Record<string, string | undefined>;
const tmp = mkdtempSync(path.join(os.tmpdir(), "routes-d-"));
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

let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) console.log(`  ok   ${name}`);
  else {
    failed++;
    console.log(`  FAIL ${name}`);
  }
}

async function main(): Promise<void> {
  const st = await import("../src/lib/stations");
  st.reloadStations();
  check("multi-station zapnuto", st.isMultiStation());

  const r = (url: string, h: Record<string, string> = {}) => new Request(url, { headers: h });
  const cookieMiss = { cookie: "station=miss" };
  check("hlavička x-station vyhrává nad cookie", st.resolveStationId(r("http://x/api/studio/q", { ...cookieMiss, "x-station": "barz" })) === "barz");
  check("?station= vyhrává nad cookie", st.resolveStationId(r("http://x/api/library?station=barz", cookieMiss)) === "barz");
  check("bez hlavičky platí cookie (zpětná kompatibilita)", st.resolveStationId(r("http://x/api/library", { cookie: "station=barz" })) === "barz");
  check("neplatná hlavička → cookie", st.resolveStationId(r("http://x/a", { "x-station": "../x", cookie: "station=barz" })) === "barz");
  check("withStation: kontext z hlavičky, ne z cookie", await st.withStation(async (_q: Request) => st.currentStationId())(r("http://x/a", { ...cookieMiss, "x-station": "barz" })) === "barz");
  check("hasExplicitStation: hlavička", st.hasExplicitStation(r("http://x/a", { "x-station": "barz" })));
  check("hasExplicitStation: jen cookie = ne", !st.hasExplicitStation(r("http://x/a", cookieMiss)));

  const v = st.stationVary("Host, X-Forwarded-Host");
  check("Vary obsahuje Cookie a X-Station", /cookie/i.test(v) && /x-station/i.test(v) && /host/i.test(v));
  check("Vary bez duplicit", st.stationVary("cookie, X-Station").split(",").length === 2);

  // Feed: hlavičky skutečné route (broker nedostupný → prázdný feed, hlavičky se nastaví stejně).
  try {
    const feed = await import("../src/app/api/radio/feed/route");
    const res = await feed.GET(r("http://localhost/api/radio/feed?format=json", cookieMiss) as never);
    const vary = res.headers.get("vary") ?? "";
    check("feed: Vary obsahuje Cookie a X-Station", /cookie/i.test(vary) && /x-station/i.test(vary));
  } catch (e) {
    check(`feed route načtena (${e instanceof Error ? e.message : e})`, false);
  }

  const { publicError, UserFacingError, GENERIC_ERROR_CS } = await import("../src/lib/api-error");
  const origErr = console.error;
  const logged: string[] = [];
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  const secret = "ENOENT C:\secret\path token=abc";
  const out = publicError(new Error(secret), "Import selhal.", { context: "[t]" });
  const outStr = publicError("raw " + secret, undefined, { context: "[t]" });
  const user = publicError(new UserFacingError("Neplatný odkaz."), "x", { context: "[t]" });
  class Custom extends Error {}
  const pass = publicError(new Custom("vlastní"), "x", { context: "[t]", passThrough: [Custom] });
  console.error = origErr;
  check("publicError: interní text nejde ven", out === "Import selhal." && !out.includes("secret"));
  check("publicError: string chyba → generická", outStr === GENERIC_ERROR_CS);
  check("publicError: UserFacingError projde", user === "Neplatný odkaz.");
  check("publicError: passThrough třída projde", pass === "vlastní");
  check("publicError: detail zalogován", logged.some((l) => l.includes("secret") && l.includes("[t]")));

  console.log(failed ? `\n${failed} selhalo` : "\nVše prošlo");
  process.exit(failed ? 1 : 0);
}

void main();
