/**
 * Čisté formátovače řádků pro konzoli broadcasteru (žádné I/O, žádné sítě — jen text).
 * Volá je engine / ai-dj na událostech (start skladby, přechod, vstup, zdraví); nikdy ne po blocích.
 * Barvy a ikony viz radio-log.ts (NO_COLOR=1 = prostý text).
 */
import { c, dec, formatDuration, humanSpan, num, trunc } from "@/lib/radio-log";
import { getStationTimeZone } from "@/lib/station-time";

const KEY_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "B", "H"];

/** „Am“, „F#“, „Hm“ … (pc 0 = C … 11 = H, viz tempo.ts). */
export function keyName(k: { pc: number; minor: boolean; conf?: number } | null | undefined): string | null {
  if (!k || !Number.isInteger(k.pc) || k.pc < 0 || k.pc > 11) return null;
  return KEY_NAMES[k.pc]! + (k.minor ? "m" : "");
}

/** ANO / ne (zapnuto / vypnuto podle env). */
export function onOff(v: boolean): string {
  return v ? c.green("ANO") : c.dim("ne");
}

/** ANO / NE; chybějící věc je varování (žlutě). */
export function needed(v: boolean): string {
  return v ? c.green("ANO") : c.yellow("NE");
}

/** Přepínač z env: výchozí zapnuto, „0“ vypne. */
export function envOn(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return env[name]?.trim() !== "0";
}

export const FOCUS_LABEL: Record<string, string> = {
  "time-weather": "čas a počasí",
  listeners: "posluchači",
  news: "zprávy",
  sport: "sport",
  trivia: "zajímavost",
  music: "hudba",
  vibe: "nálada",
  invite: "pozvánka",
  quiz: "kvíz",
  "quiz-answer": "odpověď kvízu",
  "quiz-winners": "výherci kvízu",
  question: "dotaz posluchače",
  "question-read": "čtení dotazu",
  "hourly-news": "zprávy v celou",
  "voice-reply": "odpověď na hlasovku",
  request: "přání",
  handover: "předávka směny",
  "daily-summary": "denní shrnutí",
  "city-news": "zprávy z města (FiveM)",
  chat: "pokec moderátorů",
};

// ───────────────────────── skladba ─────────────────────────

export type TrackLineInfo = {
  artist: string;
  title: string;
  durationSec?: number | null;
  bpm?: number | null;
  bpmConf?: number | null;
  key?: { pc: number; minor: boolean; conf?: number } | null;
  energy?: number | null;
  source?: "request" | "rotation" | "queued" | string;
  requestedBy?: string | null;
  /** Navázání uprostřed skladby po restartu. */
  resumedAtSec?: number | null;
};

/** „▶ Interpret — Název (3:45)“ + detail „124 BPM · Am · energie 4 · přání od Jana“. */
export function trackLine(i: TrackLineInfo): { text: string; detail: string } {
  const dur = formatDuration(i.durationSec);
  const tag =
    i.source === "request"
      ? c.magenta(` PŘÁNÍ${i.requestedBy ? ` od ${trunc(i.requestedBy, 24)}` : ""}`)
      : i.source && i.source !== "rotation"
        ? c.cyan(" ZAŘAZENO")
        : "";
  const text = `${c.bold(trunc(i.artist, 60))} — ${trunc(i.title, 80)}${dur ? ` (${dur})` : ""}${tag}`;
  const parts: string[] = [];
  if (i.bpm) parts.push(`${i.bpmConf != null && i.bpmConf < 1.3 ? "~" : ""}${Math.round(i.bpm)} BPM`);
  const k = keyName(i.key);
  if (k) parts.push(k);
  if (i.energy != null && Number.isFinite(i.energy)) parts.push(`energie ${Number.isInteger(i.energy) ? i.energy : dec(i.energy)}`);
  if (i.resumedAtSec && i.resumedAtSec > 5) parts.push(`navázáno od ${formatDuration(i.resumedAtSec)}`);
  if (!parts.length) parts.push("bez analýzy");
  return { text, detail: parts.join(" · ") };
}

/** „další: Interpret — Název · přechod: na beat 124 BPM“. */
export function nextLine(i: { artist: string; title: string; how: string; source?: string }): { text: string; detail: string } {
  const tag = i.source === "request" ? c.magenta(" PŘÁNÍ") : "";
  return {
    text: `${c.dim("další:")} ${trunc(i.artist, 50)} — ${trunc(i.title, 70)}${tag}`,
    detail: `přechod: ${i.how}`,
  };
}

// ───────────────────────── přechod ─────────────────────────

