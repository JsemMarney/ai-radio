import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { probeDuration } from "@/lib/ffmpeg";
import { getDataDir } from "@/lib/library";
import { UUID_RE } from "./ids";

const execFileAsync = promisify(execFile);

/** Hlasovky posluchačů k přáním — krátké nahrávky z prohlížeče. */
export const VOICE_MAX_SEC = 30;
const VOICE_MAX_BYTES = 3 * 1024 * 1024;
const VOICE_KEEP_DAYS = 7;
/** Nezpracovaný upload / čerstvá hlasovka mimo seznam — do té doby se nemaže (může se zrovna ukládat). */
const UPLOAD_STALE_MS = 10 * 60_000;
/** Značka „tohle je hlasovka posluchače“ (ne AI vstup) — úklid smí mazat jen ty mimo seznam. */
const LISTENER_MARK = ".listener";

/** Chyba hlasovky s HTTP stavem pro odpověď (400 špatný soubor, 429 přetížené, 503 plná složka). */
export class VoiceNoteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 429 | 503 = 400,
  ) {
    super(message);
  }
}

function voiceDir(): string {
  return path.join(getDataDir(), "_voice");
}

/** Strop velikosti složky _voice (RADIO_VOICE_MAX_MB, výchozí 300 MB). */
function voiceMaxBytes(): number {
  const raw = Number(process.env.RADIO_VOICE_MAX_MB ?? 300);
  return (Number.isFinite(raw) && raw > 0 ? raw : 300) * 1024 * 1024;
}

export function voiceNotePath(id: string): string | null {
  if (!UUID_RE.test(id)) return null;
  const file = path.join(voiceDir(), `${id}.mp3`);
  return existsSync(file) ? file : null;
}

/** Smaže hlasovku (a její značku) — např. se smazaným vzkazem. */
export async function removeVoiceNote(id: string): Promise<void> {
  if (!UUID_RE.test(id)) return;
  await unlink(path.join(voiceDir(), `${id}.mp3`)).catch(() => {});
  await unlink(path.join(voiceDir(), `${id}${LISTENER_MARK}`)).catch(() => {});
}

// ───────── semafor ffmpeg (max. 2 souběžně, fronta max. 6) ─────────

const MAX_ACTIVE = 2;
const MAX_WAITING = 6;
let active = 0;
const waiting: (() => void)[] = [];

async function acquire(): Promise<void> {
  if (active < MAX_ACTIVE) {
    active++;
    return;
  }
  if (waiting.length >= MAX_WAITING) {
    throw new VoiceNoteError("Teď se zpracovává moc hlasovek, zkus to za chvíli.", 429);
  }
  // Uvolněný slot se předá rovnou čekajícímu (active se nemění).
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else active--;
}

// ───────── velikost složky ─────────

/** Cache velikosti podle složky (web obsluhuje víc stanic — každá má vlastní _voice). */
let sizeCache: { at: number; bytes: number; dir: string } | null = null;

async function voiceDirBytes(): Promise<number> {
  const dir = voiceDir();
  if (sizeCache && sizeCache.dir === dir && Date.now() - sizeCache.at < 15_000) return sizeCache.bytes;
  let bytes = 0;
  if (existsSync(dir)) {
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const st = await stat(path.join(dir, name)).catch(() => null);
      if (st?.isFile()) bytes += st.size;
    }
  }
  sizeCache = { at: Date.now(), bytes, dir };
  return bytes;
}

/** Složka hlasovek je nad stropem → nové hlasovky posluchačů se odmítají (503). */
export async function isVoiceDirFull(): Promise<boolean> {
  return (await voiceDirBytes()) >= voiceMaxBytes();
}

// ───────── kontrola formátu ─────────

/** Magické bajty povolených formátů (webm/ogg/mp4/m4a/wav/mp3/flac/aac) — jinak se ffmpeg ani nespustí. */
export function sniffAudio(b: Buffer): boolean {
  if (b.length < 12) return false;
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return true; // webm / EBML
  if (b.toString("latin1", 0, 4) === "OggS") return true;
  if (b.toString("latin1", 4, 8) === "ftyp") return true; // mp4 / m4a / mov
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WAVE") return true;
  if (b.toString("latin1", 0, 3) === "ID3") return true; // mp3 s tagem
  if (b.toString("latin1", 0, 4) === "fLaC") return true;
  if (b[0] === 0xff && (b[1] === 0xf1 || b[1] === 0xf9)) return true; // AAC ADTS
  if (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) return true; // mp3 rámec
  return false;
}

