import http from "node:http";
import { loadEnvFiles } from "../src/lib/load-env";
import { c, installConsoleFormat, radioLog } from "../src/lib/radio-log";
import { getStreamPort } from "../src/lib/radio-broker";
import {
  refreshBroadcastLock,
  releaseBroadcastLock,
  tryAcquireBroadcastLock,
} from "../src/lib/radio-state";
import { ErrorBurst, withTimeout } from "../src/lib/resilience";

import { runSpellcheckChild } from "../src/lib/spellcheck";
import { currentStation, isMultiStation, isValidStationId, stationPaths } from "../src/lib/stations";

/** Podproces pro kontrolu slov (viz src/lib/spellcheck.ts) — žádné vysílání. */
const SPELLCHECK_CHILD = process.argv.includes("--spellcheck");
if (SPELLCHECK_CHILD) runSpellcheckChild();

loadEnvFiles();
installConsoleFormat();

// Pojistka: neošetřená chyba v nějakém podprocesu/timeru nesmí shodit vysílání — zaloguje se a jede se dál.
process.on("unhandledRejection", (reason) => {
  console.error("[broadcaster] unhandledRejection:", reason);
});

let lockTimer: ReturnType<typeof setInterval> | null = null;
let exiting = false;
/** Engine je napojený (import + attach prošly) — při SIGTERM ho zastavit. */
let engineAttached = false;

/**
 * Řízené ukončení s chybou (supervize proces nahodí znovu): uvolnit lock (s limitem času) a exit.
 * Tvrdá pojistka 5 s — zaseknutý zápis locku nesmí proces držet naživu.
 */
function fatalExit(reason: string, code = 1): void {
  if (exiting) return;
  exiting = true;
  process.exitCode = code; // i kdyby proces doběhl sám (prázdná smyčka), skončí s chybou
  radioLog.err(`Broadcaster končí: ${reason.slice(0, 200)}`, `exit ${code} — supervize ho spustí znovu`);
  if (lockTimer) clearInterval(lockTimer);
  lockTimer = null;
  setTimeout(() => process.exit(code), 5_000).unref();
  void withTimeout(releaseBroadcastLock().catch(() => {}), 2_000).finally(() => process.exit(code));
}

if (!SPELLCHECK_CHILD) {
  // Jedna výjimka (ECONNRESET na socketu, EPIPE…) nesmí shodit vysílání; opakované chyby = řízený restart.
  const uncaught = new ErrorBurst(10, 60_000);
  process.on("uncaughtException", (error) => {
    console.error("[broadcaster] uncaughtException:", error);
    if (uncaught.hit(Date.now())) {
      fatalExit(`${uncaught.count} neošetřených výjimek za minutu (${error instanceof Error ? error.message : String(error)})`);
    }
  });
}

// Jeden proces = jedna stanice (env STATION_ID, výchozí = výchozí stanice ze stations.json / miss).
const requestedStation = process.env.STATION_ID?.trim();
if (!SPELLCHECK_CHILD && requestedStation && !isValidStationId(requestedStation)) {
  radioLog.err(`Neznámá stanice STATION_ID=${String(requestedStation).slice(0, 40)}`, "zkontroluj config/stations.json — končím");
  process.exit(1);
}

if (!SPELLCHECK_CHILD) {
  const st = currentStation();
  radioLog(
    "🚀",
    c.dim("Broadcaster startuje — HTTP…"),
    isMultiStation() ? `stanice ${st.id} (${st.name}) · ${stationPaths(st.id).libraryDir}` : "",
  );
}

/** /health během načítání enginu: po této době už „booting“ není v pořádku (supervize pozná zaseknutí). */
const ENGINE_BOOT_MAX_MS = 120_000;
/** Pokusy o načtení enginu (import modulu) a prodlevy mezi nimi. */
const ENGINE_LOAD_RETRY_MS = [2_000, 5_000];

