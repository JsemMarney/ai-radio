/**
 * Test čisté logiky useVisiblePoll (rozhodnutí, kdy tikat).
 * Spuštění: npm run test:visible-poll
 */
import { shouldPoll, shouldPollOnVisible } from "../src/lib/use-visible-poll";

let failed = 0;
function check(name: string, ok: boolean): void {
  console.log(`${ok ? "  ok " : "  FAIL"} ${name}`);
  if (!ok) failed++;
}

const base = { enabled: true, hidden: false, inFlight: false };
check("viditelná záložka, nic neběží → tikat", shouldPoll(base) === true);
check("skrytá záložka → netikat", shouldPoll({ ...base, hidden: true }) === false);
check("rozběhnuté volání → netikat (žádný překryv)", shouldPoll({ ...base, inFlight: true }) === false);
check("vypnuto → netikat", shouldPoll({ ...base, enabled: false }) === false);
check("návrat viditelnosti → hned zavolat", shouldPollOnVisible(base) === true);
check("návrat viditelnosti při běžícím volání → nezdvojit", shouldPollOnVisible({ ...base, inFlight: true }) === false);
check("návrat viditelnosti při vypnutém pollingu → nic", shouldPollOnVisible({ ...base, enabled: false }) === false);

if (failed) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log("\nvisible-poll: all ok");