/**
 * Uloží hlasovku: dekóduje base64 (webm/ogg/mp4 z MediaRecorderu), převede
 * na MP3 mono se srovnanou hlasitostí a ořízne na max. délku.
 */
function aiVoiceLufs(): number {
  const music = Number(process.env.RADIO_TARGET_LUFS ?? -16);
  const offset = Number(process.env.AI_DJ_VOICE_OFFSET_DB ?? 1);
  const v = (Number.isFinite(music) ? music : -16) + (Number.isFinite(offset) ? offset : 1);
  return Math.min(-9, Math.max(-24, v));
}

export async function saveVoiceNote(
  id: string,
  base64: unknown,
  ffmpegPath: string,
  /** listener: hlasovka posluchače (výchozí, když nejde o AI hlas) — semafor, strop složky, značka. */
  opts: { tightenPauses?: boolean; aiVoice?: boolean; listener?: boolean } = {},
): Promise<{ durationSec: number }> {
  const listener = opts.listener ?? !opts.aiVoice;
  if (!UUID_RE.test(id) || typeof base64 !== "string" || !base64) {
    throw new VoiceNoteError("Hlasovka chybí.");
  }
  // Délku kontrolovat už na textu — obří řetězec by se jinak celý dekódoval do paměti.
  if (base64.length > Math.ceil(VOICE_MAX_BYTES / 3) * 4 + 1024) {
    throw new VoiceNoteError("Hlasovka je moc velká (max. 30 s).");
  }
  const data = Buffer.from(base64, "base64");
  if (data.length < 1000) throw new VoiceNoteError("Hlasovka je prázdná.");
  if (data.length > VOICE_MAX_BYTES) throw new VoiceNoteError("Hlasovka je moc velká (max. 30 s).");
  if (listener) {
    if (!sniffAudio(data)) throw new VoiceNoteError("Tenhle formát hlasovky neznám.");
    if (await isVoiceDirFull()) {
      throw new VoiceNoteError("Hlasovky teď nejde přijmout, zkus to později.", 503);
    }
    await acquire();
  }
  try {
    return await transcode(id, data, ffmpegPath, opts, listener);
  } finally {
    if (listener) release();
  }
}

async function transcode(
  id: string,
  data: Buffer,
  ffmpegPath: string,
  opts: { tightenPauses?: boolean; aiVoice?: boolean },
  listener: boolean,
): Promise<{ durationSec: number }> {
  await mkdir(voiceDir(), { recursive: true });
  const raw = path.join(voiceDir(), `${id}.upload`);
  const out = path.join(voiceDir(), `${id}.mp3`);
  await writeFile(raw, data);
  try {
    await execFileAsync(
      ffmpegPath,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        // Jen lokální soubor a jen audio kontejnery — žádné síťové protokoly / playlisty v uploadu.
        "-protocol_whitelist", "file",
        "-format_whitelist", "matroska,webm,ogg,mov,mp4,m4a,wav,mp3,aac,flac",
        "-i", raw,
        "-t", String(VOICE_MAX_SEC + 1),
        "-vn",
        "-af",
        // AI rozhovor: ticho na začátku pryč a dlouhé pauzy mezi replikami zkrácené na ~0,12 s.
        (opts.tightenPauses
          ? "silenceremove=start_periods=1:start_threshold=-45dB:stop_periods=-1:stop_duration=0.25:stop_threshold=-45dB:stop_silence=0.12,"
          : "") +
          // AI hlas: komprese srovná tiché a hlasité repliky, cíl o 1 dB nad hudbou (RADIO_TARGET_LUFS),
          // ať je přes ztlumenou hudbu dobře slyšet, ale nekřičí.
          (opts.aiVoice
            ? `highpass=f=80,acompressor=threshold=-22dB:ratio=3:attack=5:release=120:makeup=2,loudnorm=I=${aiVoiceLufs()}:TP=-1.5:LRA=6`
            : "highpass=f=80,loudnorm=I=-16:TP=-1.5"),
        "-ac", "1",
        "-ar", "44100",
        "-c:a", "libmp3lame",
        "-b:a", "96k",
        out,
      ],
      { timeout: 60_000 },
    );
  } catch {
    await unlink(out).catch(() => {});
    throw new VoiceNoteError("Hlasovku se nepodařilo zpracovat.");
  } finally {
    await unlink(raw).catch(() => {});
  }

  const durationSec = (await probeDuration(out)) ?? 0;
  if (durationSec < 0.5) {
    await unlink(out).catch(() => {});
    throw new VoiceNoteError("Hlasovka je prázdná.");
  }
  if (listener) await writeFile(path.join(voiceDir(), `${id}${LISTENER_MARK}`), "").catch(() => {});
  sizeCache = null;
  return { durationSec: Math.min(durationSec, VOICE_MAX_SEC) };
}

