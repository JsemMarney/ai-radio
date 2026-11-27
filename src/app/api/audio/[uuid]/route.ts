import { requireStudio } from "@/lib/studio-guard";
import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { resolveAudioPath } from "@/lib/library";
import { withStation } from "@/lib/stations";
import { UUID_STRICT_RE } from "@/lib/ids";

export const runtime = "nodejs";


function contentTypeFor(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case ".mp3":
      return "audio/mpeg";
    case ".m4a":
      return "audio/mp4";
    case ".opus":
    case ".ogg":
      return "audio/ogg";
    case ".webm":
      return "audio/webm";
    case ".wav":
      return "audio/wav";
    default:
      return "application/octet-stream";
  }
}

async function handleGET(
  request: Request,
  context: { params: Promise<{ uuid: string }> },
) {
  const denied = await requireStudio(request);
  if (denied) return denied;
  const { uuid: raw } = await context.params;
  let uuid: string;
  try {
    uuid = decodeURIComponent(raw);
  } catch {
    return new Response("Neplatné UUID.", { status: 400 });
  }

  if (!UUID_STRICT_RE.test(uuid)) {
    return new Response("Neplatné UUID.", { status: 400 });
  }

  const filepath = await resolveAudioPath(uuid);
  if (!filepath || !existsSync(filepath)) {
    return new Response("Soubor nenalezen.", { status: 404 });
  }

  const finalName = path.basename(filepath);
  const { size } = statSync(filepath);
  const stream = createReadStream(filepath);

  return new Response(Readable.toWeb(stream) as ReadableStream, {
    headers: {
      "Content-Type": contentTypeFor(finalName),
      "Content-Length": String(size),
      "Content-Disposition": `inline; filename="${finalName}"`,
      "Cache-Control": "private, max-age=3600",
    },
  });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const GET = withStation(handleGET);
