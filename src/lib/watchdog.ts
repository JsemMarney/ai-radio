import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { sendAlert } from "@/lib/alerts";
import { ensureDownloadsDir, getDataDir } from "@/lib/library";
import { c, radioLog } from "@/lib/radio-log";
import { releaseBroadcastLock } from "@/lib/radio-state";

/**
 * Hlídač vysílání (watchdog) uvnitř broadcasteru.
 *
 * Každých 5 s se podívá na skutečný tok: posouvá se mixer (počet snímků)? Posílají enkodéry
 * data (čas posledních bajtů z onEncodedFrames)? Je ve výstupu zvuk? Hraje program (ne jen
 * záložní jingle)? Když ne, eskaluje:
 *   1. oživení (restart enkodéru / pumpy mixeru, nové načtení katalogu, re-prepare další skladby),
 *   2. když to do ~60 s nepomůže: alert, uložení stavu a řízené ukončení procesu kódem 75 —
 *      startér (deploy/pterodactyl/index.js) broadcaster nahodí znovu a `tryResume` naváže.
 * Ochrana proti smyčce: nejvýš N restartů za hodinu (downloads/radio-watchdog.json), pak jen alert.
 * Zablokovanou event-loop hlídá zvláštní vlákno (worker) — hlavní vlákno mu tiká; když tikání
 * stojí déle než RADIO_WATCHDOG_LOOP_SEC, vlákno proces zabije (SIGKILL) a supervize ho nahodí.
 *
 * Nic nedělá, když se nevysílá schválně (engine zastavený) — chybějící posluchači nevadí,
 * tichá pasáž skladby taky ne (dekodér dodává data, jen jsou tichá).
 */

export type WatchdogIssueKind = "mixer" | "encoder" | "silence" | "no-program";

export type WatchdogProbe = {
  /** Wall-clock ms (Date.now). */
  now: number;
  /** Engine vysílá (start proběhl, nebyl zastaven). false = nehlídat. */
  active: boolean;
  /** Kdy engine začal vysílat (ms). */
  startedAt: number;
  /** Počítadlo snímků mixeru. */
  mixerFrame: number;
  /** Kdy která kvalita naposledy dostala data z enkodéru (ms). */
  outputs: { format: string; lastBytesAt: number }[];
  /** Kdy byl ve výstupu naposledy slyšitelný zvuk (ms). */
  lastAudibleAt: number;
  /** Ticho je v pořádku (hraje skladba/podkres a dekodér dodává data, nebo mluví moderátor). */
  legitQuiet: boolean;
  /** Kdy naposledy hrál skutečný program (skladba, podkres, jingle — ne záložní jingle). */
  lastProgramAt: number;
};

export type WatchdogConfig = {
  enabled: boolean;
  intervalMs: number;
  /** Po startu chvíli nehlídat (načítání, první příprava). */
  startupGraceMs: number;
  /** Mixer / enkodér bez dat déle než toto = zaseknutí. */
  stallMs: number;
  /** Ticho ve výstupu (bez legitimního důvodu) déle než toto. */
  silenceMs: number;
  /** Jen záložní jingle / nic déle než toto. */
  noProgramMs: number;
  /** Jak dlouho zkoušet oživení, než přijde restart procesu. */
  escalateMs: number;
  /** Rozestup opakovaných pokusů o oživení. */
  retryMs: number;
  maxRestarts: number;
  restartWindowMs: number;
  /** Event-loop stojí déle než toto → worker proces zabije (0 = vypnuto). */
  loopKillMs: number;
  exitCode: number;
};

const num = (name: string, def: number, min: number, max: number): number => {
  const raw = process.env[name];
  if (raw == null || raw === "") return def;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
};

export function getWatchdogConfig(): WatchdogConfig {
  return {
    enabled: process.env.RADIO_WATCHDOG !== "0",
    intervalMs: 5_000,
    startupGraceMs: num("RADIO_WATCHDOG_GRACE_SEC", 45, 10, 600) * 1000,
    stallMs: num("RADIO_WATCHDOG_STALL_SEC", 25, 10, 300) * 1000,
    silenceMs: num("RADIO_WATCHDOG_SILENCE_SEC", 30, 10, 600) * 1000,
    noProgramMs: num("RADIO_WATCHDOG_NO_PROGRAM_SEC", 180, 30, 3600) * 1000,
    escalateMs: num("RADIO_WATCHDOG_ESCALATE_SEC", 60, 15, 1800) * 1000,
    retryMs: 20_000,
    maxRestarts: num("RADIO_WATCHDOG_MAX_RESTARTS", 3, 0, 50),
    restartWindowMs: 60 * 60_000,
    loopKillMs: process.env.RADIO_WATCHDOG_LOOP === "0" ? 0 : num("RADIO_WATCHDOG_LOOP_SEC", 60, 20, 600) * 1000,
    exitCode: 75,
  };
}

