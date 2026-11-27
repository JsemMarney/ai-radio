/**
 * Upozornění na Discord (DISCORD_WEBHOOK_URL v .env.local). Bez URL se nic neposílá.
 * Každý druh upozornění nejvýš jednou za ALERT_COOLDOWN_MIN (výchozí 30 min), ať to nespamuje.
 *
 * Každé upozornění se navíc zapíše do `alerts-log.json` ve stavové složce stanice (posledních 30,
 * i bez Discordu) — studio z něj ukazuje „poslední chyby“ u každé stanice (karta Stanice).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { currentStation, currentStationId, isDefaultStation, stationPaths } from "@/lib/stations";

const lastSent = new Map<string, number>();

/** Výchozí stanice „Miss Radio“ jako dřív; další stanice svým jménem (víc broadcasterů, jeden Discord). */
function alertStationName(): string {
  return isDefaultStation() ? "Miss Radio" : currentStation().name;
}

function cooldownMs(): number {
  const n = Number(process.env.ALERT_COOLDOWN_MIN ?? 30);
  return (Number.isFinite(n) && n > 0 ? n : 30) * 60_000;
}

export type AlertLogEntry = { at: number; key: string; message: string };

export const ALERT_LOG_FILE = "alerts-log.json";
const ALERT_LOG_MAX = 30;
/** Stejné upozornění (klíč) častěji než tohle se do logu nepíše znovu. */
const ALERT_LOG_DEDUPE_MS = 5 * 60_000;

/** Čistá funkce: přidá záznam (nejnovější první), stejný klíč do 5 min jen jednou, max 30 záznamů. */
export function appendAlertEntry(
  list: readonly AlertLogEntry[],
  entry: AlertLogEntry,
  max = ALERT_LOG_MAX,
  dedupeMs = ALERT_LOG_DEDUPE_MS,
): AlertLogEntry[] {
  const clean = list.filter(
    (e) => e && typeof e.at === "number" && typeof e.key === "string" && typeof e.message === "string",
  );
  if (clean.some((e) => e.key === entry.key && Math.abs(entry.at - e.at) < dedupeMs)) return clean.slice(0, max);
  return [entry, ...clean].sort((a, b) => b.at - a.at).slice(0, max);
}

export function alertLogPath(stationId: string = currentStationId()): string {
  return path.join(stationPaths(stationId).dataDir, ALERT_LOG_FILE);
}

/** Poslední upozornění stanice (nejnovější první); chybí / poškozený soubor = []. */
export async function readAlertLog(stationId: string = currentStationId()): Promise<AlertLogEntry[]> {
  try {
    const raw = JSON.parse(await readFile(alertLogPath(stationId), "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return (raw as AlertLogEntry[])
      .filter((e) => e && typeof e.at === "number" && typeof e.key === "string" && typeof e.message === "string")
      .sort((a, b) => b.at - a.at)
      .slice(0, ALERT_LOG_MAX);
  } catch {
    return [];
  }
}

let logChain: Promise<void> = Promise.resolve();

async function recordAlert(key: string, message: string): Promise<void> {
  const file = alertLogPath();
  const run = async () => {
    const cur = await readAlertLog();
    const next = appendAlertEntry(cur, { at: Date.now(), key: key.slice(0, 80), message: message.slice(0, 400) });
    if (next.length === cur.length && next[0]?.at === cur[0]?.at) return;
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(next), "utf8");
    await rename(tmp, file);
  };
  logChain = logChain.then(run, run).catch(() => {});
  await logChain;
}

export async function sendAlert(key: string, message: string): Promise<void> {
  // Záznam pro studio (lokální soubor) — i bez Discordu a i ve vývoji.
  await recordAlert(key, message).catch(() => {});
  // Lokální vývoj (.claude/dev-open.cjs) nesmí posílat upozornění na ostrý Discord.
  if (process.env.RADIO_NO_ALERTS === "1") return;
  const url = process.env.DISCORD_WEBHOOK_URL?.trim();
  if (!url || !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url)) return;
  const now = Date.now();
  if (now - (lastSent.get(key) ?? 0) < cooldownMs()) return;
  lastSent.set(key, now);
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: `📻 **${alertStationName()}** — ${message}`.slice(0, 1900), allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Discord nedostupný — nevadí
  }
}
