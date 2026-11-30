/**
 * Proxy obalů skladeb: stáhne obal z povoleného hostu, zmenší na danou šířku, převede na WebP
 * a uloží na disk (downloads/.cover-cache — tečka = zálohy i knihovna ji přeskakují).
 *
 * Převod: sharp (volitelná závislost Next.js, na Linuxu hotová binárka) → jinak ffmpeg (libwebp)
 * → jinak původní bajty. Souběžné požadavky na stejný obal se spojí do jednoho stažení.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { COVER_HOSTS, type CoverWidth, isProxyableCover } from "@/lib/cover-url";
import { resolveFfmpeg } from "@/lib/ffmpeg";

/** Největší stažený obal (bajty). Spotify 640px JPEG má ~100–250 kB. */
const MAX_INPUT_BYTES = 6 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8_000;
const TRANSFORM_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
/** Strop cache na disku; při překročení se mažou nejdéle nepoužité soubory (na 80 %). */
const CACHE_MAX_BYTES = Math.max(
  10 * 1024 * 1024,
  Number(process.env.COVER_CACHE_MAX_MB || 300) * 1024 * 1024,
);
/** Kolik stažení/převodů naráz (zbytek čeká ve frontě). */
const MAX_CONCURRENT = 4;
const MAX_QUEUED = 64;
const WEBP_QUALITY = 72;

export type CoverResult =
  | { kind: "file"; file: string; size: number; etag: string }
  | { kind: "bytes"; body: Buffer; contentType: string; etag: string }
  | { kind: "redirect"; location: string }
  | { kind: "error"; status: number; message: string };

export function getCoverCacheDir(): string {
  // Sdílená cache obalů pro všechny stanice (klíč = URL obalu) — složka výchozí stanice downloads/.
  return path.join(process.cwd(), "downloads", ".cover-cache");
}

function cacheKey(u: string, w: number): string {
  return createHash("sha256").update(`${u}\n${w}`).digest("hex").slice(0, 32);
}

function cachePath(key: string, w: number): string {
  return path.join(getCoverCacheDir(), `${key}-${w}.webp`);
}

// ───────── souběh ─────────

let running = 0;
const waiting: Array<() => void> = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) {
    if (waiting.length >= MAX_QUEUED) throw new BusyError();
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

class BusyError extends Error {}

const inflight = new Map<string, Promise<CoverResult>>();

/** Neúspěšná stažení si chvíli pamatujeme, ať rozbitý obal nebombarduje cizí server. */
const failures = new Map<string, number>();
const FAILURE_TTL_MS = 10 * 60 * 1000;

/** Původní bajty (když převod nejde) — malá paměťová cache, ať se neopakuje stahování. */
const originals = new Map<string, { body: Buffer; contentType: string }>();
const ORIGINALS_MAX = 16;
/** ...a celkový strop bajtů (~48 MB). */
const ORIGINALS_MAX_BYTES = 48 * 1024 * 1024;
let originalsBytes = 0;

// ───────── stažení ─────────

function spotifyVariant(u: string, w: number): string | null {
  // i.scdn.co/image/ab67616d0000b273<id> = 640 px; 00001e02 = 300 px; 00004851 = 64 px (stejné id).
  const m = /^https:\/\/i\.scdn\.co\/image\/ab67616d(0000b273|00001e02|00004851)([0-9a-f]{24})$/.exec(u);
  if (!m) return null;
  const want = w <= 64 ? "00004851" : w <= 300 ? "00001e02" : "0000b273";
  return want === m[1] ? null : `https://i.scdn.co/image/ab67616d${want}${m[2]}`;
}

async function fetchImage(url: string): Promise<{ body: Buffer; contentType: string }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: "image/webp,image/avif,image/jpeg,image/png,image/*;q=0.8" },
      cache: "no-store",
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) throw new Error(`redirect bez location`);
      const next = new URL(loc, current).href;
      if (!isProxyableCover(next)) throw new Error(`redirect mimo povolené hosty`);
      current = next;
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!contentType.startsWith("image/") || contentType.includes("svg")) {
      await res.body.cancel();
      throw new Error(`nečekaný typ ${contentType || "?"}`);
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_INPUT_BYTES) {
      await res.body.cancel();
      throw new Error("obal je moc velký");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_INPUT_BYTES) {
        await reader.cancel();
        throw new Error("obal je moc velký");
      }
      chunks.push(value);
    }
    if (!total) throw new Error("prázdná odpověď");
    return { body: Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))), contentType };
  }
  throw new Error("moc přesměrování");
}

// ───────── převod ─────────

type SharpFn = (typeof import("sharp"))["default"];
let sharpPromise: Promise<SharpFn | null> | null = null;

