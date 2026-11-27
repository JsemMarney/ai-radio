import { checkMessageLimit, getBestEffortIp, recordMessage } from "@/lib/login-rate-limit";
import { resolveFfmpeg } from "@/lib/ffmpeg";
import { addMessage, newMessageId, repliesFor } from "@/lib/messages";
import { readBodyLimited, saveVoiceNote, VoiceNoteError } from "@/lib/voice-notes";
import { censor, cleanInput, containsLink } from "@/lib/profanity";
import { withStation } from "@/lib/stations";
import { UUID_LOOSE_RE } from "@/lib/ids";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Hlasovka má max. 3 MB (base64 ≈ 4 MB) — větší tělo se ani nedočte. */
const MAX_BODY = 6 * 1024 * 1024;
/** IP, jejichž vzkaz se právě zpracovává. */
const inFlight = new Set<string>();

/** Posluchač pošle krátký vzkaz do studia. */
async function handlePOST(request: Request) {
  const ip = getBestEffortIp(request);
  const limit = checkMessageLimit(ip);
  if (!limit.allowed) {
    const min = Math.max(1, Math.ceil(limit.retryAfterSec / 60));
    return Response.json(
      { ok: false, error: `Další vzkaz můžeš poslat za ${min} min.` },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }
  // Limit se zapíše až po uložení — souběžné požadavky z jedné IP by ho jinak obešly (a vytížily ffmpeg).
  if (inFlight.has(ip)) {
    return Response.json(
      { ok: false, error: "Vzkaz se ještě odesílá, chvilku počkej." },
      { status: 429, headers: { "Retry-After": "5" } },
    );
  }
  inFlight.add(ip);
  try {
    return await handlePost(request, ip);
  } finally {
    inFlight.delete(ip);
  }
}

async function handlePost(request: Request, ip: string): Promise<Response> {
  const read = await readBodyLimited(request, MAX_BODY);
  if (!read.ok) {
    // Velké / pomalé tělo = skoro jistě hlasovka → počítá se do limitu IP.
    recordMessage(ip);
    return read.reason === "timeout"
      ? Response.json({ ok: false, error: "Odesílání trvalo moc dlouho." }, { status: 408 })
      : Response.json({ ok: false, error: "Hlasovka je moc velká (max. 30 s)." }, { status: 413 });
  }
  let body: { from?: unknown; text?: unknown; voice?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(read.text);
    if (parsed && typeof parsed === "object") body = parsed as typeof body;
  } catch {
    // neplatný JSON — dál jako prázdný vzkaz
  }
  const fromRaw = cleanInput(body.from, 40);
  const textRaw = cleanInput(body.text, 300);
  const hasVoice = typeof body.voice === "string" && body.voice.length > 0;
  if (textRaw.length < 2 && !hasVoice) {
    return Response.json({ ok: false, error: "Napiš vzkaz nebo nahraj hlasovku." }, { status: 400 });
  }
  if (containsLink(fromRaw) || containsLink(textRaw)) {
    return Response.json({ ok: false, error: "Odkazy do vzkazu dávat nejdou." }, { status: 400 });
  }
  const from = censor(fromRaw);
  const text = censor(textRaw);
  const id = newMessageId();
  let voiceSec: number | undefined;
  if (hasVoice) {
    const ffmpeg = await resolveFfmpeg();
    if (!ffmpeg) return Response.json({ ok: false, error: "Hlasovky teď nejdou zpracovat." }, { status: 503 });
    try {
      voiceSec = Math.round(
        (await saveVoiceNote(id, body.voice as string, ffmpeg, { listener: true })).durationSec,
      );
    } catch (err) {
      // Neúspěšný pokus s hlasovkou se počítá taky (jinak jde ffmpeg zatěžovat donekonečna).
      recordMessage(ip);
      const status = err instanceof VoiceNoteError ? err.status : 400;
      // VoiceNoteError nese zprávu určenou posluchači; jiné chyby (ffmpeg, disk…) jen do logu.
      if (!(err instanceof VoiceNoteError)) console.error("[messages] uložení hlasovky selhalo:", err);
      return Response.json(
        { ok: false, error: err instanceof VoiceNoteError ? err.message : "Hlasovku se nepodařilo uložit." },
        { status, headers: status === 429 ? { "Retry-After": "30" } : undefined },
      );
    }
  }
  await addMessage({ id, from: from.text || null, text: text.text, flagged: from.flagged || text.flagged, voiceSec });
  recordMessage(ip);
  return Response.json({ ok: true, id });
}

/** Posluchač si stáhne odpovědi moderátora ke svým vzkazům (?ids=a,b). */
async function handleGET(request: Request) {
  const ids = (new URL(request.url).searchParams.get("ids") ?? "")
    .split(",")
    .filter((id) => UUID_LOOSE_RE.test(id))
    .slice(0, 20);
  if (!ids.length) return Response.json({ replies: [] });
  return Response.json({ replies: await repliesFor(ids) }, { headers: { "Cache-Control": "no-store" } });
}

// Každý požadavek běží v kontextu stanice (?station= / x-station / cookie) — viz src/lib/stations.ts.
export const POST = withStation(handlePOST);
export const GET = withStation(handleGET);
