/** Test čisté logiky push odběrů per stanice: npx tsx scripts/test-push-stations.ts */
import { addStation, normalizeStations, removeStation, shouldUnsubscribeBrowser } from "../src/lib/push-stations";

let failed = 0;
function check(name: string, cond: boolean) {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

let l: string[] = [];
l = addStation(l, "miss");
check("jedna stanice: odhlášení volá browser unsubscribe", shouldUnsubscribeBrowser(l, "miss"));
l = addStation(addStation(l, "barz"), "barz");
check("add je idempotentní", eq(l, ["miss", "barz"]));
check("dvě stanice: odhlášení miss NEvolá browser unsubscribe", !shouldUnsubscribeBrowser(l, "miss"));
l = removeStation(l, "miss");
check("remove odebere jen miss", eq(l, ["barz"]));
check("poslední zbylá: odhlášení barz volá browser unsubscribe", shouldUnsubscribeBrowser(l, "barz"));
check("prázdný seznam (legacy): volá browser unsubscribe", shouldUnsubscribeBrowser([], "miss"));
check("normalize zahodí neplatné a duplicity", eq(normalizeStations(["a", "a", "../x", 5, "b"]), ["a", "b"]));
check("normalize nepole -> []", eq(normalizeStations(null), []));
if (failed) process.exit(1);