function loadSharp(): Promise<SharpFn | null> {
  sharpPromise ??= import("sharp")
    .then((m) => {
      // ESM: konstruktor je `default`; CJS interop ho může vrátit přímo.
      const s = (m.default ?? m) as SharpFn;
      try {
        s.cache(false);
        s.concurrency(1);
      } catch {
        // starší verze
      }
      return s;
    })
    .catch(() => null);
  return sharpPromise;
}

async function toWebpSharp(input: Buffer, w: number): Promise<Buffer | null> {
  const sharp = await loadSharp();
  if (!sharp) return null;
  return sharp(input, { limitInputPixels: 40_000_000, failOn: "none" })
    .rotate()
    // Kratší strana = w (obal se v CSS ořezává na čtverec přes object-cover), nikdy nezvětšovat.
    .resize({ width: w, height: w, fit: "outside", withoutEnlargement: true })
    .webp({ quality: WEBP_QUALITY, effort: 4 })
    .toBuffer();
}

async function toWebpFfmpeg(input: Buffer, w: number): Promise<Buffer | null> {
  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) return null;
  const scale = `scale=w='if(gte(iw,ih),-2,min(${w},iw))':h='if(gte(iw,ih),min(${w},ih),-2)':flags=lanczos`;
  return new Promise((resolve) => {
    const child = spawn(
      ffmpeg,
      [
        "-hide_banner", "-loglevel", "error", "-nostdin",
        "-f", "image2pipe", "-i", "pipe:0",
        "-frames:v", "1", "-vf", scale,
        "-c:v", "libwebp", "-quality", String(WEBP_QUALITY), "-compression_level", "4",
        "-f", "webp", "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
    const out: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), TRANSFORM_TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => {
      size += d.length;
      if (size > MAX_INPUT_BYTES) child.kill("SIGKILL");
      else out.push(d);
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(out);
      // RIFF....WEBP
      resolve(code === 0 && buf.length > 12 && buf.toString("latin1", 8, 12) === "WEBP" ? buf : null);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function toWebp(input: Buffer, w: number): Promise<Buffer | null> {
  try {
    const viaSharp = await toWebpSharp(input, w);
    if (viaSharp?.length) return viaSharp;
  } catch {
    // sharp obal nezvládl — zkusíme ffmpeg
  }
  try {
    return await toWebpFfmpeg(input, w);
  } catch {
    return null;
  }
}

// ───────── cache na disku ─────────

let cacheBytes: number | null = null;
let pruning: Promise<void> | null = null;

async function scanCache(): Promise<{ file: string; size: number; mtime: number }[]> {
  const dir = getCoverCacheDir();
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: { file: string; size: number; mtime: number }[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const st = await stat(file);
      if (st.isFile()) out.push({ file, size: st.size, mtime: st.mtimeMs });
    } catch {
      // mezitím smazáno
    }
  }
  return out;
}

async function prune(): Promise<void> {
  const entries = await scanCache();
  let total = entries.reduce((s, e) => s + e.size, 0);
  if (total > CACHE_MAX_BYTES) {
    entries.sort((a, b) => a.mtime - b.mtime);
    const target = CACHE_MAX_BYTES * 0.8;
    for (const e of entries) {
      if (total <= target) break;
      try {
        await unlink(e.file);
        total -= e.size;
      } catch {
        // už neexistuje
      }
    }
  }
  cacheBytes = total;
}

function schedulePrune(): void {
  pruning ??= prune()
    .catch(() => {})
    .finally(() => {
      pruning = null;
    });
}

async function account(size: number): Promise<void> {
  if (cacheBytes === null) {
    // První zápis od startu: spočítat, co na disku už je.
    schedulePrune();
    return;
  }
  cacheBytes += size;
  if (cacheBytes > CACHE_MAX_BYTES) schedulePrune();
}

async function writeCache(file: string, data: Buffer): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data);
  try {
    await rename(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
  await account(data.length);
}

const DAY_MS = 24 * 60 * 60 * 1000;

async function fromDisk(file: string): Promise<{ size: number } | null> {
  try {
    const st = await stat(file);
    if (!st.isFile() || st.size === 0) return null;
    // Používaný obal „omladit“ (nejvýš jednou denně) — mazání bere nejstarší mtime.
    if (Date.now() - st.mtimeMs > DAY_MS) {
      const now = new Date();
      void utimes(file, now, now).catch(() => {});
    }
    return { size: st.size };
  } catch {
    return null;
  }
}

// ───────── veřejné API ─────────

/**
 * Normalizuje URL obalu: zahodí query a fragment, povolí jen https z povolených hostů a cesty známých tvarů
 * (i.scdn.co/image/<hex>; jinde bezpečné znaky). Jeden obal = jeden záznam cache. Neplatné → null.
 */
export function normalizeCoverUrl(u: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) return null;
  if (!COVER_HOSTS.has(parsed.hostname)) return null;
  parsed.search = "";
  parsed.hash = "";
  const p = parsed.pathname;
  if (p.length > 200) return null;
  if (parsed.hostname === "i.scdn.co") {
    if (!/^\/image\/[0-9a-f]{16,64}$/.test(p)) return null;
  } else if (!/^\/[A-Za-z0-9/_.\-]+$/.test(p) || p.includes("..")) {
    return null;
  }
  return parsed;
}

/** Zkontroluje parametr `u` — jen https z povolených hostů, v normalizovaném tvaru. */
export function validateCoverSource(u: string | null): { ok: true; url: string } | { ok: false; status: number; message: string } {
  if (!u) return { ok: false, status: 400, message: "Chybí parametr u." };
  if (u.length > 2048) return { ok: false, status: 400, message: "Příliš dlouhá URL." };
  let proto: URL;
  try {
    proto = new URL(u);
  } catch {
    return { ok: false, status: 400, message: "Neplatná URL." };
  }
  if (proto.protocol !== "https:") return { ok: false, status: 400, message: "Jen https." };
  const norm = normalizeCoverUrl(u);
  if (!norm) return { ok: false, status: 403, message: "Host nebo tvar adresy není povolený." };
  return { ok: true, url: norm.href };
}

const warmed = new Set<string>();

/**
 * Obal další skladby se do cache na disku připraví dřív, než o něj posluchači požádají
 * (první načtení stahuje originál a převádí ho na WebP — to je to, co se u změny skladby projevilo zpožděním).
 * Volá ho engine při plánování další skladby; šířky jako velký obal v přehrávači (COVER_LG_WIDTHS).
 */
export function warmCover(src: string | null | undefined): void {
  if (!src || warmed.has(src)) return;
  const v = validateCoverSource(src);
  if (!v.ok) return;
  if (warmed.size > 300) warmed.clear();
  warmed.add(src);
  void (async () => {
    for (const w of [160, 320, 640] as const) {
      try {
        await getCover(v.url, w);
      } catch {
        // nevadí — posluchač si obal stáhne sám
      }
    }
  })();
}

export async function getCover(u: string, w: CoverWidth): Promise<CoverResult> {
  const key = cacheKey(u, w);
  const file = cachePath(key, w);
  const etag = `"cv-${key}-${w}"`;

  const hit = await fromDisk(file);
  if (hit) return { kind: "file", file, size: hit.size, etag };

  const orig = originals.get(`${key}-${w}`);
  if (orig) return { kind: "bytes", body: orig.body, contentType: orig.contentType, etag: `"co-${key}-${w}"` };

  const failedAt = failures.get(key);
  if (failedAt && Date.now() - failedAt < FAILURE_TTL_MS) return { kind: "redirect", location: u };

  const pending = inflight.get(key);
  if (pending) return pending;

  const job = (async (): Promise<CoverResult> => {
    try {
      return await withSlot(async () => {
        // Mohl to mezitím vyřídit jiný požadavek.
        const again = await fromDisk(file);
        if (again) return { kind: "file", file, size: again.size, etag } satisfies CoverResult;

        let source: { body: Buffer; contentType: string } | null = null;
        const variant = spotifyVariant(u, w);
        if (variant) source = await fetchImage(variant).catch(() => null);
        source ??= await fetchImage(u);

        const webp = await toWebp(source.body, w);
        if (webp && webp.length) {
          try {
            await writeCache(file, webp);
          } catch {
            // disk plný / jen pro čtení — pošleme aspoň z paměti
            return { kind: "bytes", body: webp, contentType: "image/webp", etag } satisfies CoverResult;
          }
          return { kind: "file", file, size: webp.length, etag } satisfies CoverResult;
        }
        // Převod nejde — původní bajty (bez immutable, ať se po opravě sharp/ffmpeg zmenší).
        while (originals.size && (originals.size >= ORIGINALS_MAX || originalsBytes + source.body.length > ORIGINALS_MAX_BYTES)) {
          const oldest = originals.keys().next().value as string;
          originalsBytes -= originals.get(oldest)?.body.length ?? 0;
          originals.delete(oldest);
        }
        originalsBytes += source.body.length;
        originals.set(`${key}-${w}`, source);
        return { kind: "bytes", body: source.body, contentType: source.contentType, etag: `"co-${key}-${w}"` } satisfies CoverResult;
      });
    } catch (e) {
      if (e instanceof BusyError) return { kind: "error", status: 503, message: "Server je vytížený." };
      // Stažení selhalo — prohlížeč si obal zkusí vzít přímo (jako dřív bez proxy).
      failures.set(key, Date.now());
      if (failures.size > 1000) failures.delete(failures.keys().next().value as string);
      return { kind: "redirect", location: u };
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, job);
  return job;
}
