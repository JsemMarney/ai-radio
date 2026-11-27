/**
 * Testy perf vlny B: trvalý spellcheck worker + odložený zápis login-rate-limit.
 * Spuštění: npm run test:perf-b
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runSpellcheckChild } from "../src/lib/spellcheck";

// Podproces spellcheck (spellCheck() forkuje process.argv[1] = tento soubor).
if (process.argv.includes("--spellcheck")) runSpellcheckChild();

let failed = 0;
function check(name: string, ok: boolean, extra = ""): void {
  console.log(`${ok ? "  ok " : "  FAIL"} ${name}${extra ? ` (${extra})` : ""}`);
  if (!ok) failed++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  process.env.SPELLCHECK_IDLE_MS = "2500";
  const sc = await import("../src/lib/spellcheck");
  const nspell = (await import("nspell")).default;

  console.log("• spellcheck worker");
  const dir = path.join(process.cwd(), "config", "dict");
  const spell = nspell(readFileSync(path.join(dir, "cs.aff")), readFileSync(path.join(dir, "cs.dic")));
  const words = ["dobrej", "xqzvbnm", "autobus", "vokno", "blablabla"];
  const caps = ["Autobusu", "Praha"];
  const expected = {
    unknown: words.filter((w) => !sc.isKnownWord(spell, w)),
    common: sc.commonCapitals(spell, caps),
  };

  let t = Date.now();
  const r1 = await sc.spellCheck(words, caps);
  const first = Date.now() - t;
  check("výsledek workeru = výsledek v procesu", JSON.stringify(r1) === JSON.stringify(expected), JSON.stringify(r1));
  check("neznámé slovo je mezi neznámými", r1.unknown.includes("xqzvbnm"));
  const pid1 = sc.spellcheckWorkerPid();
  check("worker běží", pid1 !== null);

  t = Date.now();
  const r2 = await sc.spellCheck(words, caps);
  const second = Date.now() - t;
  check("druhý dotaz stejný výsledek", JSON.stringify(r2) === JSON.stringify(expected));
  check("druhý dotaz rychlý (<1 s, první ~" + first + " ms)", second < 1000, `${second} ms`);
  check("stejný worker", sc.spellcheckWorkerPid() === pid1);

  const par = await Promise.all([sc.spellCheck(["xqzvbnm"]), sc.spellCheck(["autobus"]), sc.spellCheck(["blablabla"])]);
  check("souběžné požadavky se správně spárují podle ID", par[0]!.unknown.length === 1 && par[1]!.unknown.length === 0 && par[2]!.unknown.length === (expected.unknown.includes("blablabla") ? 1 : 0));

  console.log("• respawn po zabití");
  process.kill(pid1!, "SIGKILL");
  await sleep(500);
  check("zabitý worker uvolněn", sc.spellcheckWorkerPid() === null);
  const r3 = await sc.spellCheck(words, caps);
  const pid2 = sc.spellcheckWorkerPid();
  check("po zabití nový worker a správný výsledek", JSON.stringify(r3) === JSON.stringify(expected) && pid2 !== null && pid2 !== pid1);

  // Zabití těsně před voláním: nesmí vyhodit, nejhůř prázdný výsledek, další volání už funguje.
  process.kill(pid2!, "SIGKILL");
  let threw = false;
  let rKilled: { unknown: string[] } = { unknown: [] };
  try {
    rKilled = await sc.spellCheck(["xqzvbnm"]);
  } catch {
    threw = true;
  }
  check("volání hned po zabití nevyhodí (fallback)", !threw && Array.isArray(rKilled.unknown));
  await sleep(300);
  const r4 = await sc.spellCheck(words, caps);
  check("další volání zase funguje", JSON.stringify(r4) === JSON.stringify(expected));

  console.log("• idle shutdown");
  check("worker běží před nečinností", sc.spellcheckWorkerPid() !== null);
  await sleep(3500);
  check("po nečinnosti se ukončil", sc.spellcheckWorkerPid() === null);
  const r5 = await sc.spellCheck(words, caps);
  check("po idle shutdown se spustí znovu", JSON.stringify(r5) === JSON.stringify(expected));
  sc.shutdownSpellcheckWorker();
  check("shutdown uvolní worker", sc.spellcheckWorkerPid() === null);

  console.log("• AI_DJ_SPELLCHECK=0 a prázdný vstup");
  check("prázdný vstup → prázdný výsledek bez workeru", (await sc.spellCheck([])).unknown.length === 0 && sc.spellcheckWorkerPid() === null);
  process.env.AI_DJ_SPELLCHECK = "0";
  check("vypnuto env → přeskočeno", (await sc.spellCheck(["xqzvbnm"])).unknown.length === 0 && sc.spellcheckWorkerPid() === null);
  delete process.env.AI_DJ_SPELLCHECK;

  console.log("• login-rate-limit: odložený zápis");
  const rl = await import("../src/lib/login-rate-limit");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "perf-b-"));
  try {
    const file = path.join(tmp, "lock.json");
    let now = 1_000_000;
    const policy = { threshold: 3, locksMs: [60_000, 900_000], decayMs: 86_400_000 };
    const lock = new rl.LoginLockout(policy, file, () => now);
    check("limit: 1. a 2. pokus nezamkne", !lock.fail("ip").locked && !lock.fail("ip").locked && lock.check("ip").allowed);
    const third = lock.fail("ip");
    check("limit: 3. pokus zamkne na 60 s", third.locked && third.retryAfterSec === 60 && !lock.check("ip").allowed);
    check("zápis je odložený (hned po hit() soubor není)", !existsSync(file));
    await sleep(2600);
    check("po ~2 s je soubor zapsán", existsSync(file));
    check("žádný zbylý .tmp", readdirSync(tmp).every((f) => !f.endsWith(".tmp")));
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, { lockedUntil: number }>;
    check("soubor obsahuje zámek", saved.ip?.lockedUntil === now + 60_000);

    for (let i = 0; i < 20; i++) lock.fail(`k${i}`);
    check("20 zápisů v řadě se nezapíše synchronně", !("k19" in (JSON.parse(readFileSync(file, "utf8")) as object)));
    lock.flush();
    check("flush() zapíše ihned", "k19" in (JSON.parse(readFileSync(file, "utf8")) as object));

    const reloaded = new rl.LoginLockout(policy, file, () => now);
    check("nová instance načte zámek ze souboru", !reloaded.check("ip").allowed);
    now += 61_000;
    check("zámek po vypršení povolí", lock.check("ip").allowed);
    lock.clear("ip");
    lock.flush();
    check("clear() se po flush projeví", !("ip" in (JSON.parse(readFileSync(file, "utf8")) as object)));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log("• flush při ukončení procesu (exit)");
  const tmp2 = mkdtempSync(path.join(os.tmpdir(), "perf-b-"));
  try {
    const { spawnSync } = await import("node:child_process");
    const file = path.join(tmp2, "exit.json");
    const code = `
      const rl = require(${JSON.stringify(path.join(process.cwd(), "src/lib/login-rate-limit.ts"))});
      const l = new rl.LoginLockout({threshold:1,locksMs:[60000],decayMs:1e9}, ${JSON.stringify(file)});
      l.fail("x");
    `;
    const res = spawnSync(process.execPath, ["--import", "tsx", "-e", code], { cwd: process.cwd(), encoding: "utf8" });
    check("proces skončil", res.status === 0, `status ${res.status} ${(res.stderr || "").slice(0, 120)}`);
    check("stav zapsán při exit (bez čekání na timer)", existsSync(file) && "x" in (JSON.parse(readFileSync(file, "utf8")) as object));
  } finally {
    rmSync(tmp2, { recursive: true, force: true });
  }

  console.log(failed ? `\n${failed} testů selhalo` : "\nVše prošlo");
  process.exit(failed ? 1 : 0);
}

void main();