export type TransitionInfo = {
  kind: string;
  overlapSec: number;
  bpm?: number | null;
  /** bass-swap, sweep, echo-out … */
  effects: string[];
  /** Úprava tempa příchozí skladby v % (+2,1 = zrychlena). */
  tempoPct?: number | null;
  /** Proč je přechod takový (nesoulad tónin, hlas přes přechod …). */
  reasons: string[];
};

const KIND_LABEL: Record<string, string> = {
  beat: "na beat",
  "natural-fade": "dozvuk skladby",
  "hard-end": "ostrý konec",
  blend: "prolnutí",
  fixed: "pevný crossfade",
  cut: "střih",
  filler: "po záložním jingle",
};

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}

export function tempoPctText(pct: number): string {
  return `atempo ${pct >= 0 ? "+" : "−"}${dec(Math.abs(pct))} %`;
}

/** „přechod na beat 124 BPM · 8,0 s · bass-swap, atempo +2,1 % · důvod: …“ */
export function transitionText(i: TransitionInfo): string {
  const parts = [`${c.cyan("přechod")} ${kindLabel(i.kind)}${i.bpm ? ` ${Math.round(i.bpm)} BPM` : ""}`, `${dec(i.overlapSec)} s`];
  const fx = [...i.effects];
  if (i.tempoPct != null && Math.abs(i.tempoPct) >= 0.05) fx.push(tempoPctText(i.tempoPct));
  if (fx.length) parts.push(fx.join(", "));
  else parts.push(c.dim("bez efektů"));
  if (i.reasons.length) parts.push(`důvod: ${i.reasons.join(", ")}`);
  return parts.join(" · ");
}

// ───────────────────────── AI vstup ─────────────────────────

export type SegmentInfo = {
  /** voice = namluveno | draft = jen text, čeká na schválení | approved = schválený text namluven */
  mode: "voice" | "draft" | "approved";
  hosts: string[];
  focus: string;
  model?: string | null;
  /** Jak dlouho se text psal (ms). */
  writeMs?: number | null;
  chars: number;
  /** Počet replik u rozhovoru (u sólo vstupu se neuvádí). */
  replies?: number;
  /** Cena v kreditech ElevenLabs (je-li známa). */
  cost?: number | null;
  attempts?: number;
  /** Co kontrola textu vytkla (zkráceně). */
  issues?: string[];
  /** Přepnutí modelu při chybě: „model: důvod“. */
  switched?: string[];
  text: string;
};

/** Hlavní řádek s kontextem + zkrácený text na dalším řádku. */
export function segmentLines(i: SegmentInfo): { text: string; detail: string; quote: string } {
  const who = i.hosts.length ? i.hosts.join(" & ") : "moderátor";
  const head = i.mode === "draft" ? "AI návrh vstupu" : i.mode === "approved" ? "AI vstup (schválený)" : "AI vstup";
  const text = `${c.cyan(head)}: ${c.bold(who)} · téma ${FOCUS_LABEL[i.focus] ?? i.focus}`;
  const parts: string[] = [];
  if (i.model) parts.push(`text ${i.model}${i.writeMs != null ? ` (${dec(i.writeMs / 1000)} s)` : ""}`);
  if (i.replies && i.replies > 1) parts.push(`${i.replies} replik${i.replies <= 4 ? "y" : ""}`);
  parts.push(`${i.chars} zn.`);
  if (i.cost != null) parts.push(`${num(i.cost)} kr.`);
  else if (i.mode === "draft") parts.push("hlas až po schválení");
  if ((i.attempts ?? 1) > 1 || i.issues?.length) {
    const why = i.issues?.length ? ` — ${trunc([...new Set(i.issues)].slice(0, 3).join("; "), 90)}` : "";
    parts.push(`${i.attempts ?? 1}. pokus${why}`);
  }
  if (i.switched?.length) parts.push(`přepnutí modelu: ${trunc(i.switched.join(" | "), 100)}`);
  return { text, detail: parts.join(" · "), quote: `↳ „${trunc(i.text, 110)}“` };
}

/** Chyba při tvorbě vstupu: příčina + co se stalo. */
export function segmentErrorLine(i: { stage: string; message: string; hosts?: string[]; focus?: string }): { text: string; detail: string } {
  const m = i.message;
  let cause = trunc(m, 160);
  if (/ElevenLabs chyba (401|402|429)|quota|credits|kredit/i.test(m))
    cause = `ElevenLabs odmítl hlas — nejspíš došly kredity nebo limit (${trunc(m, 90)})`;
  else if (/(NVIDIA )?[Mm]odely selhaly|Model nevrátil|Vstup se nepovedl/i.test(m)) cause = `textový model — ${trunc(m, 150)}`;
  const text = `${c.boldRed("AI VSTUP SELHAL")}${c.red(` při ${i.stage}`)}: ${c.red(cause)}`;
  const ctx = [i.hosts?.length ? i.hosts.join(" & ") : null, i.focus ? `téma ${FOCUS_LABEL[i.focus] ?? i.focus}` : null]
    .filter(Boolean)
    .join(" · ");
  return { text, detail: `${ctx ? `${ctx} · ` : ""}přeskočeno, hraje dál hudba` };
}

