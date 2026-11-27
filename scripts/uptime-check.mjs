/**
 * Externí hlídání výpadku rádia — spouštěj z JINÉHO stroje než rádio (cron, GitHub Actions…).
 *
 *   node scripts/uptime-check.mjs
 *
 * Env:
 *   RADIO_URL           výchozí https://radio.filmos.vip
 *   ALERT_WEBHOOK_URL   Discord webhook (bez něj se jen vypisuje na konzoli)
 *   MAX_AGE_MIN         max stáří nowPlaying.startedAt (výchozí 10)
 *   REPEAT_MIN          opakování hlášení při trvající chybě (výchozí 60)
 *   UPTIME_STATE_FILE   stavový soubor (výchozí <tmp>/miss-radio-uptime-state.json)
 *   RADIO_STATIONS      víc stanic: id oddělená čárkou (např. „miss,barz“); bez něj se seznam
 *                       vezme z GET /api/stations (jedna stanice = kontrola jako dřív)
 *
 * Víc stanic: každá stanice se kontroluje zvlášť (/api/radio/status?station=<id>) a hlášení
 * říká, o kterou jde („📻 **BARZ** — 🔴 výpadek…“). Výpadek jedné stanice = exit 1.
 *
 * Exit code: 0 = OK, 1 = chyba. Hlásí se přechod OK→chyba, znovu po REPEAT_MIN
 * a „obnoveno“ při chyba→OK.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const base = (process.env.RADIO_URL?.trim() || "https://radio.filmos.vip").replace(/\/+$/, "");
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const maxAgeMs = num(process.env.MAX_AGE_MIN, 10) * 60_000;
const repeatMs = num(process.env.REPEAT_MIN, 60) * 60_000;
const stateFile =
  process.env.UPTIME_STATE_FILE?.trim() || path.join(os.tmpdir(), "miss-radio-uptime-state.json");
const hook = process.env.ALERT_WEBHOOK_URL?.trim();
const ID_RE = /^[a-z0-9-]{1,24}$/;
const HEADERS = { "Cache-Control": "no-cache", "User-Agent": "miss-radio-uptime-check" };

/** Stanice ke kontrole: [{ id, name }]; id null = režim jedné stanice (jako dřív). */
async function stationsToCheck() {
  const fromEnv = (process.env.RADIO_STATIONS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => ID_RE.test(s));
  if (fromEnv.length) return fromEnv.map((id) => ({ id, name: id }));
  try {
    const res = await fetch(`${base}/api/stations`, { headers: HEADERS, signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      const list = (await res.json())?.stations;
      if (Array.isArray(list) && list.length > 1) {
        return list
          .filter((s) => s && ID_RE.test(String(s.id)))
          .map((s) => ({ id: String(s.id), name: String(s.name || s.id).slice(0, 60) }));
      }
    }
  } catch {
    // seznam stanic nejde načíst — zkontroluje se aspoň výchozí stanice
  }
  return [{ id: null, name: "Miss Radio" }];
}

async function check(stationId) {
  let res;
  const q = stationId ? `?station=${encodeURIComponent(stationId)}` : "";
  try {
    res = await fetch(`${base}/api/radio/status${q}`, {
      headers: HEADERS,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return `status nedostupný (${e instanceof Error ? e.message : e})`;
  }
  if (res.status !== 200) return `status vrátil HTTP ${res.status}`;
  let data;
  try {
    data = await res.json();
  } catch {
    return "status nevrátil platný JSON";
  }
  if (data?.broadcasting !== true) return "vysílání neběží (broadcasting není true)";
  const started = Date.parse(data?.nowPlaying?.startedAt ?? "");
  if (!Number.isFinite(started)) return "chybí nowPlaying.startedAt (nic nehraje)";
  const age = Date.now() - started;
  if (age > maxAgeMs)
    return `skladba hraje bez změny už ${Math.round(age / 60_000)} min (limit ${Math.round(maxAgeMs / 60_000)})`;
  return null;
}

async function notify(title, message) {
  if (!hook || !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(hook)) return;
  try {
    await fetch(hook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: `📻 **${title}** — ${message}`.slice(0, 1900),
        allowed_mentions: { parse: [] },
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Discord nedostupný — nevadí
  }
}

/** Stav: { down, since, lastAlert } (jedna stanice, jako dřív) + { stations: { <id>: {...} } }. */
function loadState() {
  try {
    if (existsSync(stateFile)) return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    // poškozený stav = jako by nebyl
  }
  return { down: false, since: 0, lastAlert: 0 };
}

function saveState(s) {
  try {
    mkdirSync(path.dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(s));
  } catch (e) {
    console.error(`Stav nelze uložit (${stateFile}): ${e.message}`);
  }
}

const stations = await stationsToCheck();
const state = loadState();
const now = Date.now();
let anyDown = false;
const where = (st) => (st.id ? `${base}, stanice ${st.id}` : base);

for (const st of stations) {
  const problem = await check(st.id);
  const prev = st.id ? state.stations?.[st.id] ?? { down: false, since: 0, lastAlert: 0 } : state;
  let next;
  if (problem) {
    anyDown = true;
    console.error(`✗ ${where(st)}: ${problem}`);
    if (!prev.down) {
      await notify(st.name, `🔴 výpadek: ${problem} (${where(st)})`);
      next = { down: true, since: now, lastAlert: now };
    } else if (now - (prev.lastAlert || 0) >= repeatMs) {
      const mins = Math.round((now - prev.since) / 60_000);
      await notify(st.name, `🔴 výpadek trvá ${mins} min: ${problem} (${where(st)})`);
      next = { ...prev, lastAlert: now };
    } else next = prev;
  } else {
    console.log(`✓ ${where(st)}: vysílá`);
    if (prev.down) {
      const mins = Math.round((now - prev.since) / 60_000);
      await notify(st.name, `🟢 obnoveno po ${mins} min (${where(st)})`);
    }
    next = { down: false, since: 0, lastAlert: 0 };
  }
  if (st.id) state.stations = { ...(state.stations ?? {}), [st.id]: next };
  else Object.assign(state, next);
}

saveState(state);
process.exit(anyDown ? 1 : 0);
