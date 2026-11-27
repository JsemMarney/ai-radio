import { type FileHandle, open } from "node:fs/promises";
import { Readable } from "node:stream";
import { getCover, validateCoverSource } from "@/lib/cover-cache";
import { getBestEffortIp } from "@/lib/login-rate-limit";
import { SlidingWindowLimiter } from "@/lib/fivem-report";
import { COVER_WIDTHS, type CoverWidth } from "@/lib/cover-url";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** URL je daná obsahem (u + w) — obal se pod ní nikdy nezmění. */
const IMMUTABLE = "public, max-age=31536000, immutable";
/** Původní bajty (převod nešel) — kratší cache, ať se po opravě převodu zmenší. */
const SHORT = "public, max-age=86400";

/** Štědrý limit na IP (seznamy obálek jich načtou desítky naráz). */
const ipLimiter = new SlidingWindowLimiter(300, 60_000);

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/**
 * GET /api/cover?u=<https URL obalu>&w=<64|96|160|320|640>
 * Zmenšený obal skladby jako WebP (z cache na disku). Jen povolené hosty (Spotify, YouTube).
 */
async function handleGET(request: Request) {
  const params = new URL(request.url).searchParams;
  const w = Number(params.get("w"));
  if (!COVER_WIDTHS.includes(w as CoverWidth)) {
    return plain(400, `Parametr w musí být jeden z: ${COVER_WIDTHS.join(", ")}.`);
  }
  const src = validateCoverSource(params.get("u"));
  if (!src.ok) return plain(src.status, src.message);

  const rl = ipLimiter.take(getBestEffortIp(request));
  if (!rl.allowed) {
    return new Response("Moc požadavků.", {
      status: 429,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": String(rl.retryAfterSec) },
    });
  }

  const result = await getCover(src.url, w as CoverWidth);

  // Vytížený server → prohlížeč si ověřený původní obal vezme sám.
  if (result.kind === "error" && result.status === 503) {
    return new Response(null, { status: 302, headers: { Location: src.url, "Cache-Control": "no-store" } });
  }
  if (result.kind === "error") return plain(result.status, result.message);
  if (result.kind === "redirect") {
    return new Response(null, {
      status: 302,
      headers: { Location: result.location, "Cache-Control": "public, max-age=300" },
    });
  }

  const ifNoneMatch = request.headers.get("if-none-match");
  const cacheControl = result.kind === "file" || result.etag.startsWith('"cv-') ? IMMUTABLE : SHORT;
  const baseHeaders: Record<string, string> = {
    ETag: result.etag,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  if (ifNoneMatch && ifNoneMatch.split(/\s*,\s*/).includes(result.etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  if (result.kind === "bytes") {
    return new Response(new Uint8Array(result.body), {
      headers: {
        ...baseHeaders,
        "Content-Type": result.contentType,
        "Content-Length": String(result.body.length),
      },
    });
  }

  // Soubor otevřít hned — úklid cache ho pak může smazat, otevřený deskriptor dočte.
  let handle: FileHandle;
  try {
    handle = await open(result.file, "r");
  } catch {
    return new Response(null, { status: 302, headers: { Location: src.url, "Cache-Control": "no-store" } });
  }
  const stream = Readable.toWeb(handle.createReadStream()) as ReadableStream;
  return new Response(stream, {
    headers: {
      ...baseHeaders,
      "Content-Type": "image/webp",
      "Content-Length": String(result.size),
    },
  });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