/**
 * Úklid složky _voice (volá engine každou hodinu):
 *  - vše starší než 7 dní,
 *  - nezpracované `.upload` starší než 10 min,
 *  - hlasovky posluchačů, jejichž vzkaz / přání už v seznamu není (`keepIds`),
 *  - nad stropem RADIO_VOICE_MAX_MB nejstarší soubory, dokud se pod něj nevejde.
 */
export async function cleanupVoiceNotes(keepIds?: Set<string>): Promise<void> {
  const dir = voiceDir();
  if (!existsSync(dir)) return;
  const now = Date.now();
  const cutoff = now - VOICE_KEEP_DAYS * 24 * 3600 * 1000;
  const files: { file: string; name: string; mtime: number; size: number }[] = [];
  for (const name of await readdir(dir)) {
    const file = path.join(dir, name);
    const st = await stat(file).catch(() => null);
    if (st?.isFile()) files.push({ file, name, mtime: st.mtimeMs, size: st.size });
  }
  const names = new Set(files.map((f) => f.name));
  const removed = new Set<string>();
  const drop = async (f: { file: string; name: string }) => {
    if (removed.has(f.name)) return;
    removed.add(f.name);
    await unlink(f.file).catch(() => {});
  };
  for (const f of files) {
    const age = now - f.mtime;
    if (f.mtime < cutoff) await drop(f);
    else if (f.name.endsWith(".upload") && age > UPLOAD_STALE_MS) await drop(f);
    else if (keepIds && f.name.endsWith(LISTENER_MARK) && age > UPLOAD_STALE_MS) {
      // Hlasovka posluchače mimo seznam vzkazů / přání → pryč i se značkou.
      const id = f.name.slice(0, -LISTENER_MARK.length);
      if (!keepIds.has(id)) {
        await drop(f);
        const mp3 = `${id}.mp3`;
        if (names.has(mp3)) await drop({ file: path.join(dir, mp3), name: mp3 });
      }
    }
  }
  // Nad stropem: mazat od nejstarších.
  const max = voiceMaxBytes();
  let total = files.filter((f) => !removed.has(f.name)).reduce((s, f) => s + f.size, 0);
  if (total > max) {
    for (const f of [...files].sort((a, b) => a.mtime - b.mtime)) {
      if (total <= max) break;
      if (removed.has(f.name)) continue;
      await drop(f);
      total -= f.size;
    }
  }
  sizeCache = null;
}

/** Výsledek čtení těla požadavku s limitem velikosti i času. */
export type CappedBody = { ok: true; text: string } | { ok: false; reason: "too-large" | "timeout" };

/**
 * Přečte tělo nejvýš do `max` bajtů a nejdéle `timeoutMs` (výchozí 15 s) —
 * pomalý klient (slowloris) nesmí držet spojení ani paměť donekonečna.
 */
export async function readBodyLimited(
  request: Request,
  max: number,
  timeoutMs = 15_000,
): Promise<CappedBody> {
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, timeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return { ok: false, reason: "timeout" };
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too-large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: timedOut ? "timeout" : "too-large" };
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}
