/**
 * Testy čistých funkcí veřejných endpointů (bez sítě):
 *   npx tsx scripts/test-public-surface.ts
 */
import { randomBytes } from "node:crypto";

const env = process.env as Record<string, string | undefined>;
env.BROKER_SECRET = randomBytes(32).toString("hex");

let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) console.log(`  ok   ${name}`);
  else {
    failed++;
    console.log(`  FAIL ${name}`);
  }
}

async function main(): Promise<void> {
  const { isPushEndpoint, vapidSubject } = await import("../src/lib/web-push");
  check("push: fcm https", isPushEndpoint("https://fcm.googleapis.com/fcm/send/abc"));
  check("push: port odmítnut", !isPushEndpoint("https://fcm.googleapis.com:8443/fcm/send/abc"));
  check("push: userinfo odmítnuto", !isPushEndpoint("https://user:pw@fcm.googleapis.com/x"));
  check("push: http odmítnuto", !isPushEndpoint("http://fcm.googleapis.com/x"));
  check("push: cizí host", !isPushEndpoint("https://evil.example.com/x"));
  check("vapid: e-mail", vapidSubject("a@b.cz", undefined) === "mailto:a@b.cz");
  check("vapid: https site", vapidSubject(undefined, "https://radio.example.com/x") === "https://radio.example.com");
  check("vapid: localhost → záloha", vapidSubject(undefined, "https://localhost") === "mailto:radio@localhost");

  const { normalizeCoverUrl } = await import("../src/lib/cover-cache");
  const hex = "ab67616d0000b273" + "0123456789abcdef01234567";
  const a = normalizeCoverUrl(`https://i.scdn.co/image/${hex}?x=1#frag`);
  check("cover: query a fragment pryč", a?.href === `https://i.scdn.co/image/${hex}`);
  check("cover: scdn jen hex cesta", normalizeCoverUrl("https://i.scdn.co/other/path") === null);
  check("cover: cizí host", normalizeCoverUrl("https://evil.com/image/" + hex) === null);
  check("cover: port", normalizeCoverUrl(`https://i.scdn.co:444/image/${hex}`) === null);
  check("cover: ytimg", normalizeCoverUrl("https://i.ytimg.com/vi/abc123/hqdefault.jpg?sqp=x")?.search === "");

  const { sanitize } = await import("../src/lib/icy-stream");
  check("icy: apostrof → ’", sanitize("Don't") === "Don’t");
  check("icy: bez zdvojení", !sanitize("a'b").includes("''"));
  check("icy: bez ; a řídicích znaků", sanitize("a;b\u0000c\nd") === "a,b c d");

  const { capMapSize } = await import("../src/lib/fivem-report");
  const m = new Map<number, number>();
  for (let i = 0; i < 120; i++) m.set(i, i);
  capMapSize(m, 100);
  check("mapa: strop 100, smazány nejstarší", m.size === 100 && !m.has(0) && m.has(119));

  const { makeMicTicket, verifyMicTicket } = await import("../src/lib/mic-input");
  const t = makeMicTicket("mic");
  check("vstupenka: špatný účel", !verifyMicTicket(t, "monitor"));
  check("vstupenka: poprvé platí", verifyMicTicket(t, "mic"));
  check("vstupenka: podruhé ne (jednorázová)", !verifyMicTicket(t, "mic"));
  const t2 = makeMicTicket("monitor");
  check("vstupenka: monitor", verifyMicTicket(t2, "monitor"));
  check("vstupenka: nesmysl", !verifyMicTicket("1.2.3", "mic") && !verifyMicTicket(null, "mic"));

  const { clampBurst, acquireStreamSlot, acquireSseSlot } = await import("../src/lib/stream-guard");
  check("burst: strop 8 s", clampBurst("25") === 8 && clampBurst("3") === 3 && clampBurst("x") === undefined);
  const slots = [1, 2, 3, 4].map(() => acquireStreamSlot("9.9.9.9"));
  check("stream: 4 na IP, pátý ne", slots.every((s) => s.ok) && !acquireStreamSlot("9.9.9.9").ok);
  slots.forEach((s) => s.ok && s.release());
  check("stream: neznámá IP se nesčítá", acquireStreamSlot(null).ok && acquireStreamSlot(null).ok && acquireStreamSlot(null).ok && acquireStreamSlot(null).ok && acquireStreamSlot(null).ok);
  const sse = [1, 2, 3, 4].map(() => acquireSseSlot("8.8.8.8"));
  check("sse: 4 na IP, pátý ne", sse.every((s) => s.ok) && !acquireSseSlot("8.8.8.8").ok);

  console.log(failed ? `\n${failed} selhalo` : "\nVše prošlo");
  process.exit(failed ? 1 : 0);
}

void main();
