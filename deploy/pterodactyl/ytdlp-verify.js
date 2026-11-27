"use strict";
/**
 * yt-dlp: ověření SHA-256 staženého binárku proti oficiálnímu SHA2-256SUMS z GitHub releasů
 * a řízená aktualizace (max 1x za 24 h, s timeouty, bez dotyku stávající binárky při chybě).
 * Sdílí ho startér (index.js) i web/broadcaster (src/lib/ytdlp.ts) — proto CommonJS bez závislostí.
 * Čisté funkce (parseSums, pickSum, assetName, shouldCheckUpdate) se testují bez sítě.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");

const RELEASE_BASE = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/";
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SUMS_TIMEOUT_MS = 20_000;
const BINARY_TIMEOUT_MS = 180_000;
const MAX_SUMS_BYTES = 256 * 1024;
const MAX_BINARY_BYTES = 200 * 1024 * 1024;

/** Název assetu yt-dlp pro platformu. */
function assetName(platform, arch) {
  if (platform === "win32") return "yt-dlp.exe";
  if (platform === "darwin") return "yt-dlp_macos";
  return arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
}

/** Parsuje `SHA2-256SUMS` (formát `<hex>  <soubor>` / `<hex> *<soubor>`) -> Map(soubor -> hex malými). */
function parseSums(text) {
  const map = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S.*?)\s*$/.exec(line.trim());
    if (m) map.set(m[2], m[1].toLowerCase());
  }
  return map;
}

/** Hash pro daný asset, nebo null (chybí / nevalidní). */
function pickSum(text, asset) {
  return parseSums(text).get(asset) ?? null;
}

/** Má se teď zkusit aktualizace? (zapnuto, uběhl interval; nesmyslný/budoucí čas = ano). */
function shouldCheckUpdate({ enabled = true, lastCheckMs, nowMs = Date.now(), intervalMs = UPDATE_INTERVAL_MS }) {
  if (!enabled) return false;
  if (!Number.isFinite(lastCheckMs) || lastCheckMs <= 0) return true;
  const age = nowMs - lastCheckMs;
  if (age < 0) return true;
  return age >= intervalMs;
}

/** RADIO_YTDLP_AUTOUPDATE=0 (nebo false/off/no) = vypnuto. */
function autoUpdateEnabled(env = process.env) {
  const v = String(env.RADIO_YTDLP_AUTOUPDATE ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file)
      .on("data", (c) => hash.update(c))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** GET s přesměrováním, celkovým timeoutem a limitem velikosti. Se `dest` zapíše do souboru, jinak vrátí Buffer. */
function httpGet(url, { timeoutMs, maxBytes, dest, redirects = 5 }) {
  return new Promise((resolve, reject) => {
    let done = false;
    let req;
    const timer = setTimeout(() => {
      const err = new Error(`timeout ${timeoutMs} ms`);
      req?.destroy(err);
      finish(reject, err);
    }, timeoutMs);
    function finish(fn, v) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(v);
    }
    req = https.get(url, { headers: { "User-Agent": "miss-radio" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        if (!next.startsWith("https://")) return finish(reject, new Error("redirect mimo HTTPS"));
        done = true;
        clearTimeout(timer);
        httpGet(next, { timeoutMs, maxBytes, dest, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        return finish(reject, new Error(`HTTP ${res.statusCode}`));
      }
      let size = 0;
      const chunks = [];
      const out = dest ? fs.createWriteStream(dest) : null;
      res.on("data", (c) => {
        size += c.length;
        if (size > maxBytes) {
          res.destroy(new Error("příliš velké"));
          return;
        }
        if (out) out.write(c);
        else chunks.push(c);
      });
      res.on("error", (e) => {
        out?.destroy();
        finish(reject, e);
      });
      res.on("end", () => {
        if (out) out.end(() => finish(resolve, null));
        else finish(resolve, Buffer.concat(chunks));
      });
    });
    req.on("error", (e) => finish(reject, e));
  });
}

function rmQuiet(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // nic
  }
}

/**
 * Stáhne `asset` do `target` a ověří SHA-256. Do cíle se zapíše atomicky (rename) až po úspěšném
 * ověření; při neshodě/chybě se dočasný soubor smaže a vrací { ok:false, reason }.
 * `currentHash` = hash stávající binárky: shoduje-li se s oficiálním, nic se nestahuje.
 */
async function fetchVerified({ target, asset, log = () => {}, baseUrl = RELEASE_BASE, currentHash = null }) {
  let sums;
  try {
    sums = (await httpGet(baseUrl + "SHA2-256SUMS", { timeoutMs: SUMS_TIMEOUT_MS, maxBytes: MAX_SUMS_BYTES })).toString("utf8");
  } catch (err) {
    return { ok: false, reason: `SHA2-256SUMS nelze stáhnout (${err.message})` };
  }
  const expected = pickSum(sums, asset);
  if (!expected) return { ok: false, reason: `v SHA2-256SUMS chybí ${asset}` };
  if (currentHash && currentHash === expected) return { ok: true, upToDate: true, sha256: expected };
  const tmp = `${target}.${process.pid}.part`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await httpGet(baseUrl + asset, { timeoutMs: BINARY_TIMEOUT_MS, maxBytes: MAX_BINARY_BYTES, dest: tmp });
    const actual = await sha256File(tmp);
    if (actual !== expected) {
      rmQuiet(tmp);
      log(`yt-dlp: SHA-256 NESEDÍ (čekáno ${expected.slice(0, 12)}…, je ${actual.slice(0, 12)}…) — binárka zahozena.`);
      return { ok: false, reason: "SHA-256 neodpovídá" };
    }
    if (process.platform !== "win32") fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, target);
    return { ok: true, upToDate: false, sha256: expected };
  } catch (err) {
    rmQuiet(tmp);
    return { ok: false, reason: err.message };
  }
}