// ───────────────────────── posluchači ─────────────────────────

export function listenersLine(prev: number, now: number, peakToday: number): { text: string; detail: string } {
  const arrow = now > prev ? c.green(`+${now - prev}`) : c.yellow(`−${prev - now}`);
  return {
    text: `Posluchači ${prev} → ${c.bold(String(now))} (${arrow})`,
    detail: `špička dne ${peakToday}`,
  };
}

export function listenerRecordLine(now: number): { text: string; detail: string } {
  return { text: c.boldYellow(`NOVÝ REKORD DNE: ${now} posluchačů`), detail: "" };
}

// ───────────────────────── zdraví ─────────────────────────

export type HealthInfo = {
  startedAt: number;
  now: number;
  listeners: number;
  peakToday: number;
  queue: number;
  rssMb: number;
  underruns: number;
  windowMin: number;
  nowPlaying?: string | null;
  ai?: {
    enabled: boolean;
    textModel: string | null;
    creditsRemaining: number | null;
    creditsTotal: number | null;
    inputsLeftToday: number | null;
    inputsToday: number;
    lastError?: string | null;
  } | null;
  backup?: { enabled: boolean; name: string | null; bytes: number | null; at: number | null } | null;
};

export function healthLines(i: HealthInfo): { text: string; detail: string; more: string | null } {
  const up = humanSpan(i.now - i.startedAt);
  const underrun = i.underruns > 0 ? c.yellow(`podtečení ${i.underruns}× za ${i.windowMin} min`) : "podtečení 0";
  const mem = i.rssMb >= 1500 ? c.yellow(`paměť ${num(i.rssMb)} MB`) : `paměť ${num(i.rssMb)} MB`;
  const text = `${c.bold("Zdraví")}: běží ${up} · posluchači ${i.listeners} (špička dne ${i.peakToday}) · fronta ${i.queue} · ${mem} · ${underrun}`;
  const bits: string[] = [];
  const a = i.ai;
  if (a) {
    if (!a.enabled) bits.push("AI moderátor vypnutý");
    else {
      bits.push(`AI text ${a.textModel ?? "—"}`);
      if (a.creditsRemaining != null)
        bits.push(`ElevenLabs zbývá ${num(a.creditsRemaining)}${a.creditsTotal ? ` z ${num(a.creditsTotal)}` : ""} kr.`);
      else bits.push("ElevenLabs kredity neznámé");
      bits.push(`dnes ${a.inputsToday} vstupů` + (a.inputsLeftToday != null ? `, na zbytek dne vyjde ~${a.inputsLeftToday}` : ""));
      if (a.lastError) bits.push(c.yellow(`poslední chyba: ${trunc(a.lastError, 70)}`));
    }
  }
  const b = i.backup;
  if (b) {
    if (!b.enabled) bits.push("zálohy vypnuté");
    else if (b.at)
      bits.push(
        `záloha ${new Date(b.at).toLocaleString("cs-CZ", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit", timeZone: getStationTimeZone() })}` +
          (b.bytes != null ? ` (${dec(b.bytes / 1024 / 1024)} MB)` : ""),
      );
    else bits.push("záloha zatím žádná");
  }
  return { text, detail: i.nowPlaying ? `hraje: ${trunc(i.nowPlaying, 60)}` : "", more: bits.length ? bits.join(" · ") : null };
}

// ───────────────────────── start ─────────────────────────

export type StartupInfo = {
  station: string;
  version: string | null;
  nodeVersion: string;
  startedAt: Date;
  library: {
    total: number;
    tempo: number;
    energy: number;
    key: number;
    health: number;
    healthBlocked: number;
    fromSnapshot: boolean;
  };
  streams: { format: string; kbps: number }[];
  features: {
    beatMix: boolean;
    bassSwap: boolean;
    tempoSync: boolean;
    octave: boolean;
    tailSweep: boolean;
    tailEcho: boolean;
    speechXfade: boolean;
    flow: boolean;
    flowEnergyBlocks: boolean;
    flowWaves: boolean;
    flowStyle: boolean;
    flowAudioEnergy: boolean;
    watchdog: boolean;
    snapshot: boolean;
    backup: { enabled: boolean; hour: number; keep: number };
    trackHealth: boolean;
    healthBlock: boolean;
    statusMin: number;
  };
  ai: {
    enabled: boolean;
    textProvider: string | null;
    textModel: string | null;
    textKey: boolean;
    voiceKey: boolean;
    voiceModel: string | null;
    hosts: number;
  };
  shift: { now: string[]; next: { at: string; names: string[] } | null };
  queue: number;
  requests: number;
};