export type WatchdogState = {
  lastFrame: number;
  lastFrameChangeAt: number;
  problem: { kind: WatchdogIssueKind; since: number; lastAttemptAt: number; attempts: number } | null;
};

export type WatchdogAction =
  | { type: "none" }
  | { type: "recover"; kind: WatchdogIssueKind; detail: string; attempt: number }
  | { type: "restart"; kind: WatchdogIssueKind; detail: string }
  | { type: "resolved"; kind: WatchdogIssueKind; afterMs: number };

export function initialWatchdogState(now = 0): WatchdogState {
  return { lastFrame: -1, lastFrameChangeAt: now, problem: null };
}

/** Najde nejvážnější problém (mixer > enkodér > ticho > jen záložní jingle), nebo null. */
export function detectIssue(
  probe: WatchdogProbe,
  frameStillMs: number,
  cfg: WatchdogConfig,
): { kind: WatchdogIssueKind; detail: string } | null {
  const s = (ms: number) => `${Math.round(ms / 1000)} s`;
  if (frameStillMs > cfg.stallMs) {
    return { kind: "mixer", detail: `mixer se ${s(frameStillMs)} neposunul` };
  }
  const stale = probe.outputs
    .map((o) => ({ ...o, age: probe.now - o.lastBytesAt }))
    .filter((o) => o.age > cfg.stallMs);
  if (stale.length) {
    return {
      kind: "encoder",
      detail: `enkodér bez dat: ${stale.map((o) => `${o.format.toUpperCase()} ${s(o.age)}`).join(", ")}`,
    };
  }
  const quietMs = probe.now - probe.lastAudibleAt;
  if (quietMs > cfg.silenceMs && !probe.legitQuiet) {
    return { kind: "silence", detail: `ticho ve vysílání ${s(quietMs)}` };
  }
  const noProgMs = probe.now - probe.lastProgramAt;
  if (noProgMs > cfg.noProgramMs) {
    return { kind: "no-program", detail: `${s(noProgMs)} jen záložní jingle / nic` };
  }
  return null;
}

/**
 * Čisté rozhodnutí hlídače (čas injektovaný v `probe.now`). Vrací nový stav a co udělat.
 * Oživení hned při zjištění a pak každých `retryMs`; restart, když problém trvá `escalateMs`.
 */
export function evaluateWatchdog(
  probe: WatchdogProbe,
  prev: WatchdogState,
  cfg: WatchdogConfig,
): { state: WatchdogState; action: WatchdogAction } {
  const now = probe.now;
  const state: WatchdogState = { ...prev, problem: prev.problem ? { ...prev.problem } : null };

  if (probe.mixerFrame !== state.lastFrame) {
    state.lastFrame = probe.mixerFrame;
    state.lastFrameChangeAt = now;
  }

  if (!cfg.enabled || !probe.active || now - probe.startedAt < cfg.startupGraceMs) {
    state.problem = null;
    state.lastFrameChangeAt = now;
    return { state, action: { type: "none" } };
  }

  const issue = detectIssue(probe, now - state.lastFrameChangeAt, cfg);
  if (!issue) {
    const was = state.problem;
    state.problem = null;
    return {
      state,
      action: was ? { type: "resolved", kind: was.kind, afterMs: now - was.since } : { type: "none" },
    };
  }

  const p = state.problem;
  if (!p) {
    state.problem = { kind: issue.kind, since: now, lastAttemptAt: now, attempts: 1 };
    return { state, action: { type: "recover", ...issue, attempt: 1 } };
  }
  if (now - p.since >= cfg.escalateMs) {
    return { state, action: { type: "restart", ...issue } };
  }
  if (p.kind !== issue.kind || now - p.lastAttemptAt >= cfg.retryMs) {
    p.kind = issue.kind;
    p.lastAttemptAt = now;
    p.attempts += 1;
    return { state, action: { type: "recover", ...issue, attempt: p.attempts } };
  }
  return { state, action: { type: "none" } };
}

