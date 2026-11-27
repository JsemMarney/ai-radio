/**
 * Sdílená logika záloh rádia — používá ji plánovač v broadcasteru (src/lib/backup-scheduler.ts),
 * scripts/backup.mjs i scripts/restore.mjs. Čistý Node (žádné závislosti, žádné externí programy):
 * archiv je .tar.gz psaný vlastním zapisovačem (ustar + pax pro dlouhé cesty), takže na serveru
 * nezáleží na tom, jestli je nainstalovaný `zip`/`tar`. Vše je asynchronní (nezdržuje mixer).
 *
 * Je to .mjs záměrně: skripty ho spouštějí přímo `node`em (bez tsx) a esbuild ho při releasu
 * zabalí do dist/broadcaster.cjs jako obyčejný import. Typy: backup-core.d.mts.
 *
 * Nikdy nezahrnuje: .env*, cookies.txt, config/icecast.xml, push.json (soukromý VAPID klíč),
 * skryté soubory v downloads/ (session, login limity, lock), _replaced/ a _preview/.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

export const AUDIO = /\.(mp3|m4a|wav|opus|webm|ogg|aac|flac)$/i;
export const SECRET = /(cookie|\.env|secret|token|password|passwd|private|\.pem$|\.key$|^push\.json$|\.lock$)/i;
const SKIP_DIRS = new Set(["_replaced", "_preview", "node_modules"]);
const MAX_NON_AUDIO = 20 * 1024 * 1024;
export const BACKUP_NAME_RE = /^miss-radio-backup-(\d{8})-(\d{4})(-audio)?\.(tar\.gz|zip)$/;
const TZ = "Europe/Prague";

/** Datum a čas v pražském čase: { date: "YYYYMMDD", time: "HHMM", hour } */
export function pragueStamp(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const g = (t) => parts.find((p) => p.type === t)?.value ?? "00";
  return { date: `${g("year")}${g("month")}${g("day")}`, time: `${g("hour")}${g("minute")}`, hour: Number(g("hour")) };
}

/** Soubory k zálohování (relativně ke kořeni projektu, vždy s lomítky). */
export async function collectFiles(root, { withAudio = false } = {}) {
  /** @type {{rel: string, size: number}[]} */
  const files = [];
  async function walk(dir) {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) await walk(full);
      } else if (ent.isFile()) {
        if (SECRET.test(ent.name)) continue;
        const isAudio = AUDIO.test(ent.name);
        if (isAudio && !withAudio) continue;
        const size = (await stat(full)).size;
        if (!isAudio && size > MAX_NON_AUDIO) continue;
        files.push({ rel: path.relative(root, full).split(path.sep).join("/"), size });
      }
    }
  }
  const dl = path.join(root, "downloads");
  if (await exists(dl)) await walk(dl);
  // Další stanice (config/stations.json → stations/<id>/data a knihovna) — stejná pravidla jako downloads/.
  const stations = path.join(root, "stations");
  if (await exists(stations)) await walk(stations);
  const stationsCfg = path.join(root, "config", "stations.json");
  if (await exists(stationsCfg)) files.push({ rel: "config/stations.json", size: (await stat(stationsCfg)).size });
  const iceTpl = path.join(root, "config", "icecast.example.xml");
  if (await exists(iceTpl)) files.push({ rel: "config/icecast.example.xml", size: (await stat(iceTpl)).size });
  return files;
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// ---------- tar zapisovač ----------

function octal(n, len) {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(String(len) + body) !== len) len = Buffer.byteLength(String(len) + body);
  return Buffer.from(String(len) + body);
}

