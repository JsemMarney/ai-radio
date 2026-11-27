import { getStationTimeZone } from "@/lib/station-time";
/**
 * Přehledný výpis do konzole (Pterodactyl / terminál): čas, ikona, barva podle typu.
 * NO_COLOR=1 vypne barvy.
 *
 * Konvence (jeden řádek na událost, česky, stručně):
 *   čas  ikona  CO SE STALO  · kontext / co rádio udělá
 *   radioLog.ok(...)    ✔ zeleně   — povedlo se (záloha, obnovení)
 *   radioLog.warn(...)  ⚠ žlutě    — problém, rádio jede dál
 *   radioLog.err(...)   ✖ červeně  — chyba, něco se nepovedlo / zásah
 * Logování nikdy nehodí výjimku (zápis do stdout je v try/catch).
 */

const useColor = !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);

export const c = {
  dim: paint("2"),
  bold: paint("1"),
  red: paint("31"),
  green: paint("32"),
  yellow: paint("33"),
  blue: paint("34"),
  magenta: paint("35"),
  cyan: paint("36"),
  boldRed: paint("1;31"),
  boldYellow: paint("1;33"),
};

function clock(): string {
  return new Date().toLocaleTimeString("cs-CZ", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: getStationTimeZone(),
  });
}

function write(text: string): void {
  try {
    process.stdout.write(text + "\n");
  } catch {
    // konzole nesmí shodit vysílání
  }
}

/** Jeden řádek: „14:03:12  ▶  text  · detail“. */
function logLine(icon: string, text: string, detail?: string): void {
  try {
    write(`${c.dim(clock())}  ${icon}  ${text}${detail ? `  ${c.dim("· " + detail)}` : ""}`);
  } catch {
    // nic
  }
}

export const radioLog = Object.assign(logLine, {
  /** ✔ Povedlo se. */
  ok: (text: string, detail?: string) => logLine(c.green("✔"), c.green(text), detail),
  /** ⚠ Problém, rádio jede dál. */
  warn: (text: string, detail?: string) => logLine(c.yellow("⚠"), c.yellow(text), detail),
  /** ✖ Chyba. */
  err: (text: string, detail?: string) => logLine(c.boldRed("✖"), c.boldRed(text), detail),
});

/** Další řádek pod hlavní událostí (odsazený bez času): „            ↳ text“. */
export function radioLogMore(text: string): void {
  try {
    write(`${" ".repeat(10)}${text}`);
  } catch {
    // nic
  }
}

/** Blok řádků najednou (startovní shrnutí) — jeden zápis, ať se nepřeloží s jinými řádky. */
export function radioLogBlock(lines: string[]): void {
  try {
    write(lines.join("\n"));
  } catch {
    // nic
  }
}

export function formatDuration(sec: number | null | undefined): string {
  if (!sec || !Number.isFinite(sec)) return "";
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Text na jeden řádek, zkrácený na `max` znaků (s „…“). */
export function trunc(text: string, max: number): string {
  const one = text.replace(/\s*[\r\n]+\s*/g, " / ").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, Math.max(1, max - 1)).trimEnd()}…` : one;
}

/** Celé číslo s oddělovačem tisíců (běžná mezera, ne pevná — v panelu se nerozbije). */
export function num(n: number): string {
  return Math.round(n).toLocaleString("cs-CZ").replace(/\u00a0|\u202f/g, " ");
}

/** Desetinné číslo s čárkou (2,4). */
export function dec(n: number, digits = 1): string {
  return n.toFixed(digits).replace(".", ",");
}

/** Doba česky: „3 h 12 min“, „45 min“, „20 s“. */
export function humanSpan(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${String(m % 60).padStart(2, "0")} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

let installed = false;

/**
 * Varování a chyby z celého procesu dostanou čas a barvu (žlutá / červená),
 * ať se v konzoli neztratí mezi skladbami. Bezpečné volat opakovaně.
 */
export function installConsoleFormat(): void {
  if (installed) return;
  installed = true;
  const warn = console.warn.bind(console);
  const error = console.error.bind(console);
  const log = console.log.bind(console);
  const safe =
    (fn: (...a: unknown[]) => void, prefix: () => unknown[]) =>
    (...args: unknown[]) => {
      try {
        fn(...prefix(), ...args);
      } catch {
        // nic
      }
    };
  console.warn = safe(warn, () => [c.dim(clock()), c.yellow("⚠")]);
  console.error = safe(error, () => [c.dim(clock()), c.boldRed("✖")]);
  console.log = safe(log, () => [c.dim(clock()), " "]);
  console.info = console.log;
}