/** Smí hlídač restartovat? (nejvýš `max` restartů v okně `windowMs`). */
export function restartAllowed(
  history: number[],
  now: number,
  max: number,
  windowMs: number,
): { allowed: boolean; recent: number[] } {
  const recent = history.filter((t) => Number.isFinite(t) && now - t >= 0 && now - t < windowMs);
  return { allowed: recent.length < max, recent };
}

// ───────────────────────── perzistence restartů ─────────────────────────

export function watchdogFile(): string {
  return path.join(getDataDir(), "radio-watchdog.json");
}

type WatchdogFile = { restarts: number[]; last?: { at: string; kind: string; detail: string } };

export async function readRestartHistory(file = watchdogFile()): Promise<number[]> {
  try {
    const p = JSON.parse(await readFile(file, "utf8")) as Partial<WatchdogFile>;
    return Array.isArray(p.restarts) ? p.restarts.filter((t) => typeof t === "number") : [];
  } catch {
    return [];
  }
}

export async function writeRestartHistory(data: WatchdogFile, file = watchdogFile()): Promise<void> {
  await ensureDownloadsDir();
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await rename(tmp, file).catch(async () => {
    await unlink(file).catch(() => {});
    await rename(tmp, file);
  });
}

// ───────────────────────── hlídač event-loop (worker) ─────────────────────────

/** Kód vlákna — běží i když hlavní vlákno stojí. Bez závislostí (funguje i v bundlu). */
const LOOP_GUARD_CODE = `
const { workerData } = require("node:worker_threads");
const fs = require("node:fs");
const arr = new Int32Array(workerData.sab);
const d = workerData;
let limited = false;
let strikes = 0;
let lastTick = Date.now();
setInterval(() => {
  const tickNow = Date.now();
  const gap = tickNow - lastTick;
  lastTick = tickNow;
  // Skok času mezi kontrolami o >10 s víc než interval = uspání PC / zmrazení procesu → nezabíjet.
  if (gap > 2000 + 10000) { strikes = 0; return; }
  if (Atomics.load(arr, 1) !== 1) { strikes = 0; return; }
  const lag = Math.floor(tickNow / 1000) - d.base - Atomics.load(arr, 0);
  if (lag * 1000 < d.killMs) { limited = false; strikes = 0; return; }
  // Lag musí trvat i v dalším cyklu (2× po sobě), ne jen jednorázový výkyv.
  if (++strikes < 2) return;
  const now = Date.now();
  let hist = [];
  try { hist = JSON.parse(fs.readFileSync(d.file, "utf8")).restarts || []; } catch {}
  const recent = hist.filter((t) => typeof t === "number" && now - t >= 0 && now - t < d.windowMs);
  if (recent.length >= d.max) {
    if (!limited) {
      limited = true;
      try { fs.writeSync(2, "[watchdog] Event-loop stojí " + lag + " s, ale limit restartů za hodinu je vyčerpán — nechávám běžet.\\n"); } catch {}
    }
    return;
  }
  recent.push(now);
  try {
    fs.writeFileSync(d.file + ".loop.tmp", JSON.stringify({ restarts: recent, last: { at: new Date(now).toISOString(), kind: "event-loop", detail: "event-loop stojí " + lag + " s" } }, null, 2));
    fs.renameSync(d.file + ".loop.tmp", d.file);
  } catch {}
  Atomics.store(arr, 1, 0);
  // Přímo do fd 2 — stdout/stderr workeru jde přes hlavní vlákno, které stojí.
  try { fs.writeSync(2, "[watchdog] Event-loop stojí " + lag + " s — ukončuji proces, supervize ho nahodí.\\n"); } catch {}
  const kill = () => { try { process.kill(process.pid, "SIGKILL"); } catch {} };
  setTimeout(kill, 4000);
  if (d.webhook) {
    fetch(d.webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "📻 **Miss Radio** — 🔁 Hlídač: event-loop broadcasteru stojí " + lag + " s, proces restartuji.", allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(3500),
    }).catch(() => {}).finally(kill);
  } else kill();
}, 2000);
`;

