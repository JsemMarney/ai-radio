/** Adresy stanic (/barz/player …) a rezervovaná id. Spuštění: npm run test:station-paths */
import { RESERVED_STATION_IDS, isMultiStation, stationFromPath, listStations } from "../src/lib/stations";
import { stationPath } from "../src/lib/station-metadata";
import { stationAllows } from "../src/lib/station-filter";

let fail = 0;
const ok = (c: boolean, m: string) => {
  console.log(`${c ? "OK  " : "FAIL"} ${m}`);
  if (!c) fail++;
};

ok(isMultiStation() && listStations().length >= 2, "config/stations.json má víc stanic");
const ids = listStations().map((s) => s.id);
const other = ids[1]!;
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
ok(eq(stationFromPath(`/${other}/player`), { id: other, rest: "/player" }), `/${other}/player → stanice ${other}, /player`);
ok(eq(stationFromPath(`/${other}/api/radio/stream`), { id: other, rest: "/api/radio/stream" }), "stream pod předponou");
ok(eq(stationFromPath(`/${other}`), { id: other, rest: "/" }), "kořen stanice → rest /");
ok(eq(stationFromPath(`/${ids[0]}/studio/x`), { id: ids[0], rest: "/studio/x" }), "výchozí stanice jde taky s předponou");
for (const p of ["/player", "/api/radio/status", "/studio", "/embed", "/privacy", "/nope/player", "/Barz/player", "/", `/${other}%2fstudio`]) {
  ok(stationFromPath(p) === null, `${p} není adresa stanice`);
}
ok(["api", "player", "studio", "embed", "privacy", "terms", "dev", "brand", "icons"].every((r) => RESERVED_STATION_IDS.has(r)), "rezervovaná id");
ok(ids.every((i) => !RESERVED_STATION_IDS.has(i)), "žádná stanice nemá rezervované id");
ok(stationPath("/player", other) === `/${other}/player`, "canonical / sdílení = /<id>/player");
ok(stationPath("/player", ids[0]!) === "/player", "výchozí stanice = čistý /player");
// Tematická stanice (manualOnly): bez ručního přiřazení nehraje nic, s přiřazením jen tu skladbu.
if (ids.includes("northstar")) {
  const plain = { uuid: "test", title: "x", artist: "y" };
  ok(!stationAllows("northstar", plain), "northstar: neoznačená skladba nehraje");
  ok(stationAllows("northstar", { ...plain, stations: ["northstar"] }), "northstar: ručně přiřazená hraje");
  ok(stationAllows("miss", plain), "miss: neoznačená skladba hraje");
}
console.log(fail ? `\n${fail} selhalo` : "\nVše prošlo");
process.exit(fail ? 1 : 0);
