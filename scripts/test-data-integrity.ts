/**
 * Testy integrity dat (vzkazy, návrhy, joby, remaster) — běží v dočasné složce, ne v downloads/.
 *
 *   npx tsx scripts/test-data-integrity.ts      (nebo npm run test:data-integrity)
 *
 * Pokrývá: poškozený messages.json / suggestions.json se nepřepíše naslepo (záloha .corrupt-*),
 * jiná chyba čtení než ENOENT vyhodí, atomický zápis jobu (čtenář nikdy neuvidí rozepsaný JSON,
 * žádné zbylé .tmp) a guard remasteru (druhý start vrátí běžící job).
 * Exit code 1, když cokoli selže.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const env = process.env as Record<string, string | undefined>;
delete env.STATION_ID;
delete env.STATIONS_FILE;
const tmp = mkdtempSync(path.join(os.tmpdir(), "data-integrity-"));
// Cesty stanic se odvozují od process.cwd() → práce výhradně v dočasné složce (bez config/stations.json = jedna stanice).
process.chdir(tmp);
const dl = path.join(tmp, "downloads");
mkdirSync(path.join(dl, "jobs"), { recursive: true });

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const messages = await import("../src/lib/messages");
  const suggestions = await import("../src/lib/suggestions");
  const jobs = await import("../src/lib/jobs");
  const remaster = await import("../src/lib/remaster");

  section("poškozený messages.json se nepřepíše naslepo");
  const msgFile = path.join(dl, "messages.json");
  writeFileSync(msgFile, '[{"id":"a","text":"ztraceno?"', "utf8");
  const added = await messages.addMessage({ id: "11111111-1111-1111-1111-111111111111", from: null, text: "nový", flagged: false });
  const backups = readdirSync(dl).filter((n) => n.startsWith("messages.json.corrupt-"));
  check("záloha poškozeného souboru existuje", backups.length === 1);
  check("záloha má původní obsah", backups.length === 1 && readFileSync(path.join(dl, backups[0]!), "utf8").includes("ztraceno?"));
  check("nový soubor je platný JSON se vzkazem", JSON.parse(readFileSync(msgFile, "utf8"))[0]?.id === added.id);
  check("žádný zbylý .tmp", readdirSync(dl).every((n) => !n.endsWith(".tmp")));

  section("jiná chyba čtení než ENOENT vyhodí (nepřepíše se)");
  rmSync(msgFile);
  mkdirSync(msgFile); // čtení adresáře = EISDIR
  let threw = false;
  try {
    await messages.listMessages();
  } catch {
    threw = true;
  }
  check("EISDIR vyhodí místo []", threw);
  rmSync(msgFile, { recursive: true });
  check("chybějící soubor = []", (await messages.listMessages()).length === 0);

  section("poškozený suggestions.json se nepřepíše naslepo");
  const sugFile = path.join(dl, "suggestions.json");
  writeFileSync(sugFile, "{nesmysl", "utf8");
  const list = await suggestions.listSuggestions();
  check("poškozený soubor → prázdný seznam", list.length === 0);
  check("záloha suggestions existuje", readdirSync(dl).some((n) => n.startsWith("suggestions.json.corrupt-")));

  section("atomický zápis jobu");
  const mk = (): import("../src/lib/jobs").ImportJob => ({
    id: "22222222-2222-2222-2222-222222222222",
    type: "track",
    title: "t",
    status: "running",
    total: 1,
    completed: 0,
    failed: 0,
    skipped: 0,
    current: null,
    currentDetail: null,
    items: [],
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const job = mk();
  const jobFile = path.join(dl, "jobs", `${job.id}.json`);
  await jobs.saveJob(job);
  let stop = false;
  let badReads = 0;
  let reads = 0;
  const reader = (async () => {
    while (!stop) {
      try {
        JSON.parse(readFileSync(jobFile, "utf8"));
        reads++;
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") badReads++;
      }
      await sleep(0);
    }
  })();
  for (let i = 0; i < 60; i++) {
    job.currentDetail = "x".repeat(2000 + i);
    await jobs.saveJob(job);
  }
  stop = true;
  await reader;
  check("čtenář nikdy nenačetl rozepsaný JSON", badReads === 0 && reads > 0);
  check("žádný zbylý .tmp v jobs/", readdirSync(path.join(dl, "jobs")).every((n) => !n.endsWith(".tmp")));
  check("listRecentJobs najde job", (await jobs.listRecentJobs()).some((j) => j.id === job.id));

  section("guard remasteru");
  const [a, b] = await Promise.all([remaster.startRemasterJob(false), remaster.startRemasterJob(true)]);
  check("souběžný druhý start vrátí stejný job", a.id === b.id);
  let finished = await remaster.getRemasterJob(a.id);
  for (let i = 0; i < 100 && finished?.status === "running"; i++) {
    await sleep(100);
    finished = await remaster.getRemasterJob(a.id);
  }
  check("job doběhl (není running)", !!finished && finished.status !== "running");
  const onDisk = JSON.parse(readFileSync(path.join(dl, "jobs", `remaster-${a.id}.json`), "utf8"));
  check("stav jobu na disku je platný JSON", onDisk.id === a.id);
  const c = await remaster.startRemasterJob(false);
  check("po doběhnutí jde spustit nový job", c.id !== a.id);
  for (let i = 0; i < 100; i++) {
    const j = await remaster.getRemasterJob(c.id);
    if (j && j.status !== "running") break;
    await sleep(100);
  }
}

main()
  .catch((err) => {
    failed++;
    console.error("  ✗ výjimka:", err);
  })
  .finally(() => {
    process.chdir(os.tmpdir());
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // úklid dočasné složky je best-effort
    }
    console.log(`\n${passed} ok, ${failed} selhalo`);
    process.exit(failed > 0 ? 1 : 0);
  });
