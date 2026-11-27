/**
 * Test konfigurace (vlna D): načítání .env* (přednost proměnných procesu), parsování SHA2-256SUMS,
 * rozhodnutí o intervalu aktualizace yt-dlp a varování TRUST_PROXY.
 * Spuštění: npx tsx scripts/test-config-wave-d.ts   (nebo npm run test:config-d)
 * Bez sítě. Exit kód != 0 při chybě.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyEnvLayers, loadEnvFiles, parseEnvText } from "../src/lib/load-env";
import { trustProxyWarning } from "../src/lib/login-rate-limit";
import {
  assetName,
  autoUpdateEnabled,
  parseSums,
  pickSum,
  sha256File,
  shouldCheckUpdate,
  UPDATE_INTERVAL_MS,
} from "../deploy/pterodactyl/ytdlp-verify.js";

type EnvMap = Record<string, string | undefined>;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main(): Promise<void> {
  // ── parseEnvText ──
  const parsed = parseEnvText('# c\nA=1\nB = "two words"\nC=\'x\'\n=bad\nnoeq\nD=a=b\r\n');
  check("parseEnvText: základ", parsed.A === "1" && parsed.B === "two words" && parsed.C === "x" && parsed.D === "a=b");
  check("parseEnvText: ignoruje neplatné řádky", Object.keys(parsed).length === 4);

  // ── přednost procesu ──
  {
    const env: EnvMap = { PANEL: "from-panel" };
    const owned = new Set<string>();
    const kept = applyEnvLayers(env, [{ PANEL: "from-file", FILE_ONLY: "a" }, { FILE_ONLY: "b" }], false, owned);
    check("panel má přednost", env.PANEL === "from-panel");
    check("klíč jen v souboru se nastaví, .env.local přebije .env", env.FILE_ONLY === "b");
    check("kept hlásí přepsané klíče", kept.length === 1 && kept[0] === "PANEL");
    const kept2 = applyEnvLayers(env, [{ PANEL: "x" }], true, owned);
    check("override=1 přepíše panel", env.PANEL === "x" && kept2.length === 0);
    check("kept nehlásí shodnou hodnotu", applyEnvLayers({ K: "v" }, [{ K: "v" }], false, new Set()).length === 0);
  }

  // ── loadEnvFiles na dočasné složce (s vlastním env objektem) ──
  const dir = mkdtempSync(path.join(os.tmpdir(), "radio-env-"));
  const origLog = console.log;
  try {
    writeFileSync(path.join(dir, ".env"), "BASE=1\nPANEL=env\n");
    writeFileSync(path.join(dir, ".env.local"), "BASE=2\nLOCAL=ok\nPANEL=local\n");
    console.log = () => {};
    const env1: EnvMap = { PANEL: "panel" };
    loadEnvFiles(dir, env1);
    const env2: EnvMap = { PANEL: "panel", RADIO_ENV_OVERRIDE: "1" };
    loadEnvFiles(dir, env2);
    const env3: EnvMap = {};
    loadEnvFiles(dir, env3);
    console.log = origLog;
    check("loadEnvFiles: panel > .env.local", env1.PANEL === "panel");
    check("loadEnvFiles: .env.local > .env", env1.BASE === "2" && env1.LOCAL === "ok");
    check("loadEnvFiles: RADIO_ENV_OVERRIDE=1 přepíše", env2.PANEL === "local");
    check("loadEnvFiles: prázdný proces dostane soubory", env3.PANEL === "local" && env3.BASE === "2");
    writeFileSync(path.join(dir, ".env.local"), "RADIO_ENV_OVERRIDE=1\nPANEL=local\n");
    const env4: EnvMap = { PANEL: "panel" };
    console.log = () => {};
    loadEnvFiles(dir, env4);
    console.log = origLog;
    check("RADIO_ENV_OVERRIDE=1 v souboru funguje", env4.PANEL === "local");
  } finally {
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }

  // ── SHA2-256SUMS ──
  const h1 = "a".repeat(64);
  const h2 = "B".repeat(64);
  const sums = `${h1}  yt-dlp\n${h2} *yt-dlp.exe\r\nnotahash  yt-dlp_macos\n${"c".repeat(64)}  yt-dlp_linux_aarch64\n\n`;
  const map = parseSums(sums);
  check("parseSums: 3 platné řádky", map.size === 3);
  check("pickSum: výběr řádku", pickSum(sums, "yt-dlp") === h1);
  check("pickSum: hvězdička + lowercase", pickSum(sums, "yt-dlp.exe") === h2.toLowerCase());
  check("pickSum: nevalidní hash = null", pickSum(sums, "yt-dlp_macos") === null);
  check("pickSum: chybějící asset = null", pickSum(sums, "yt-dlp_linux") === null);
  check("pickSum: nehledá podřetězec", pickSum(sums, "yt-dlp_linux_aarch") === null);
  check("assetName", assetName("win32", "x64") === "yt-dlp.exe" && assetName("darwin", "arm64") === "yt-dlp_macos" &&
    assetName("linux", "arm64") === "yt-dlp_linux_aarch64" && assetName("linux", "x64") === "yt-dlp_linux");

  // ── sha256File ──
  const tdir = mkdtempSync(path.join(os.tmpdir(), "radio-sha-"));
  try {
    const f = path.join(tdir, "x.bin");
    writeFileSync(f, "abc");
    check(
      "sha256File: známý vektor",
      (await sha256File(f)) === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    check("soubor beze změny", readFileSync(f, "utf8") === "abc");
  } finally {
    rmSync(tdir, { recursive: true, force: true });
  }

  // ── interval aktualizace ──
  const now = 1_800_000_000_000;
  check("interval: nikdy nekontrolováno = ano", shouldCheckUpdate({ lastCheckMs: undefined, nowMs: now }));
  check("interval: před 1 h = ne", !shouldCheckUpdate({ lastCheckMs: now - 3_600_000, nowMs: now }));
  check("interval: přesně 24 h = ano", shouldCheckUpdate({ lastCheckMs: now - UPDATE_INTERVAL_MS, nowMs: now }));
  check("interval: 23h59 = ne", !shouldCheckUpdate({ lastCheckMs: now - UPDATE_INTERVAL_MS + 60_000, nowMs: now }));
  check("interval: čas z budoucnosti = ano", shouldCheckUpdate({ lastCheckMs: now + 1e9, nowMs: now }));
  check("interval: vypnuto = ne", !shouldCheckUpdate({ enabled: false, lastCheckMs: 0, nowMs: now }));
  check("autoupdate: výchozí zapnuto", autoUpdateEnabled({}));
  check("autoupdate: RADIO_YTDLP_AUTOUPDATE=0 vypne", !autoUpdateEnabled({ RADIO_YTDLP_AUTOUPDATE: "0" }));
  check("autoupdate: =1 zapnuto", autoUpdateEnabled({ RADIO_YTDLP_AUTOUPDATE: "1" }));

  // ── TRUST_PROXY varování ──
  check("trust: produkce bez TRUST_PROXY = varování", !!trustProxyWarning({ NODE_ENV: "production" }));
  check("trust: s TRUST_PROXY = ticho", trustProxyWarning({ NODE_ENV: "production", TRUST_PROXY: "xff" }) === null);
  check("trust: dev = ticho", trustProxyWarning({ NODE_ENV: "development" }) === null);
  check("trust: build fáze = ticho", trustProxyWarning({ NODE_ENV: "production", NEXT_PHASE: "phase-production-build" }) === null);

  // ── release.mjs: výchozí bez env ──
  const rel = readFileSync(path.join(process.cwd(), "scripts", "release.mjs"), "utf8");
  check("release: --with-env je opt-in", /argv\.includes\("--with-env"\)/.test(rel));
  check("release: bez --with-env jde .env.example", /withEnv && hasLocal \? "\.env\.local" : "\.env\.example"/.test(rel));

  if (failed) {
    console.error(`\n${failed} test(ů) selhalo.`);
    process.exit(1);
  }
  console.log("\nVše v pořádku.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
