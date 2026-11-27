import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const FFMPEG_CANDIDATES = [
  process.env.FFMPEG_PATH,
  "ffmpeg",
  path.join(process.env.USERPROFILE ?? "", "scoop", "shims", "ffmpeg.exe"),
  path.join(
    process.env.LOCALAPPDATA ?? "",
    "Microsoft",
    "WinGet",
    "Links",
    "ffmpeg.exe",
  ),
  "C:\\ffmpeg\\bin\\ffmpeg.exe",
  path.join(
    process.env.LOCALAPPDATA ?? "",
    "Programs",
    "ffmpeg",
    "bin",
    "ffmpeg.exe",
  ),
  path.join(
    process.env.HOME ?? "",
    "Library/Python/3.9/lib/python/site-packages/imageio_ffmpeg/binaries/ffmpeg-macos-aarch64-v7.1",
  ),
  "/opt/homebrew/bin/ffmpeg",
  "/usr/local/bin/ffmpeg",
].filter(Boolean) as string[];

/** Cachuje se jen nalezená cesta; neúspěch jen na FFMPEG_FAIL_TTL_MS (přetížený stroj ≠ chybějící ffmpeg). */
let cachedFfmpeg: string | null = null;
let ffmpegFailedAt = 0;
let ffmpegResolving: Promise<string | null> | null = null;

const FFMPEG_PROBE_TIMEOUT_MS = 10_000;
const FFMPEG_FAIL_TTL_MS = 30_000;

function isFileCandidate(candidate: string): boolean {
  return (
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate.toLowerCase().endsWith(".exe")
  );
}