/** První instalace: stáhne + ověří. Neověřená binárka na disku nezůstane. */
async function installVerified(bin, log = () => {}) {
  const asset = assetName(process.platform, process.arch);
  const res = await fetchVerified({ target: bin, asset, log });
  if (!res.ok) rmQuiet(bin);
  return res;
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Kontrolovaná aktualizace spravované binárky (`bin/yt-dlp`): nejvýš 1x za interval se znovu stáhne
 * nejnovější vydání a ověří; při jakékoli chybě zůstane stávající binárka. Čas pokusu se zapisuje hned
 * (i neúspěšného), ať se GitHub nezahlcuje. Nikdy neběží v kritické cestě vysílání (volat na pozadí).
 */
async function maybeUpdateYtDlp({ bin, log = () => {}, env = process.env, nowMs = Date.now() }) {
  if (!autoUpdateEnabled(env)) return { skipped: "vypnuto" };
  if (!fs.existsSync(bin)) return { skipped: "binárka neexistuje" };
  const stateFile = path.join(path.dirname(bin), ".yt-dlp-update.json");
  const state = readState(stateFile);
  if (!shouldCheckUpdate({ enabled: true, lastCheckMs: state.lastCheckMs, nowMs })) return { skipped: "interval" };
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, lastCheckMs: nowMs }));
  } catch {
    // bez stavu by se zkoušelo při každém startu — raději nic nedělat
    return { skipped: "stav nelze zapsat" };
  }
  const asset = assetName(process.platform, process.arch);
  let currentHash = null;
  try {
    currentHash = await sha256File(bin);
  } catch {
    // nic
  }
  const res = await fetchVerified({ target: bin, asset, log, currentHash });
  if (!res.ok) {
    log(`yt-dlp aktualizace selhala (${res.reason}) — zůstává stávající binárka.`);
    return res;
  }
  log(res.upToDate ? "yt-dlp je aktuální." : "yt-dlp aktualizován (SHA-256 ověřeno).");
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ lastCheckMs: nowMs, lastOk: nowMs, sha256: res.sha256 }));
  } catch {
    // nic
  }
  return res;
}

module.exports = {
  RELEASE_BASE,
  UPDATE_INTERVAL_MS,
  assetName,
  parseSums,
  pickSum,
  shouldCheckUpdate,
  autoUpdateEnabled,
  sha256File,
  fetchVerified,
  installVerified,
  maybeUpdateYtDlp,
};