function header(name, size, mtimeSec, type = "0") {
  const h = Buffer.alloc(512);
  const nameBuf = Buffer.from(name);
  let prefix = "";
  let base = name;
  if (nameBuf.length > 100) {
    // rozdělení na prefix (≤155) / jméno (≤100) po lomítku
    let idx = name.lastIndexOf("/");
    while (idx > 0 && (Buffer.byteLength(name.slice(0, idx)) > 155 || Buffer.byteLength(name.slice(idx + 1)) > 100)) {
      idx = name.lastIndexOf("/", idx - 1);
    }
    if (idx > 0) {
      prefix = name.slice(0, idx);
      base = name.slice(idx + 1);
    } else {
      base = "pax-long-path"; // skutečná cesta jde v předcházející pax hlavičce
    }
  }
  h.write(base, 0, 100);
  h.write(octal(0o644, 8), 100);
  h.write(octal(0, 8), 108);
  h.write(octal(0, 8), 116);
  h.write(octal(size, 12), 124);
  h.write(octal(mtimeSec, 12), 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  h.write(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148);
  return h;
}

function padTo512(n) {
  return Buffer.alloc((512 - (n % 512)) % 512);
}

function needsPax(name) {
  if (Buffer.byteLength(name) <= 100) return false;
  let idx = name.lastIndexOf("/");
  while (idx > 0 && (Buffer.byteLength(name.slice(0, idx)) > 155 || Buffer.byteLength(name.slice(idx + 1)) > 100)) {
    idx = name.lastIndexOf("/", idx - 1);
  }
  return idx <= 0;
}

async function* tarEntries(root, files) {
  for (const f of files) {
    const full = path.join(root, ...f.rel.split("/"));
    const isAudio = AUDIO.test(f.rel);
    // Vše, co může selhat na ENOENT (stat, čtení/otevření), proběhne PŘED zápisem hlaviček,
    // takže zmizelý soubor jde čistě přeskočit a archiv zůstane platný.
    let st;
    let data = null;
    let fh = null;
    try {
      st = await stat(full);
      if (isAudio) fh = await open(full, "r");
      else data = await readFile(full); // metadata jsou malá; velikost = skutečně přečtená
    } catch (e) {
      if (e?.code === "ENOENT") continue; // soubor mezitím zmizel — přeskočit
      throw e;
    }
    try {
      const mtime = Math.floor(st.mtimeMs / 1000);
      if (needsPax(f.rel)) {
        const rec = paxRecord("path", f.rel);
        yield header("PaxHeader", rec.length, mtime, "x");
        yield rec;
        yield padTo512(rec.length);
      }
      if (fh) {
        // velké soubory streamem; velikost musí sedět s hlavičkou
        yield header(f.rel, st.size, mtime);
        let n = 0;
        for await (const chunk of fh.createReadStream({ autoClose: false })) {
          n += chunk.length;
          yield chunk;
        }
        if (n !== st.size) throw new Error(`Soubor se během zálohy změnil: ${f.rel}`);
        yield padTo512(n);
      } else {
        yield header(f.rel, data.length, mtime);
        yield data;
        yield padTo512(data.length);
      }
    } finally {
      await fh?.close().catch(() => {});
    }
  }
  yield Buffer.alloc(1024); // konec archivu
}

/**
 * Vytvoří outDir/miss-radio-backup-<YYYYMMDD>-<HHMM>[-audio].tar.gz (čas pražský),
 * nejdřív do .tmp a pak přejmenuje, takže rozepsaná záloha se nikdy nepočítá jako hotová.
 * @returns {{file: string, name: string, files: number, rawBytes: number, bytes: number}}
 */
export async function createBackup({ root, outDir, withAudio = false, now = new Date() }) {
  const files = await collectFiles(root, { withAudio });
  if (!files.length) throw new Error("Nic k zálohování (složka downloads/ chybí nebo je prázdná).");
  await mkdir(outDir, { recursive: true });
  const s = pragueStamp(now);
  const name = `miss-radio-backup-${s.date}-${s.time}${withAudio ? "-audio" : ""}.tar.gz`;
  const file = path.join(outDir, name);
  const tmp = `${file}.tmp`;
  try {
    await pipeline(Readable.from(tarEntries(root, files)), createGzip({ level: 6 }), createWriteStream(tmp));
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return {
    file,
    name,
    files: files.length,
    rawBytes: files.reduce((a, f) => a + f.size, 0),
    bytes: (await stat(file)).size,
  };
}

/** Smaže staré zálohy (běžné a -audio zvlášť, každý formát zvlášť), nechá `keep` nejnovějších. */
export async function rotateBackups(outDir, keep = 7) {
  const removed = [];
  let names = [];
  try {
    names = await readdir(outDir);
  } catch {
    return removed;
  }
  for (const audio of [false, true]) {
    for (const ext of ["tar.gz", "zip"]) {
      const group = names
        .filter((n) => {
          const m = BACKUP_NAME_RE.exec(n);
          return m && Boolean(m[3]) === audio && m[4] === ext;
        })
        .sort()
        .reverse()
        .slice(Math.max(1, keep));
      for (const n of group) {
        await rm(path.join(outDir, n), { force: true });
        removed.push(n);
      }
    }
  }
  return removed;
}

/** Existuje už (běžná, ne -audio) záloha z daného pražského dne (YYYYMMDD)? */
export async function hasBackupForDate(outDir, date) {
  try {
    return (await readdir(outDir)).some((n) => {
      const m = BACKUP_NAME_RE.exec(n);
      return m && m[1] === date && !m[3];
    });
  } catch {
    return false;
  }
}

// ---------- tar čtečka (pro restore) ----------

function readOctal(buf) {
  const s = buf.toString("latin1").replace(/\0.*$/s, "").trim();
  return s ? parseInt(s, 8) : 0;
}

function cstr(buf) {
  const i = buf.indexOf(0);
  return buf.subarray(0, i < 0 ? buf.length : i).toString("utf8");
}

function parsePax(buf) {
  const out = {};
  let p = 0;
  while (p < buf.length) {
    const sp = buf.indexOf(0x20, p);
    if (sp < 0) break;
    const len = parseInt(buf.subarray(p, sp).toString(), 10);
    if (!len) break;
    const rec = buf.subarray(sp + 1, p + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    p += len;
  }
  return out;
}

/**
 * Projde .tar.gz a pro každý běžný soubor zavolá `onFile({name, size})`, které vrátí
 * `null` (přeskočit) nebo sink `{ write(buf), end() }` (obě mohou být async).
 * Podporuje ustar prefix, pax (path) i GNU longname; poškozený/uřízlý archiv vyhodí chybu.
 * @returns {Promise<number>} počet souborů
 */
export async function readTarGz(archive, onFile) {
  const gunzip = createGunzip();
  const src = createReadStream(archive);
  src.on("error", (e) => gunzip.destroy(e));
  src.pipe(gunzip);

  let buf = Buffer.alloc(0);
  let pending = null; // { remaining, pad, sink|null, meta: boolean, metaChunks }
  let paxPath = null;
  let longName = null;
  let count = 0;
  let ended = false;

  async function process() {
    for (;;) {
      if (pending) {
        if (pending.remaining > 0) {
          if (!buf.length) return;
          const take = buf.subarray(0, Math.min(buf.length, pending.remaining));
          buf = buf.subarray(take.length);
          pending.remaining -= take.length;
          if (pending.metaChunks) pending.metaChunks.push(take);
          else if (pending.sink) await pending.sink.write(take);
          continue;
        }
        if (buf.length < pending.pad) return;
        buf = buf.subarray(pending.pad);
        if (pending.sink) await pending.sink.end();
        if (pending.metaChunks) {
          const data = Buffer.concat(pending.metaChunks);
          if (pending.kind === "x") paxPath = parsePax(data).path ?? null;
          else if (pending.kind === "L") longName = cstr(data);
        }
        pending = null;
        continue;
      }
      if (buf.length < 512) return;
      const h = buf.subarray(0, 512);
      if (h.every((b) => b === 0)) {
        ended = true;
        buf = Buffer.alloc(0);
        return;
      }
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
      if (sum !== readOctal(h.subarray(148, 156))) throw new Error("Poškozená hlavička v archivu (špatný kontrolní součet).");
      buf = buf.subarray(512);
      const type = String.fromCharCode(h[156] || 0x30);
      const size = readOctal(h.subarray(124, 136));
      const pad = (512 - (size % 512)) % 512;
      if (type === "x" || type === "L" || type === "g") {
        pending = { remaining: size, pad, sink: null, metaChunks: [], kind: type };
        continue;
      }
      let name = cstr(h.subarray(0, 100));
      const prefix = cstr(h.subarray(345, 500));
      if (prefix) name = `${prefix}/${name}`;
      if (paxPath) name = paxPath;
      if (longName) name = longName;
      paxPath = null;
      longName = null;
      if (type === "0" || type === "\0") {
        const sink = await onFile({ name, size });
        count++;
        pending = { remaining: size, pad, sink: sink ?? null };
      } else {
        pending = { remaining: size, pad, sink: null }; // adresáře, odkazy… přeskočit
      }
    }
  }

  try {
    for await (const chunk of gunzip) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      await process();
      if (ended) break;
    }
  } finally {
    src.destroy();
  }
  if (!ended || pending) throw new Error("Archiv je uříznutý (chybí konec tar).");
  return count;
}
