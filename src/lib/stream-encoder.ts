import { spawn, type ChildProcess } from "node:child_process";
import { getStreamBitrate } from "@/lib/ffmpeg";
import { CHANNELS, SAMPLE_RATE } from "@/lib/pcm-deck";
import { encoderRestartDelayMs } from "@/lib/resilience";

const BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

/** Délka MPEG Layer III rámce začínajícího na `i`, nebo 0 když tam rámec není. */
function mp3FrameLength(b: Buffer, i: number): number {
  if (i + 4 > b.length) return 0;
  if (b[i] !== 0xff || (b[i + 1]! & 0xe0) !== 0xe0) return 0;
  const version = (b[i + 1]! >> 3) & 0x03;
  const layer = (b[i + 1]! >> 1) & 0x03;
  if (version === 1 || layer !== 1) return 0;
  const brIdx = b[i + 2]! >> 4;
  const srIdx = (b[i + 2]! >> 2) & 0x03;
  const pad = (b[i + 2]! >> 1) & 0x01;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return 0;
  const sr = SAMPLE_RATES[version]![srIdx]!;
  if (version === 3) return Math.floor((144 * BITRATES_V1[brIdx]! * 1000) / sr) + pad;
  return Math.floor((72 * BITRATES_V2[brIdx]! * 1000) / sr) + pad;
}

/** Délka AAC ADTS rámce začínajícího na `i`, nebo 0. */
function adtsFrameLength(b: Buffer, i: number): number {
  if (i + 7 > b.length) return 0;
  if (b[i] !== 0xff || (b[i + 1]! & 0xf6) !== 0xf0) return 0;
  const len = ((b[i + 3]! & 0x03) << 11) | (b[i + 4]! << 3) | (b[i + 5]! >> 5);
  return len >= 7 ? len : 0;
}

/** ~30 s PCM (44,1 kHz stereo s16) čekajícího na enkodér = enkodér visí. */
const MAX_PENDING_PCM_BYTES = SAMPLE_RATE * CHANNELS * 2 * 30;

/** mp3 = plná kvalita, aac = střední, aac-lo = úsporná pro slabý signál. */
export type StreamFormat = "mp3" | "aac" | "aac-lo" | "aac-hi";

/** Skládá výstup enkodéru do celých rámců (posluchač se tak vždy chytí na hranici). */
class FrameSplitter {
  constructor(private readonly frameLength: (b: Buffer, i: number) => number) {}

  private rest: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer | null {
    const data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    let i = 0;
    let start = -1;
    let end = 0;

    while (i + 4 <= data.length) {
      const len = this.frameLength(data, i);
      if (len === 0) {
        i += 1;
        continue;
      }
      if (i + len > data.length) break;
      if (start < 0) start = i;
      // Mezera mezi rámci (garbage) — vezmeme jen souvislý blok.
      if (i !== end && end > 0) break;
      i += len;
      end = i;
    }

    if (start < 0) {
      this.rest = Buffer.from(data.subarray(Math.max(0, data.length - 4096)));
      return null;
    }
    this.rest = Buffer.from(data.subarray(end));
    return data.subarray(start, end);
  }

  reset(): void {
    this.rest = Buffer.alloc(0);
  }
}

export function getAacBitrateKbps(): number {
  const raw = Number(process.env.RADIO_AAC_BITRATE ?? 96);
  if (!Number.isFinite(raw) || raw <= 0) return 96;
  return Math.min(Math.max(Math.floor(raw), 32), 256);
}

/** Vysoká kvalita AAC (výchozí 160 kbps) — zní jako MP3 256 za víc než polovinu dat. */
export function getAacHiBitrateKbps(): number {
  const raw = Number(process.env.RADIO_AAC_HI_BITRATE ?? 160);
  if (!Number.isFinite(raw) || raw <= 0) return 160;
  return Math.min(Math.max(Math.floor(raw), 112), 256);
}

export function isAacHiEnabled(): boolean {
  return isAacEnabled() && process.env.RADIO_AAC_HI !== "0";
}

export function isAacEnabled(): boolean {
  return process.env.RADIO_AAC !== "0";
}

/** Úsporná kvalita pro slabý signál (výchozí 64 kbps — pod tím nativní AAC zní vodnatě). */
export function getAacLowBitrateKbps(): number {
  const raw = Number(process.env.RADIO_AAC_LOW_BITRATE ?? 64);
  if (!Number.isFinite(raw) || raw <= 0) return 64;
  return Math.min(Math.max(Math.floor(raw), 24), 96);
}

export function isAacLowEnabled(): boolean {
  return isAacEnabled() && process.env.RADIO_AAC_LOW !== "0";
}

/** Líné enkodéry: AAC kvality běží jen když je někdo poslouchá (MP3 vždy). RADIO_LAZY_ENCODERS=0 vypne. */
export function isLazyEncodersEnabled(): boolean {
  return process.env.RADIO_LAZY_ENCODERS !== "0";
}

