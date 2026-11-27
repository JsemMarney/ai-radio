/**
 * Denní záloha metadat uvnitř broadcasteru (Pterodactyl nemá cron, proces drží panel).
 *
 * Jednou denně po RADIO_BACKUP_HOUR (pražský čas, výchozí 4) vytvoří backups/miss-radio-backup-<datum>-<čas>.tar.gz
 * (metadata z downloads/ bez audia a bez tajemství — sdílená logika v backup-core.mjs) a ponechá
 * RADIO_BACKUP_KEEP (výchozí 7) posledních. RADIO_BACKUP=0 plánovač vypne.
 * Po restartu se záloha neopakuje, pokud dnešní (pražský den) už existuje; pokud proces v hodině
 * zálohy neběžel, záloha se dožene hned při prvním průchodu po spuštění.
 * Chyba → alert na Discord; úspěch → jen log. Vše asynchronní, mixer se nezdržuje.
 */
import { isDefaultStation } from "@/lib/stations";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import path from "node:path";
import { sendAlert } from "./alerts";
import { c, radioLog } from "./radio-log";
import { BACKUP_NAME_RE, createBackup, hasBackupForDate, pragueStamp, rotateBackups } from "./backup-core.mjs";

const TICK_MS = 60_000;
const RETRY_MS = 30 * 60_000;
const MAX_FAILS_PER_DAY = 3;

let started = false;

/** Poslední záloha (pro souhrn „zdraví“ v konzoli): z disku při startu, pak z úspěšných běhů. */
let lastBackup: { name: string; bytes: number; at: number } | null = null;

export function getLastBackup(): { name: string; bytes: number; at: number } | null {
  return lastBackup;
}

/** Nastavení plánovače (pro startovní blok v konzoli). */
export function getBackupConfig(): { enabled: boolean; hour: number; keep: number } {
  return {
    enabled: process.env.RADIO_BACKUP?.trim() !== "0",
    hour: envInt("RADIO_BACKUP_HOUR", 4, 0, 23),
    keep: envInt("RADIO_BACKUP_KEEP", 7, 1, 365),
  };
}

/** Jednorázově při startu: najde nejnovější zálohu v backups/ (čtení jen názvů a velikosti). */
async function findLatestBackup(dir: string): Promise<void> {
  try {
    const names = (await readdir(dir)).filter((n) => BACKUP_NAME_RE.test(n)).sort();
    const name = names[names.length - 1];
    if (!name) return;
    const st = await stat(path.join(dir, name));
    if (!lastBackup || st.mtimeMs > lastBackup.at) lastBackup = { name, bytes: st.size, at: st.mtimeMs };
  } catch {
    // žádná složka / záloha
  }
}

/**
 * Off-site záloha (volitelně): když je RADIO_BACKUP_WEBDAV_URL, archiv se po záloze nahraje HTTP PUT
 * (WebDAV; _USER/_PASS = Basic auth). Streamem — archiv se nenačítá celý do paměti. Chyba jen log + alert.
 */
async function uploadOffsite(file: string, name: string, bytes: number): Promise<void> {
  const base = process.env.RADIO_BACKUP_WEBDAV_URL?.trim();
  if (!base) return;
  try {
    const url = `${base.replace(/\/+$/, "")}/${encodeURIComponent(name)}`;
    const headers: Record<string, string> = { "Content-Type": "application/gzip", "Content-Length": String(bytes) };
    const user = process.env.RADIO_BACKUP_WEBDAV_USER ?? "";
    const pass = process.env.RADIO_BACKUP_WEBDAV_PASS ?? "";
    if (user || pass) headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
    const res = await fetch(url, {
      method: "PUT",
      headers,
      body: Readable.toWeb(createReadStream(file)) as unknown as ReadableStream,
      // @ts-expect-error — Node (undici) vyžaduje duplex u streamovaného těla
      duplex: "half",
      signal: AbortSignal.timeout(30 * 60_000),
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    radioLog("☁", c.green(`Off-site záloha nahrána: ${name}`));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    radioLog(c.boldRed("✖"), c.boldRed(`OFF-SITE ZÁLOHA SELHALA: ${msg.slice(0, 160)}`));
    void sendAlert("backup-offsite-failed", `Nahrání zálohy mimo server selhalo: ${msg}`.slice(0, 300));
  }
}

function envInt(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}

export function startBackupScheduler(): void {
  if (started) return;
  // Víc stanic: zálohuje jen broadcaster výchozí stanice (archiv bere downloads/ i stations/*).
  if (!isDefaultStation()) return;
  if (process.env.RADIO_BACKUP?.trim() === "0") {
    radioLog("💾", c.dim("Zálohy vypnuté (RADIO_BACKUP=0)"));
    return;
  }
  started = true;
  const hour = envInt("RADIO_BACKUP_HOUR", 4, 0, 23);
  const keep = envInt("RADIO_BACKUP_KEEP", 7, 1, 365);
  const root = process.cwd();
  const outDir = path.join(root, "backups");

  let running = false;
  let failDay = "";
  let fails = 0;
  let retryAt = 0;

  const tick = async () => {
    if (running) return;
    const now = new Date();
    const stamp = pragueStamp(now);
    if (stamp.hour < hour) return;
    if (failDay !== stamp.date) {
      failDay = stamp.date;
      fails = 0;
      retryAt = 0;
    }
    if (fails >= MAX_FAILS_PER_DAY || now.getTime() < retryAt) return;
    running = true;
    try {
      if (await hasBackupForDate(outDir, stamp.date)) return;
      const res = await createBackup({ root, outDir, now });
      const removed = await rotateBackups(outDir, keep);
      lastBackup = { name: res.name, bytes: res.bytes, at: Date.now() };
      radioLog(
        "💾",
        c.green(`Záloha hotová: ${res.name}`),
        `${(res.bytes / 1024 / 1024).toFixed(1)} MB · ${res.files} souborů` + (removed.length ? ` · smazáno starých: ${removed.length}` : ""),
      );
      await uploadOffsite(res.file, res.name, res.bytes); // nikdy nehází
    } catch (e) {
      fails++;
      retryAt = Date.now() + RETRY_MS;
      const msg = e instanceof Error ? e.message : String(e);
      radioLog(
        c.boldRed("✖"),
        c.boldRed(`ZÁLOHA SELHALA (${fails}/${MAX_FAILS_PER_DAY}): ${msg.slice(0, 160)}`),
        fails >= MAX_FAILS_PER_DAY ? "dnes už to nezkouším, poslán alert" : "další pokus za 30 min, poslán alert",
      );
      void sendAlert("backup-failed", `Denní záloha selhala: ${msg}`.slice(0, 300));
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
  void findLatestBackup(outDir);
  radioLog("💾", c.dim(`Zálohy: denně po ${String(hour).padStart(2, "0")}:00 (Praha), držím ${keep} v backups/`));
}