/** Spustí vlákno hlídající event-loop. Vrací ovládání (tik, zapnout/vypnout, stop). */
export function startLoopGuard(cfg: WatchdogConfig): { arm: (on: boolean) => void; stop: () => void } | null {
  if (!cfg.loopKillMs) return null;
  try {
    const sab = new SharedArrayBuffer(8);
    const arr = new Int32Array(sab);
    const base = Math.floor(Date.now() / 1000);
    const beat = () => Atomics.store(arr, 0, Math.floor(Date.now() / 1000) - base);
    beat();
    const url = process.env.DISCORD_WEBHOOK_URL?.trim() ?? "";
    const webhook =
      process.env.RADIO_NO_ALERTS !== "1" && /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url) ? url : "";
    const worker = new Worker(LOOP_GUARD_CODE, {
      eval: true,
      workerData: {
        sab,
        base,
        killMs: cfg.loopKillMs,
        file: watchdogFile(),
        max: cfg.maxRestarts,
        windowMs: cfg.restartWindowMs,
        webhook,
      },
    });
    worker.unref();
    worker.on("error", (err) => radioLog("🐕", c.yellow("Vlákno hlídače event-loop spadlo"), `${err.message.slice(0, 120)} · hlídání smyčky je vypnuté do restartu`));
    const timer = setInterval(beat, 1000);
    timer.unref?.();
    return {
      arm: (on) => {
        beat();
        Atomics.store(arr, 1, on ? 1 : 0);
      },
      stop: () => {
        clearInterval(timer);
        Atomics.store(arr, 1, 0);
        void worker.terminate();
      },
    };
  } catch (err) {
    radioLog("🐕", c.yellow("Hlídač event-loop nejde spustit"), `${(err instanceof Error ? err.message : String(err)).slice(0, 120)} · vysílání jede bez něj`);
    return null;
  }
}

// ───────────────────────── hlídač ─────────────────────────

/** Co hlídač potřebuje od enginu. */
export interface WatchdogTarget {
  watchdogProbe(now: number): WatchdogProbe;
  /** Pokus o oživení; vrací popis, co se udělalo. */
  watchdogRecover(kind: WatchdogIssueKind, staleMs: number): string;
  /** Uložit stav před ukončením (fronta, snapshot, statistiky). */
  watchdogSaveState(): Promise<void>;
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref?.())]);

export class RadioWatchdog {
  private state: WatchdogState;
  private timer: ReturnType<typeof setInterval> | null = null;
  private loop: ReturnType<typeof startLoopGuard> = null;
  private lastTickAt = 0;
  private exiting = false;
  private limitAlertAt = 0;

  constructor(
    private readonly target: WatchdogTarget,
    private readonly cfg: WatchdogConfig = getWatchdogConfig(),
    /** Ukončení procesu (v testu se dá podstrčit). */
    private readonly exit: (code: number) => void = (code) => process.exit(code),
  ) {
    this.state = initialWatchdogState(Date.now());
  }