/** Za jak dlouho bez posluchače se líný enkodér zastaví (ms). RADIO_LAZY_ENCODER_IDLE_SEC, výchozí 300 s. */
export function getLazyEncoderIdleMs(): number {
  const raw = Number(process.env.RADIO_LAZY_ENCODER_IDLE_SEC ?? 300);
  const sec = Number.isFinite(raw) && raw >= 0 ? raw : 300;
  // Minimum 5 s — přepnutí kvality (odpojit + připojit) nesmí enkodér zbytečně restartovat.
  return Math.max(5, Math.floor(sec)) * 1000;
}

export function formatBitrateKbps(format: StreamFormat): number {
  return format === "aac"
    ? getAacBitrateKbps()
    : format === "aac-lo"
      ? getAacLowBitrateKbps()
      : format === "aac-hi"
        ? getAacHiBitrateKbps()
        : Math.floor(getStreamBitrate() / 1000);
}

/**
 * Jeden trvalý enkodér na celé vysílání: PCM z mixeru → MP3/AAC → posluchači.
 * Žádné přepínání procesů mezi skladbami = žádné mezery, cvaknutí ani skoky bitrate.
 */
export class StreamEncoder {
  private proc: ChildProcess | null = null;
  private splitter: FrameSplitter;
  private stopped = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  /** Poslední prodleva restartu po pádu (backoff při opakovaných rychlých pádech). */
  private restartDelayMs = 0;

  constructor(
    private readonly ffmpegPath: string,
    private readonly onFrames: (frames: Buffer) => void,
    readonly format: StreamFormat = "mp3",
  ) {
    this.splitter = new FrameSplitter(
      format === "mp3" ? mp3FrameLength : adtsFrameLength,
    );
  }

  get bitrateKbps(): number {
    return formatBitrateKbps(this.format);
  }

  start(): void {
    this.stopped = false;
    this.spawnEncoder();
  }

  private spawnEncoder(): void {
    const kbps = this.bitrateKbps;
    const proc = spawn(
      this.ffmpegPath,
      [
        "-hide_banner", "-nostats", "-loglevel", "error",
        "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", String(CHANNELS),
        "-i", "pipe:0",
        "-af", "alimiter=limit=0.97:attack=4:release=60:level=0",
        ...(this.format !== "mp3"
          ? ["-c:a", "aac", "-b:a", `${kbps}k`, "-ar", String(SAMPLE_RATE), "-f", "adts"]
          : [
              "-c:a", "libmp3lame",
              "-b:a", `${kbps}k`,
              "-ar", String(SAMPLE_RATE),
              "-f", "mp3",
              "-id3v2_version", "0",
              "-write_xing", "0",
            ]),
        "-flush_packets", "1",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    this.proc = proc;
    const spawnedAt = Date.now();
    this.splitter.reset();

    let stderr = "";
    proc.stderr?.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-2000);
    });
    proc.stdout?.on("data", (chunk: Buffer) => {
      // Po stop() (nebo po náhradě procesu) dobíhající rámce zahodit — nesmí se mísit s novým enkodérem.
      if (this.stopped || this.proc !== proc) return;
      const frames = this.splitter.push(chunk);
      if (frames?.length) this.onFrames(frames);
    });
    proc.stdin?.on("error", () => {
      // EPIPE při restartu — řeší se v "close"
    });
    proc.on("close", (code) => {
      const current = this.proc === proc;
      if (current) this.proc = null;
      // Zastavený nebo už nahrazený proces se znovu nespouští.
      if (this.stopped || !current) return;
      // Po stabilním běhu hned (0,5 s jako dřív); opakované rychlé pády s backoffem do 10 s.
      this.restartDelayMs = encoderRestartDelayMs(this.restartDelayMs, Date.now() - spawnedAt);
      console.error(
        `[encoder] ${this.format.toUpperCase()} enkodér spadl (kód ${code}) — restartuji za ${(this.restartDelayMs / 1000).toFixed(1)} s. ${stderr.trim().slice(-300)}`,
      );
      if (this.restartTimer) clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.stopped) this.spawnEncoder();
      }, this.restartDelayMs);
    });
    proc.on("error", (err) => {
      console.error("[encoder] Nelze spustit ffmpeg:", err.message);
    });
  }

  write(pcm: Int16Array): void {
    const proc = this.proc;
    const stdin = proc?.stdin;
    if (!proc || !stdin || stdin.destroyed) return;
    // Zaseknutý enkodér (běží, ale nečte stdin) — bez limitu by fronta PCM rostla
    // donekonečna (~10 MB/min). Po ~30 s zpoždění ho zabít; "close" ho nahodí znovu.
    if (stdin.writableLength > MAX_PENDING_PCM_BYTES) {
      if (!proc.killed) {
        console.error(
          `[encoder] ${this.format.toUpperCase()} enkodér nečte vstup (${Math.round(stdin.writableLength / 1024)} KB ve frontě) — restartuji.`,
        );
        proc.kill("SIGKILL");
      }
      return;
    }
    stdin.write(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  }

  stop(): void {
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      proc.stdin?.end();
      // Pojistka, kdyby enkodér po zavření vstupu neskončil — časovač nesmí držet proces naživu.
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }, 1000);
      killTimer.unref?.();
    }
  }
}
