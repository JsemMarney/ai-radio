import { fork, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import nspell from "nspell";

/**
 * Kontrola českých slov slovníkem (Hunspell cs, config/dict).
 *
 * Slovník zabere ~400 MB a načítá se ~4 s, takže běží v odděleném podprocesu (stejný vstupní soubor
 * s příznakem --spellcheck): hlavní proces (mixuje zvuk) se nezasekne. Podproces je trvalý —
 * slovník se načte jednou, požadavky chodí zprávami s ID. Po SPELLCHECK_IDLE_MS bez použití
 * se ukončí (paměť se vrátí), při pádu/timeoutu se příště spustí znovu.
 */

const TIMEOUT_MS = 25_000;
const idleMs = (): number => Number(process.env.SPELLCHECK_IDLE_MS) || 10 * 60_000;

function dictDir(): string {
  return path.join(process.cwd(), "config", "dict");
}

/** Hovorové tvary, které slovník nezná („dobrej“ → „dobrý“, „hejbe“ → „hýbe“). */
function variants(word: string): string[] {
  return [
    word,
    word.replace(/ej$/, "ý"),
    word.replace(/ejch$/, "ých"),
    word.replace(/ejm$/, "ým"),
    word.replace(/ej/g, "ý"),
    word.replace(/ý/g, "ej"),
    word.replace(/^vo/, "o"),
  ];
}

/** Zná slovník slovo (i v hovorovém tvaru „dobrej“, „vokno“)? */
export function isKnownWord(spell: { correct(word: string): boolean }, word: string): boolean {
  return variants(word).some((v) => spell.correct(v));
}

/**
 * Slova s velkým písmenem uprostřed věty, která jsou ve slovníku i malým písmenem — běžná slova („Autobusu“ → autobusu).
 * Vlastní jména („Berlíně“, „Praha“) slovník malým nezná, ta zůstanou.
 */
export function commonCapitals(spell: { correct(word: string): boolean }, caps: string[]): string[] {
  return caps.filter((w) => {
    const low = w.toLowerCase();
    return low !== w && spell.correct(low);
  });
}

type Result = { unknown: string[]; common: string[] };

/**
 * Běží v podprocesu: slovník načte jednou (při prvním požadavku) a obsluhuje zprávy
 * `{ id, words, caps }` → `{ id, unknown, common }`. Bez `id` (starý protokol) odpoví jednou a skončí.
 * Skončí i při ztrátě spojení s rodičem.
 */
export function runSpellcheckChild(): void {
  let spell: ReturnType<typeof nspell> | null = null;
  process.on("disconnect", () => process.exit(0));
  process.on("message", (msg: unknown) => {
    const m = (Array.isArray(msg) ? { words: msg } : msg) as { id?: unknown; words?: unknown; caps?: unknown } | null;
    const id = typeof m?.id === "number" ? m.id : undefined;
    const reply = (payload: Record<string, unknown>) => {
      const out = id === undefined ? payload : { id, ...payload };
      process.send?.(out, () => {
        if (id === undefined) process.exit(0);
      });
    };
    try {
      const words = Array.isArray(m?.words) ? (m.words as string[]) : [];
      const caps = Array.isArray(m?.caps) ? (m.caps as string[]) : [];
      if (!spell) {
        const dir = dictDir();
        spell = nspell(readFileSync(path.join(dir, "cs.aff")), readFileSync(path.join(dir, "cs.dic")));
      }
      const sp = spell;
      reply({ unknown: words.filter((w) => !isKnownWord(sp, w)), common: commonCapitals(sp, caps) });
    } catch (err) {
      reply({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** Slova k ověření: malým písmenem (velká = jména), jen písmena, aspoň 3 znaky. */
export function wordsToCheck(text: string, skip: string): string[] {
  const known = new Set(skip.toLowerCase().split(/[^\p{L}]+/u));
  const out = new Set<string>();
  for (const raw of text.replace(/\[[^\]]*\]/g, " ").split(/[^\p{L}-]+/u)) {
    const w = raw.replace(/^-+|-+$/g, "");
    if (w.length < 3 || !/^\p{Ll}[\p{Ll}-]*$/u.test(w)) continue;
    if (known.has(w)) continue;
    out.add(w);
  }
  return [...out];
}

/**
 * Vrátí slova, která čeština nezná. Při chybě (chybí slovník, timeout, AI_DJ_SPELLCHECK=0)
 * vrací prázdné pole — kontrola se jen přeskočí.
 */
export async function unknownWords(words: string[]): Promise<string[]> {
  return (await spellCheck(words)).unknown;
}

/** Kontrola tichého selhání (timeout, pád podprocesu): varovat nejvýš jednou za hodinu, ať je vidět, že slovník neběží. */
let lastSilentWarn = 0;
function warnSilent(why: string): void {
  if (Date.now() - lastSilentWarn < 3600_000) return;
  lastSilentWarn = Date.now();
  console.warn(`[spellcheck] kontrola slov se přeskočila (${why}) — neexistující slova teď neprojdou slovníkem`);
}

type Pending = { resolve: (v: Result) => void; timer: ReturnType<typeof setTimeout> };
type Worker = { child: ChildProcess; pending: Map<number, Pending>; idle: ReturnType<typeof setTimeout> | null };

let worker: Worker | null = null;
let nextId = 1;
let exitHooked = false;

function emptyResult(): Result {
  return { unknown: [], common: [] };
}

/** Worker skončil / spadl / zasekl se: odpovědět čekajícím prázdně (kontrola se přeskočí) a příště spustit nový. */
function dropWorker(w: Worker, why: string): void {
  if (worker === w) worker = null;
  if (w.idle) clearTimeout(w.idle);
  w.idle = null;
  const hadPending = w.pending.size > 0;
  for (const p of w.pending.values()) {
    clearTimeout(p.timer);
    p.resolve(emptyResult());
  }
  w.pending.clear();
  if (!w.child.killed && w.child.exitCode === null) w.child.kill();
  if (hadPending) warnSilent(why);
}

function armIdle(w: Worker): void {
  if (w.idle) clearTimeout(w.idle);
  w.idle = setTimeout(() => {
    if (w.pending.size) return armIdle(w);
    dropWorker(w, "nečinnost");
  }, idleMs());
  w.idle.unref?.();
}

function startWorker(entry: string): Worker {
  const child = fork(entry, ["--spellcheck"], {
    execArgv: [...process.execArgv, "--max-old-space-size=600"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const w: Worker = { child, pending: new Map(), idle: null };
  // Worker nesmí držet hlavní proces naživu.
  child.unref();
  child.channel?.unref?.();
  child.stderr?.on("data", () => {}); // ať se roura nezaplní
  child.on("message", (msg: { id?: number; unknown?: string[]; common?: string[]; error?: string }) => {
    const p = typeof msg?.id === "number" ? w.pending.get(msg.id) : undefined;
    if (!p) return;
    w.pending.delete(msg.id!);
    clearTimeout(p.timer);
    if (msg.error) console.warn("[spellcheck]", msg.error);
    p.resolve({ unknown: msg.unknown ?? [], common: msg.common ?? [] });
    armIdle(w);
  });
  child.on("error", (err) => dropWorker(w, err.message.slice(0, 80)));
  child.on("exit", (code) => dropWorker(w, `podproces skončil bez odpovědi, kód ${code}`));
  armIdle(w);
  if (!exitHooked) {
    exitHooked = true;
    process.once("exit", () => {
      if (worker && !worker.child.killed) worker.child.kill();
    });
  }
  return w;
}

/** Ukončí trvalý podproces (testy, řízené ukončení). Příští kontrola ho spustí znovu. */
export function shutdownSpellcheckWorker(): void {
  if (worker) dropWorker(worker, "ukončeno");
}

/** PID běžícího podprocesu (testy), jinak null. */
export function spellcheckWorkerPid(): number | null {
  return worker?.child.pid ?? null;
}

/**
 * Neznámá slova + běžná slova s velkým písmenem uprostřed věty (`caps`, viz midSentenceCapitals) v trvalém podprocesu.
 * Při chybě vrací prázdné výsledky (kontrola se přeskočí, jednou za hodinu varování v konzoli).
 */
export async function spellCheck(words: string[], caps: string[] = []): Promise<Result> {
  if ((!words.length && !caps.length) || process.env.AI_DJ_SPELLCHECK === "0") return emptyResult();
  const entry = process.argv[1];
  if (!entry) return emptyResult();
  let w: Worker;
  try {
    w = worker && worker.child.connected ? worker : startWorker(entry);
    if (!worker) worker = w;
  } catch (err) {
    warnSilent(err instanceof Error ? err.message.slice(0, 80) : "fork selhal");
    return emptyResult();
  }
  return new Promise<Result>((resolve) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      // Zaseknutý worker (nebo pomalý start): zabít, ať další požadavek začne načisto.
      w.pending.delete(id);
      resolve(emptyResult());
      dropWorker(w, `timeout ${TIMEOUT_MS / 1000} s`);
      warnSilent(`timeout ${TIMEOUT_MS / 1000} s`);
    }, TIMEOUT_MS);
    w.pending.set(id, { resolve, timer });
    try {
      w.child.send({ id, words, caps }, (err) => {
        if (!err) return;
        const p = w.pending.get(id);
        if (!p) return;
        w.pending.delete(id);
        clearTimeout(p.timer);
        p.resolve(emptyResult());
        dropWorker(w, err.message.slice(0, 80));
        warnSilent(err.message.slice(0, 80));
      });
    } catch (err) {
      w.pending.delete(id);
      clearTimeout(timer);
      resolve(emptyResult());
      dropWorker(w, err instanceof Error ? err.message.slice(0, 80) : "send selhal");
      warnSilent(err instanceof Error ? err.message.slice(0, 80) : "send selhal");
    }
  });
}