  start(): void {
    if (!this.cfg.enabled || this.timer) {
      if (!this.cfg.enabled) radioLog("🐕", c.dim("Hlídač vysílání vypnutý (RADIO_WATCHDOG=0)"));
      return;
    }
    this.loop = startLoopGuard(this.cfg);
    this.lastTickAt = Date.now();
    this.timer = setInterval(() => void this.tick(), this.cfg.intervalMs);
    this.timer.unref?.();
    radioLog(
      "🐕",
      c.dim(
        `Hlídač vysílání běží — zaseknutí ${this.cfg.stallMs / 1000} s, ticho ${this.cfg.silenceMs / 1000} s, ` +
          `restart po ${this.cfg.escalateMs / 1000} s, max ${this.cfg.maxRestarts}×/h`,
      ),
    );
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.loop?.stop();
    this.loop = null;
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.exiting) return;
    const lag = now - this.lastTickAt - this.cfg.intervalMs;
    this.lastTickAt = now;
    if (lag > 10_000) {
      // Proces stál (zablokovaná event-loop, uspání PC) — časy bajtů / snímků jsou teď staré,
      // tenhle tik nevyhodnocovat (mixer se sám přenastaví), jinak by hlídač „oživoval“ zbytečně.
      radioLog("🐕", c.yellow(`Event-loop byla zablokovaná ~${Math.round(lag / 1000)} s`), "tento tik hlídače přeskakuji");
      this.state = { ...this.state, lastFrameChangeAt: now };
      return;
    }
    let probe: WatchdogProbe;
    try {
      probe = this.target.watchdogProbe(now);
    } catch (err) {
      radioLog("🐕", c.yellow("Sonda hlídače selhala"), (err instanceof Error ? err.message : String(err)).slice(0, 120));
      return;
    }
    this.loop?.arm(probe.active);
    const { state, action } = evaluateWatchdog(probe, this.state, this.cfg);
    this.state = state;
    switch (action.type) {
      case "recover": {
        let did = "";
        try {
          did = this.target.watchdogRecover(action.kind, this.cfg.stallMs);
        } catch (err) {
          did = `oživení selhalo: ${err instanceof Error ? err.message : String(err)}`;
        }
        radioLog(
          "🐕",
          c.boldYellow(`HLÍDAČ: ${action.detail}`) + c.yellow(` — pokus o oživení #${action.attempt}`),
          did,
        );
        if (action.attempt === 1) {
          void sendAlert(`watchdog-${action.kind}`, `🐕 Hlídač: ${action.detail} — zkouším oživit (${did || "—"}).`);
        }
        break;
      }
      case "resolved":
        radioLog("🐕", c.green(`Hlídač: vysílání zase v pořádku (${action.kind}, po ${Math.round(action.afterMs / 1000)} s)`));
        break;
      case "restart":
        await this.restart(action.kind, action.detail);
        break;
      default:
        break;
    }
  }

  /** Řízené ukončení (s ochranou proti smyčce). Vrací false, když restart nebyl povolen. */
  async restart(kind: string, detail: string): Promise<boolean> {
    if (this.exiting) return true;
    if (!this.cfg.enabled) return false;
    const now = Date.now();
    const history = await readRestartHistory();
    const { allowed, recent } = restartAllowed(history, now, this.cfg.maxRestarts, this.cfg.restartWindowMs);
    if (!allowed) {
      // Zůstat běžet, dál zkoušet oživení; alert nejvýš jednou za hodinu.
      if (this.state.problem) this.state.problem.since = now;
      radioLog(
        "🐕",
        c.boldRed(`HLÍDAČ: ${detail} — restart NEPROVEDEN`),
        `limit ${this.cfg.maxRestarts} restartů za hodinu vyčerpán, nechávám běžet`,
      );
      if (now - this.limitAlertAt > this.cfg.restartWindowMs) {
        this.limitAlertAt = now;
        void sendAlert(
          "watchdog-limit",
          `🛑 Hlídač: ${detail}. Limit ${this.cfg.maxRestarts} restartů za hodinu je vyčerpán — rádio nechávám běžet, je potřeba zásah.`,
        );
      }
      return false;
    }
    this.exiting = true;
    this.loop?.arm(false);
    radioLog("🐕", c.boldRed(`HLÍDAČ: ${detail} — oživení nepomohlo, restartuji proces`), `restart ${recent.length + 1}/${this.cfg.maxRestarts} za hodinu`);
    await writeRestartHistory({ restarts: [...recent, now], last: { at: new Date(now).toISOString(), kind, detail } }).catch(
      (err: unknown) => radioLog("🐕", c.yellow("Zápis historie restartů selhal"), String(err instanceof Error ? err.message : err).slice(0, 120)),
    );
    await withTimeout(
      sendAlert("watchdog-restart", `🔁 Hlídač: ${detail} — oživení nepomohlo, restartuji broadcaster (navážeme, kde rádio skončilo).`),
      8_000,
    );
    await withTimeout(this.target.watchdogSaveState().catch(() => {}), 8_000);
    await withTimeout(releaseBroadcastLock().catch(() => {}), 2_000);
    this.stop();
    this.exit(this.cfg.exitCode);
    return true;
  }
}

let instance: RadioWatchdog | null = null;

/** Spustí hlídač nad enginem (jednou za proces). */
export function startRadioWatchdog(target: WatchdogTarget): RadioWatchdog {
  if (!instance) {
    instance = new RadioWatchdog(target);
    instance.start();
  }
  return instance;
}

export function stopRadioWatchdog(): void {
  instance?.stop();
  instance = null;
}