async function main(): Promise<void> {
  const locked = await tryAcquireBroadcastLock();
  if (!locked) {
    radioLog.err("Jiný broadcaster už běží (lock)", "tenhle proces končí");
    process.exit(1);
  }

  lockTimer = setInterval(() => {
    void refreshBroadcastLock()
      .then((result) => {
        if (result === "foreign-suspect") {
          radioLog.warn("Lock vysílání drží jiný proces", "ověřím za 15 s — pak tenhle proces skončí");
        } else if (result === "foreign") {
          fatalExit("lock vysílání převzal jiný živý proces (dvě vysílání naráz)");
        }
      })
      .catch((error: unknown) => {
        console.warn("[broadcaster] Obnova locku selhala:", error instanceof Error ? error.message : error);
      });
  }, 15_000);

  const bootStartedAt = Date.now();

  const port = getStreamPort();
  const server = http.createServer((req, res) => {
    const pathOnly = req.url?.split("?")[0] ?? "/";
    if (req.method === "GET" && pathOnly === "/health") {
      // Engine se načítá nepřiměřeně dlouho (zaseknutý import) → 503, ať supervize proces restartuje.
      const stuck = Date.now() - bootStartedAt > ENGINE_BOOT_MAX_MS;
      res.writeHead(stuck ? 503 : 200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify(
          stuck
            ? { ok: false, pid: process.pid, booting: true, error: "Engine se nenačetl včas." }
            : { ok: true, pid: process.pid, booting: true },
        ),
      );
      return;
    }
    if (req.method === "GET" && pathOnly === "/queue") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          upcoming: [],
          schedule: [],
          nextUp: null,
          queueRemaining: 0,
          reserved: null,
          booting: true,
        }),
      );
      return;
    }
    if (req.method === "GET" && pathOnly === "/status") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          broadcasting: false,
          booting: true,
          nowPlaying: null,
          trackStartedAt: null,
          recentlyPlayed: [],
          listeners: 0,
          queueRemaining: 0,
        }),
      );
      return;
    }
    res.writeHead(503, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify({ error: "Engine se načítá…" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  radioLog("🚀", c.dim("HTTP připraven"), `http://127.0.0.1:${port}/health`);

  setImmediate(() => {
    void (async () => {
      radioLog("⏳", c.dim("Načítám engine…"));
      let attach: ((s: http.Server) => void) | null = null;
      for (let attempt = 0; !attach; attempt++) {
        try {
          ({ attachBroadcasterEngine: attach } = await import("../src/broadcaster/server"));
        } catch (error) {
          radioLog.err("Engine se nepodařilo načíst", error instanceof Error ? error.message.slice(0, 300) : String(error));
          console.error(error);
          const wait = ENGINE_LOAD_RETRY_MS[attempt];
          if (wait === undefined) {
            fatalExit("engine se nepodařilo načíst");
            return;
          }
          radioLog("⏳", c.dim(`Zkusím načíst engine znovu za ${wait / 1000} s…`));
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      if (exiting) return;
      try {
        attach(server);
        engineAttached = true;
      } catch (error) {
        console.error(error);
        fatalExit(`engine se nepodařilo napojit (${error instanceof Error ? error.message : String(error)})`);
      }
    })();
  });

  let signalled = false;
  const onSignal = () => {
    // Druhý signál = konec hned.
    if (signalled) process.exit(0);
    signalled = true;
    exiting = true;
    if (lockTimer) clearInterval(lockTimer);
    lockTimer = null;
    // Tvrdá pojistka: zaseknuté zastavení enginu / zápis locku nesmí ukončení blokovat.
    setTimeout(() => process.exit(0), 5_000).unref();
    void (async () => {
      if (engineAttached) {
        await withTimeout(
          import("../src/lib/radio-engine")
            .then(({ getRadioEngine }) => getRadioEngine().stop())
            .catch((error: unknown) => {
              console.warn("[broadcaster] Zastavení enginu selhalo:", error instanceof Error ? error.message : error);
            }),
          3_000,
        );
      }
      await withTimeout(releaseBroadcastLock().catch(() => {}), 1_500);
    })().finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

if (!SPELLCHECK_CHILD) {
  main().catch((error: unknown) => {
    radioLog.err("Broadcaster nenastartoval", error instanceof Error ? error.message.slice(0, 200) : String(error));
    // Např. obsazený port po získání locku — lock uvolnit (jen pokud je náš), ať nestraší další start.
    fatalExit("start selhal");
  });
}