const RULE = "═".repeat(72);
const THIN = "─".repeat(72);

function row(label: string, value: string): string {
  return ` ${c.bold(label.padEnd(9))} ${value}`;
}

/** Startovní „okno“ — blok řádků s oddělovači. */
export function startupBlock(i: StartupInfo): string[] {
  const f = i.features;
  const L = i.library;
  const lib = (n: number) => (L.total ? `${num(n)}/${num(L.total)}` : "0");
  const when = i.startedAt.toLocaleString("cs-CZ", { day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: getStationTimeZone() });
  const lines: string[] = [];
  lines.push(c.cyan(RULE));
  lines.push(
    ` 📻  ${c.bold(i.station.toUpperCase())}${i.version ? c.dim(`  ·  verze ${i.version}`) : ""}${c.dim(`  ·  Node ${i.nodeVersion}  ·  start ${when}`)}`,
  );
  lines.push(c.dim(THIN));
  lines.push(
    row(
      "Knihovna",
      `${num(L.total)} skladeb${L.fromSnapshot ? c.yellow("  (ze záchranného snapshotu!)") : ""} · tempo ${lib(L.tempo)} · energie ${lib(L.energy)} · tónina ${lib(L.key)} · zdraví ${lib(L.health)}` +
        (L.healthBlocked ? c.yellow(` (${L.healthBlocked} vyřazeno z rotace)`) : ""),
    ),
  );
  lines.push(
    row("Stream", i.streams.length ? i.streams.map((s) => `${s.format.toUpperCase()} ${s.kbps} kbps`).join(" · ") : c.yellow("žádný výstup")),
  );
  lines.push(
    row(
      "Mix",
      `beat mix ${onOff(f.beatMix)} · bass-swap ${onOff(f.bassSwap)} · tempo sync ${onOff(f.tempoSync)} · oktávy ${onOff(f.octave)} · tail-fx sweep ${onOff(f.tailSweep)}/echo ${onOff(f.tailEcho)} · hlas přes přechod ${onOff(f.speechXfade)}`,
    ),
  );
  lines.push(
    row(
      "Tok",
      f.flow
        ? `flow ${onOff(true)} · okna energie ${onOff(f.flowEnergyBlocks)} · vlny ${onOff(f.flowWaves)} · styl ${onOff(f.flowStyle)} · energie ze zvuku ${onOff(f.flowAudioEnergy)}`
        : `flow ${onOff(false)} (RADIO_FLOW=0 — čistá rotace)`,
    ),
  );
  const a = i.ai;
  lines.push(
    row(
      "AI",
      a.enabled
        ? `moderátor ${onOff(true)} · text ${a.textModel ?? c.yellow("žádný")}${a.textProvider ? c.dim(` (${a.textProvider})`) : ""} · klíč textu ${needed(a.textKey)} · klíč hlasu ${needed(a.voiceKey)}${a.voiceModel ? c.dim(` (${a.voiceModel})`) : ""} · moderátorů ${a.hosts}`
        : `moderátor ${onOff(false)} (hraje jen hudba)`,
    ),
  );
  lines.push(
    row(
      "Provoz",
      `hlídač ${onOff(f.watchdog)} · záchranná fronta ${onOff(f.snapshot)} · zálohy ${
        f.backup.enabled ? `${c.green("ANO")} (denně po ${String(f.backup.hour).padStart(2, "0")}:00, držím ${f.backup.keep})` : onOff(false)
      } · kontrola zdraví ${onOff(f.trackHealth)}${f.trackHealth ? c.dim(f.healthBlock ? " (vážné vyřadí z rotace)" : " (jen hlásí)") : ""} · zdraví v logu ${
        f.statusMin > 0 ? `po ${f.statusMin} min` : "vypnuto"
      }`,
    ),
  );
  lines.push(
    row(
      "Směna",
      `${i.shift.now.length ? c.bold(i.shift.now.join(" & ")) : c.dim("nikdo (hraje jen hudba)")}` +
        (i.shift.next ? ` · další změna ${i.shift.next.at} → ${i.shift.next.names.length ? i.shift.next.names.join(" & ") : "jen hudba"}` : ""),
    ),
  );
  lines.push(row("Fronta", `${i.queue} skladeb v rotaci · ${i.requests} přání`));
  lines.push(c.cyan(RULE));
  return lines;
}
