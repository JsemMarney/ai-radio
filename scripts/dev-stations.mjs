/**
 * Lokální vývoj: spustí broadcaster pro každou stanici z config/stations.json
 * (`npm run dev` / `dev:all` / start.bat to volají místo jednoho `tsx scripts/broadcaster.ts`).
 *
 *   node scripts/dev-stations.mjs           → všechny stanice (log s prefixem [radio:<id>])
 *   node scripts/dev-stations.mjs barz      → jen vybrané stanice
 *
 * Bez stations.json (nebo s jednou stanicí) = přesně jako dřív: jeden broadcaster, stejné env.
 * Porty a cesty si každý broadcaster bere sám ze stations.json (src/lib/stations.ts).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATION_ID_RE = /^[a-z0-9-]{1,24}$/;

function stationIds() {
  const file = process.env.STATIONS_FILE
    ? path.resolve(ROOT, process.env.STATIONS_FILE)
    : path.join(ROOT, "config", "stations.json");
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.stations) ? raw.stations : [];
    const ids = list.map((s) => (typeof s?.id === "string" ? s.id.trim() : "")).filter((id) => STATION_ID_RE.test(id));
    return ids.length > 1 ? ids : [];
  } catch {
    return [];
  }
}

const tsxCli = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const broadcaster = path.join(ROOT, "scripts", "broadcaster.ts");
const only = process.argv.slice(2).filter((a) => STATION_ID_RE.test(a));
const all = stationIds();
const ids = only.length ? all.filter((id) => only.includes(id)) : all;

const children = new Set();
let stopping = false;

function run(id) {
  const multi = id !== null;
  const env = multi ? { ...process.env, STATION_ID: id } : process.env;
  const child = spawn(process.execPath, [tsxCli, broadcaster], {
    cwd: ROOT,
    env,
    stdio: multi ? ["inherit", "pipe", "pipe"] : "inherit",
  });
  children.add(child);
  if (multi) {
    for (const [stream, out] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ]) {
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          out.write(`[radio:${id}] ${buf.slice(0, nl)}\n`);
          buf = buf.slice(nl + 1);
        }
      });
    }
  }
  child.on("exit", (code) => {
    children.delete(child);
    if (stopping) return;
    // Jedna stanice = jako dřív `tsx scripts/broadcaster.ts`: konec procesu je konec.
    if (!multi) process.exit(code ?? 0);
    console.log(`${multi ? `[radio:${id}]` : "[radio]"} skončil (kód ${code}) — restart za 2 s`);
    setTimeout(() => run(id), 2000);
  });
}

if (ids.length) {
  console.log(`[dev-stations] stanice: ${ids.join(", ")}`);
  for (const id of ids) run(id);
} else {
  run(null);
}

const stop = (sig) => {
  stopping = true;
  for (const c of children) c.kill(sig);
  setTimeout(() => process.exit(0), 4000).unref();
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