async function probeFfmpeg(candidate: string): Promise<boolean> {
  try {
    await execFileAsync(candidate, ["-version"], {
      timeout: FFMPEG_PROBE_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

async function resolveFfmpegFromPath(): Promise<string | null> {
  if (process.platform !== "win32") return null;
  try {
    const { stdout } = await execFileAsync(
      "where.exe",
      ["ffmpeg"],
      { timeout: 2_000 },
    );
    const first = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (!first || !existsSync(first)) return null;
    return (await probeFfmpeg(first)) ? first : null;
  } catch {
    return null;
  }
}

export function resolveFfmpeg(): Promise<string | null> {
  if (cachedFfmpeg) return Promise.resolve(cachedFfmpeg);
  if (ffmpegFailedAt && Date.now() - ffmpegFailedAt < FFMPEG_FAIL_TTL_MS) return Promise.resolve(null);
  // Souběžná volání sdílí jednu sondu (jinak by každé spouštělo vlastní ffmpeg -version).
  if (ffmpegResolving) return ffmpegResolving;
  const job = resolveFfmpegUncached()
    .catch(() => null)
    .then((found) => {
      if (found) {
        cachedFfmpeg = found;
        ffmpegFailedAt = 0;
      } else {
        ffmpegFailedAt = Date.now();
      }
      return found;
    })
    .finally(() => {
      if (ffmpegResolving === job) ffmpegResolving = null;
    });
  ffmpegResolving = job;
  return job;
}

async function resolveFfmpegUncached(): Promise<string | null> {
  const fromPath = await resolveFfmpegFromPath();
  if (fromPath) return fromPath;

  for (const candidate of FFMPEG_CANDIDATES) {
    if (isFileCandidate(candidate) && !existsSync(candidate)) continue;
    if (await probeFfmpeg(candidate)) return candidate;
  }
  return null;
}

export async function probeDuration(filepath: string): Promise<number | null> {
  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) return null;

  const ffprobe =
    process.env.FFPROBE_PATH?.trim() || ffmpeg.replace(/ffmpeg(\.exe)?$/i, "ffprobe$1");

  try {
    const { stdout } = await execFileAsync(
      ffprobe,
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filepath,
      ],
      { timeout: 30_000 },
    );
    const seconds = parseFloat(stdout.trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    // ffprobe chybí (např. ffprobe-static nemá arm64) — délku zjistí ffmpeg.
    const header = await ffmpegStderr(ffmpeg, ["-hide_banner", "-threads", "1", "-i", filepath]);
    const fromHeader = parseClock(header.match(/Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/)?.[1]);
    if (fromHeader) return fromHeader;

    // Hlavička bez délky (webm z MediaRecorderu) — dekódovat a vzít poslední time=.
    // Celé dekódování je CPU zátěž mimo živé vysílání: nízká priorita (nice) a jedno vlákno.
    const decoded = await ffmpegStderr(
      await niceFfmpeg(ffmpeg),
      ["-hide_banner", "-threads", "1", "-i", filepath, "-vn", "-f", "null", "-"],
      120_000,
    );
    const times = [...decoded.matchAll(/time=(\d+:\d+:\d+(?:\.\d+)?)/g)];
    return parseClock(times.at(-1)?.[1]);
  }
}

/** ffmpeg s nízkou prioritou (helper z audio-process.ts; dynamicky kvůli cyklické závislosti). Selhání → obyčejný ffmpeg. */
async function niceFfmpeg(ffmpeg: string): Promise<string> {
  try {
    const mod = await import("@/lib/audio-process");
    return await mod.lowPriorityFfmpeg(ffmpeg);
  } catch {
    return ffmpeg;
  }
}

async function ffmpegStderr(ffmpeg: string, args: string[], timeout = 30_000): Promise<string> {
  try {
    const { stderr } = await execFileAsync(ffmpeg, args, { timeout, maxBuffer: 8 * 1024 * 1024 });
    return String(stderr);
  } catch (error: unknown) {
    return error && typeof error === "object" && "stderr" in error
      ? String((error as { stderr: unknown }).stderr)
      : "";
  }
}

function parseClock(value: string | undefined): number | null {
  if (!value) return null;
  const [h, m, s] = value.split(":");
  const total = parseInt(h, 10) * 3600 + parseInt(m, 10) * 60 + parseFloat(s);
  return Number.isFinite(total) && total > 0 ? total : null;
}

export function getCrossfadeSec(): number {
  const raw = Number(process.env.RADIO_CROSSFADE_SEC ?? 4);
  return Number.isFinite(raw) && raw > 0 ? raw : 4;
}

export function getRadioTransition(): "crossfade" | "cut" {
  return process.env.RADIO_TRANSITION === "cut" ? "cut" : "crossfade";
}

export function getStreamBitrate(): number {
  const raw = Number(process.env.RADIO_STREAM_BITRATE ?? 192);
  if (!Number.isFinite(raw) || raw <= 0) return 192_000;
  // Přijímá "256" (kbps) i "256000" (bps).
  const bps = raw < 1000 ? raw * 1000 : raw;
  return Math.min(Math.max(Math.floor(bps), 96_000), 320_000);
}

export function mp3EncodeArgs(
  mapLabel?: string,
  outputPath = "pipe:1",
): string[] {
  const bitrate = Math.floor(getStreamBitrate() / 1000);
  const args: string[] = [];
  if (mapLabel) args.push("-map", mapLabel);
  args.push(
    "-f", "mp3",
    "-c:a", "libmp3lame",
    "-ar", "44100",
    "-ac", "2",
    "-b:a", `${bitrate}k`,
    "-minrate", `${bitrate}k`,
    "-maxrate", `${bitrate}k`,
    "-bufsize", `${bitrate * 2}k`,
    "-write_xing", "0",
    outputPath,
  );
  return args;
}

/** @deprecated use buildCrossfadeFilterGraph from audio-process.ts */
export function buildCrossfadeFilter(fadeSec: number): string {
  const d = fadeSec.toFixed(3);
  return (
    `[0:a]dynaudnorm=f=150:g=10[a0];` +
    `[1:a]dynaudnorm=f=150:g=10[a1];` +
    `[a0][a1]acrossfade=d=${d}:c1=exp:c2=exp[aout]`
  );
}
