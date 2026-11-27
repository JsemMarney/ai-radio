/**
 * Supervize broadcasterů mimo Pterodactyl (VPS, `npm run start`).
 *
 *   tsx scripts/supervise.ts                 → hlídá scripts/broadcaster.ts (každou stanici zvlášť)
 *   tsx scripts/supervise.ts cesta/k/skriptu  → jiný skript (test)
 *
 * Stejná logika jako deploy/pterodactyl/index.js (sdílený deploy/pterodactyl/station-runner.js):
 *  - config/stations.json s víc stanicemi → jeden proces na stanici (STATION_ID, vlastní port,
 *    log s prefixem [radio:<id>]); bez něj / s jednou stanicí = jeden broadcaster jako dřív,
 *  - pád jedné stanice nesahá na ostatní; restart s backoffem (1 s → 30 s, po minutě běhu zpět na 1 s),
 *  - rozestup startů stanic (RADIO_STATION_STAGGER_SEC, výchozí 25 s) — šetří CPU při startu,
 *  - zaseknutá stanice (/health) se restartuje, upozornění na Discord s názvem stanice.
 * Na Pterodactylu tohle dělá deploy/pterodactyl/index.js — tam supervise.ts nepoužívej.
 * SIGINT / SIGTERM se předá broadcasterům a supervize skončí s nimi.
 */
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { loadEnvFiles } from "../src/lib/load-env";

type RunnerStation = { id: string | null; port: number; isDefault: boolean; name: string };
type Supervisor = {
  multi: boolean;
  staggerMs: number;
  start(): Promise<void>;
  stop(signal?: NodeJS.Signals, graceMs?: number): Promise<unknown>;
};
type Runner = {
  loadStations(root: string, env: NodeJS.ProcessEnv, log: (...a: unknown[]) => void): RunnerStation[];
  createSupervisor(o: {
    stations: RunnerStation[];
    env: NodeJS.ProcessEnv;
    root?: string;
    log: (...a: unknown[]) => void;
    spawn: (station: RunnerStation, env: NodeJS.ProcessEnv, piped: boolean) => import("node:child_process").ChildProcess;
  }): Supervisor;
};

const runner = createRequire(__filename)("../deploy/pterodactyl/station-runner.js") as Runner;

// .env / .env.local (STATIONS_FILE, porty, rozestup, Discord) — broadcaster si je načte i sám.
loadEnvFiles();

const script = path.resolve(process.argv[2] ?? path.join(__dirname, "broadcaster.ts"));
const log = (...args: unknown[]) =>
  console.log(`[supervise ${new Date().toLocaleTimeString("cs-CZ", { timeZone: "Europe/Prague" })}]`, ...args);

const stations = runner.loadStations(process.cwd(), process.env, log);
const supervisor = runner.createSupervisor({
  stations,
  env: process.env,
  root: process.cwd(),
  log,
  // fork dědí execArgv → pod tsx se dítě spustí se stejným loaderem (TypeScript).
  spawn: (_station, env, piped) =>
    fork(script, process.argv.slice(3), { env, stdio: piped ? ["inherit", "pipe", "pipe", "ipc"] : "inherit" }),
});

let stopping = false;
const onSignal = (sig: NodeJS.Signals) => {
  if (stopping) return;
  stopping = true;
  log(`${sig} — vypínám broadcaster${supervisor.multi ? "y" : ""}.`);
  void supervisor.stop(sig, 5000).finally(() => process.exit(0));
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

log(
  `Hlídám ${path.relative(process.cwd(), script)}` +
    (supervisor.multi
      ? ` — stanice ${stations.map((s) => `${s.id} (:${s.port})`).join(", ")}${supervisor.staggerMs > 0 ? `, rozestup ${supervisor.staggerMs / 1000} s` : ""}`
      : ""),
);
void supervisor.start();
