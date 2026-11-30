import { areSongRequestsEnabled } from "@/lib/song-requests";
import { brokerFetch } from "@/lib/radio-broker";
import {
  checkSongRequestLimit,
  getBestEffortIp,
  recordSongRequest,
} from "@/lib/login-rate-limit";
import { readBodyLimited } from "@/lib/voice-notes";
import { invalidateShared, stationKey } from "@/lib/shared-cache";
import { withStation } from "@/lib/stations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Hlasovka má max. 3 MB (base64 ≈ 4 MB) — větší tělo se ani nedočte. */
const MAX_BODY = 6 * 1024 * 1024;
/** IP, jejichž přání se právě zpracovává. */
const inFlight = new Set<string>();

async function handlePOST(request: Request) {
  if (!areSongRequestsEnabled()) {
    return Response.json(
      { ok: false, error: "Song requesty jsou vypnuté." },
      { status: 403 },
    );
  }

  const ip = getBestEffortIp(request);
  const limit = checkSongRequestLimit(ip);
  if (!limit.allowed) {
    const min = Math.max(1, Math.ceil(limit.retryAfterSec / 60));
    return Response.json(
      { ok: false, error: `Díky za přání! Další můžeš poslat za ${min} min.` },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }

  // Limit se zapíše po úspěchu (nebo po jakémkoli pokusu s hlasovkou) — souběžné požadavky z jedné IP by ho jinak obešly.
  if (inFlight.has(ip)) {
    return Response.json(
      { ok: false, error: "Přání se ještě odesílá, chvilku počkej." },
      { status: 429, headers: { "Retry-After": "5" } },
    );
  }
  inFlight.add(ip);
  let voiceAttempt = false;
  let ok = false;
  try {
    const read = await readBodyLimited(request, MAX_BODY);
    if (!read.ok) {
      // Velké / pomalé tělo = skoro jistě hlasovka → počítá se jako pokus.
      voiceAttempt = true;
      return read.reason === "timeout"
        ? Response.json({ ok: false, error: "Odesílání trvalo moc dlouho." }, { status: 408 })
        : Response.json({ ok: false, error: "Hlasovka je moc velká." }, { status: 413 });
    }
    let body: { uuid?: unknown; from?: unknown; message?: unknown; voice?: unknown };
    try {
      const parsed: unknown = JSON.parse(read.text);
      body = parsed && typeof parsed === "object" ? (parsed as typeof body) : {};
    } catch {
      return Response.json({ ok: false, error: "Neplatný JSON." }, { status: 400 });
    }
    const hasVoice = typeof body.voice === "string" && body.voice.length > 0;

    const res = await brokerFetch("/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uuid: body.uuid, from: body.from, message: body.message, voice: body.voice }),
    });

    const data = (await res.json().catch(() => ({ ok: false, error: "Broker offline." }))) as {
      ok?: boolean;
      code?: unknown;
      voiceTried?: unknown;
    };
    ok = res.ok && !!data.ok;
    // Nové přání mění seznam přání (počet čekajících, blokace skladby) → zahodit sdílenou cache.
    if (ok) invalidateShared(stationKey("broker", "/requests?"));
    // Pokus s hlasovkou, který došel ke zpracování (ffmpeg / fronta / strop), se počítá i při chybě.
    voiceAttempt = hasVoice && (data.voiceTried === true || res.status >= 500);
    // Engine vrací u hlasovky vlastní stav (429 fronta zpracování, 503 plná složka).
    const code = data.code === 429 || data.code === 503 ? data.code : null;
    const status = ok ? 200 : (code ?? res.status);
    const { code: _code, voiceTried: _tried, ...rest } = data;
    void _code;
    void _tried;
    return Response.json(rest, {
      status,
      headers: code === 429 ? { "Retry-After": "30" } : undefined,
    });
  } finally {
    // Neúspěšný pokus s hlasovkou se počítá taky (jinak jde ffmpeg zatěžovat donekonečna).
    if (ok || voiceAttempt) recordSongRequest(ip);
    inFlight.delete(ip);
  }
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
