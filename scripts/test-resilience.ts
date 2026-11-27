/**
 * Test čistých pomocných funkcí odolnosti vysílání (src/lib/resilience.ts).
 * Spuštění: npx tsx scripts/test-resilience.ts   (nebo npm run test:resilience)
 * Bez sítě, bez ffmpeg, bez AI. Exit kód ≠ 0 při chybě.
 */
import {
  ENCODER_RESTART_MAX_MS,
  ENCODER_RESTART_MIN_MS,
  ENCODER_STABLE_MS,
  ErrorBurst,
  encoderRestartDelayMs,
  icecastReconnectDelayMs,
  isForeignLockValid,
  nextBackoffMs,
  shouldLogIcecastFail,
  withTimeout,
} from "../src/lib/resilience";

let failed = 0;

function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main(): Promise<void> {
  // ── nextBackoffMs ──
  check("backoff: start na minimu", nextBackoffMs(0, 500, 10_000) === 500);
  check("backoff: zdvojení", nextBackoffMs(500, 500, 10_000) === 1000);
  check("backoff: strop", nextBackoffMs(8000, 500, 10_000) === 10_000);
  check("backoff: NaN → minimum", nextBackoffMs(Number.NaN, 500, 10_000) === 500);

  // ── encoderRestartDelayMs ──
  const seq: number[] = [];
  let d = 0;
  for (let i = 0; i < 7; i++) {
    d = encoderRestartDelayMs(d, 200);
    seq.push(d);
  }
  check(
    "enkodér: rychlé pády 0,5 → 10 s",
    seq.join(",") === "500,1000,2000,4000,8000,10000,10000",
    seq.join(","),
  );
  check("enkodér: po stabilním běhu zpět 0,5 s", encoderRestartDelayMs(10_000, ENCODER_STABLE_MS) === ENCODER_RESTART_MIN_MS);
  check("enkodér: první pád jako dřív (0,5 s)", encoderRestartDelayMs(0, 5 * 60_000) === 500);
  check("enkodér: strop 10 s", ENCODER_RESTART_MAX_MS === 10_000);

  // ── Icecast ──
  check("icecast: 1. pokus 5 s", icecastReconnectDelayMs(1) === 5_000);
  check("icecast: 0 pokusů (odpojení) 5 s", icecastReconnectDelayMs(0) === 5_000);
  check("icecast: strop 60 s", icecastReconnectDelayMs(50) === 60_000 && icecastReconnectDelayMs(1000) === 60_000);
  check("icecast: log 1., 10., 20. pokus", shouldLogIcecastFail(1) && shouldLogIcecastFail(10) && shouldLogIcecastFail(20));
  check("icecast: nelogovat 2., 11.", !shouldLogIcecastFail(2) && !shouldLogIcecastFail(11) && !shouldLogIcecastFail(0));

  // ── lock ownership ──
  const now = 1_000_000;
  const stale = 45_000;
  check("lock: žádný → není cizí", !isForeignLockValid(null, 10, now, stale, true));
  check("lock: náš pid → není cizí", !isForeignLockValid({ pid: 10, at: now }, 10, now, stale, true));
  check("lock: cizí živý čerstvý → cizí", isForeignLockValid({ pid: 11, at: now - 5_000 }, 10, now, stale, true));
  check("lock: cizí mrtvý → přepsat", !isForeignLockValid({ pid: 11, at: now }, 10, now, stale, false));
  check("lock: cizí starý → přepsat", !isForeignLockValid({ pid: 11, at: now - stale - 1 }, 10, now, stale, true));

  // ── ErrorBurst ──
  const burst = new ErrorBurst(3, 60_000);
  check("burst: 1. chyba ne", !burst.hit(0));
  check("burst: 2. chyba ne", !burst.hit(10_000));
  check("burst: 3. chyba v okně → ano", burst.hit(20_000));
  const burst2 = new ErrorBurst(3, 60_000);
  burst2.hit(0);
  burst2.hit(1_000);
  check("burst: staré chyby vypadnou z okna", !burst2.hit(70_000) && burst2.count === 1);

  // ── withTimeout ──
  const fast = await withTimeout(Promise.resolve(42), 1_000);
  check("withTimeout: rychlý výsledek", fast === 42);
  // Časovač withTimeout je unref → bez jiné práce by proces skončil dřív; tenhle ho drží naživu.
  const keepAlive = setTimeout(() => {}, 5_000);
  const slow = await withTimeout(new Promise<number>(() => {}), 30);
  clearTimeout(keepAlive);
  check("withTimeout: vyprší → undefined", slow === undefined);
}

main()
  .catch((err: unknown) => {
    failed += 1;
    console.error(err);
  })
  .finally(() => {
    console.log(failed ? `\n${failed} test(ů) selhalo` : "\nVše OK");
    process.exit(failed ? 1 : 0);
  });
