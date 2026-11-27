/**
 * Testy zabezpečení studia — čisté funkce, bez sítě a bez běžícího serveru.
 *
 *   npx tsx scripts/test-studio-auth.ts
 *
 * Pokrývá: vydání / ověření / expiraci / manipulaci s tokenem, serverový seznam session
 * (odhlášení, „odhlásit všude“), porovnání hesla, kontrolu slabého hesla, eskalaci zámku
 * přihlášení, IP allowlist, IP z hlaviček podle TRUST_PROXY, CSRF a „je cesta chráněná“
 * včetně obcházejících tvarů (//, trailing slash, velká písmena, přípona, %xx, ..).
 * Exit code 1, když cokoli selže.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";

const env = process.env as Record<string, string | undefined>;
const stateDir = mkdtempSync(path.join(os.tmpdir(), "studio-auth-test-"));
// Nastavit PŘED importem modulů (čtou env při načtení / volání).
env.STUDIO_AUTH_STATE_DIR = stateDir;
env.STUDIO_PASSWORD = `T3st-${randomBytes(12).toString("base64url")}`;
env.SESSION_SECRET = randomBytes(32).toString("hex");
delete env.STUDIO_ALLOWED_IPS;
delete env.TRUST_PROXY;
delete env.STUDIO_SESSION_HOURS;

let failed = 0;
let passed = 0;
function check(name: string, cond: boolean): void {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error(`  ✗ ${name}`);
  }
}
function section(name: string): void {
  console.log(`• ${name}`);
}

async function main(): Promise<void> {
  const auth = await import("../src/lib/studio-auth");
  const guard = await import("../src/lib/studio-guard");
  const rl = await import("../src/lib/login-rate-limit");
  const password = env.STUDIO_PASSWORD!;
  const secret = env.SESSION_SECRET!;
  const fp = auth.passwordFingerprint(password);
  const now = Math.floor(Date.now() / 1000);

  // ───────── tokeny ─────────
  section("tokeny a session");
  const token = auth.createSession(password);
  check("vydaný token platí", await auth.verifySession(token, password));
  check("token má formát v4.exp.id.mac", /^v4\.\d+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token));
  const [v, exp, id, mac] = token.split(".");
  const expNum = Number(exp);
  check("platnost ≤ 12 h (výchozí)", expNum - now <= 12 * 3600 + 5 && expNum - now >= 12 * 3600 - 5);
  check("bez tokenu neplatí", !(await auth.verifySession(undefined, password)));
  check("prázdný token neplatí", !(await auth.verifySession("", password)));
  check("jiné heslo → neplatí", !(await auth.verifySession(token, `${password}x`)));
  const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
  check("změněný podpis → neplatí", !(await auth.verifySession(`${v}.${exp}.${id}.${flip(mac!)}`, password)));
  check("prodloužená expirace → neplatí", !(await auth.verifySession(`${v}.${expNum + 3600}.${id}.${mac}`, password)));
  check("změněné id → neplatí", !(await auth.verifySession(`${v}.${exp}.${flip(id!)}.${mac}`, password)));
  check("stará verze v3 → neplatí", !(await auth.verifySession(`v3.${exp}.${id}.${mac}`, password)));
  check("smetí → neplatí", !(await auth.verifySession("a.b.c.d", password)));
  check("přehnaně dlouhý token → neplatí", !(await auth.verifySession(`${token}${"x".repeat(300)}`, password)));

  // Správně podepsaný, ale nikdy nezapsaný do serverového seznamu (např. ukradený SESSION_SECRET
  // nestačí — nebo token z doby před „odhlásit všude“).
  const forged = auth.signSessionToken(secret, fp, randomBytes(18).toString("base64url"), now + 3600);
  check("podepsaný, ale neregistrovaný → neplatí", !(await auth.verifySession(forged, password)));

  check("checkSessionToken: vypršelý → null", auth.checkSessionToken(token, secret, fp, expNum + 1) === null);
  check("checkSessionToken: těsně před vypršením → ok", auth.checkSessionToken(token, secret, fp, expNum - 1) !== null);
  const tooLong = auth.signSessionToken(secret, fp, randomBytes(18).toString("base64url"), now + 30 * 24 * 3600);
  check("checkSessionToken: platnost delší než TTL → null", auth.checkSessionToken(tooLong, secret, fp, now) === null);
  check("checkSessionToken: jiný secret → null", auth.checkSessionToken(token, "jiny-secret", fp, now) === null);

  const sessionsFile = path.join(stateDir, ".studio-sessions.json");
  const fileText = readFileSync(sessionsFile, "utf8");
  check("soubor session neobsahuje id tokenu ani token", !fileText.includes(id!) && !fileText.includes(mac!));

  const token2 = auth.createSession(password);
  auth.revokeSession(token);
  check("odhlášený token neplatí", !(await auth.verifySession(token, password)));
  check("jiné přihlášení po odhlášení platí dál", await auth.verifySession(token2, password));
  const token3 = auth.createSession(password);
  check("počet aktivních session = 2", auth.countActiveSessions() === 2);
  auth.revokeAllSessions();
  check("„odhlásit všude“ → token2 neplatí", !(await auth.verifySession(token2, password)));
  check("„odhlásit všude“ → token3 neplatí", !(await auth.verifySession(token3, password)));
  check("dvě přihlášení mají různá id", token2.split(".")[2] !== token3.split(".")[2]);

  // ───────── heslo ─────────
  section("heslo");
  check("passwordMatches: správné", auth.passwordMatches(password, password));
  check("passwordMatches: špatné", !auth.passwordMatches(`${password}!`, password));
  check("passwordMatches: prázdné", !auth.passwordMatches("", password));
  check("slabé: chybí", auth.passwordProblem(undefined) !== null);
  check("slabé: change-me", auth.passwordProblem("change-me") !== null);
  check("slabé: < 12 znaků", auth.passwordProblem("Abc123!xyz") !== null);
  check("slabé: jednotvárné", auth.passwordProblem("aaaaaaaaaaaaaaaa") !== null);
  check("slabé: 123456789012", auth.passwordProblem("123456789012") !== null);
  check("silné projde", auth.passwordProblem("Kocour-Na-Strese-42") === null);

  // ───────── zámek přihlášení ─────────
  section("eskalace zámku");
  let clock = 1_000_000;
  const MIN = 60_000;
  const lock = new rl.LoginLockout(
    { threshold: 5, locksMs: rl.LOGIN_LOCK_STEPS_MS, decayMs: 24 * 60 * MIN },
    undefined,
    () => clock,
  );
  const failN = (n: number) => {
    let last = { locked: false, level: 0, retryAfterSec: 0 };
    for (let i = 0; i < n; i++) last = lock.fail("1.2.3.4");
    return last;
  };
  check("4 špatné pokusy → ještě nezamčeno", !failN(4).locked && lock.check("1.2.3.4").allowed);
  let r = failN(1);
  check("5. pokus → zámek 1 min", r.locked && r.retryAfterSec === 60 && !lock.check("1.2.3.4").allowed);
  check("jiná IP zámek nemá", lock.check("5.6.7.8").allowed);
  clock += 61_000;
  check("po 1 min odemčeno", lock.check("1.2.3.4").allowed);
  r = failN(5);
  check("2. zámek 15 min", r.locked && r.retryAfterSec === 15 * 60);
  clock += 15 * MIN + 1000;
  r = failN(5);
  check("3. zámek 1 h", r.locked && r.retryAfterSec === 60 * 60);
  clock += 60 * MIN + 1000;
  r = failN(5);
  check("další zámek zůstává 1 h", r.locked && r.retryAfterSec === 60 * 60);
  check("během zámku check vrací retryAfter", lock.check("1.2.3.4").retryAfterSec > 3500);
  clock += 60 * MIN + 25 * 60 * MIN;
  r = failN(5);
  check("po 24 h klidu se stupeň vynuluje → zase 1 min", r.locked && r.retryAfterSec === 60);
  lock.clear("1.2.3.4");
  check("clear → odemčeno", lock.check("1.2.3.4").allowed);
  check("po clear 4 pokusy nezamknou", !failN(4).locked);

  // ───────── IP z hlaviček ─────────
  section("IP klienta (TRUST_PROXY)");
  const h = (o: Record<string, string>) => new Headers(o);
  const spoof = h({ "cf-connecting-ip": "9.9.9.9", "x-forwarded-for": "8.8.8.8, 1.1.1.1" });
  check("bez TRUST_PROXY → null", rl.clientIpFromHeaders(spoof, undefined) === null);
  check("TRUST_PROXY=0 → null", rl.clientIpFromHeaders(spoof, "0") === null);
  check("TRUST_PROXY=1 → cf-connecting-ip", rl.clientIpFromHeaders(spoof, "1") === "9.9.9.9");
  check("TRUST_PROXY=xff → poslední XFF (cf ignoruje)", rl.clientIpFromHeaders(spoof, "xff") === "1.1.1.1");
  check(
    "TRUST_PROXY=cloudflare → XFF ignoruje",
    rl.clientIpFromHeaders(h({ "x-forwarded-for": "1.1.1.1" }), "cloudflare") === null,
  );
  check("nesmyslná IP v hlavičce → null", rl.clientIpFromHeaders(h({ "x-forwarded-for": "<script>" }), "xff") === null);

  // ───────── allowlist ─────────
  section("IP allowlist");
  const parsed = guard.parseAllowlist(" 1.2.3.4, 10.0.0.0/8 2001:DB8::1, nesmysl, 1.2.3.4/33, ::1/64");
  check("3 platná pravidla", parsed.rules.length === 3);
  check("3 neplatné položky", parsed.invalid.length === 3);
  const rules = parsed.rules;
  check("přesná IPv4", guard.ipMatchesAllowlist("1.2.3.4", rules));
  check("IPv4-mapped IPv6", guard.ipMatchesAllowlist("::ffff:1.2.3.4", rules));
  check("CIDR /8 uvnitř", guard.ipMatchesAllowlist("10.200.3.4", rules));
  check("CIDR /8 mimo", !guard.ipMatchesAllowlist("11.0.0.1", rules));
  check("IPv6 bez ohledu na velikost písmen", guard.ipMatchesAllowlist("2001:db8::1", rules));
  check("jiná IP mimo", !guard.ipMatchesAllowlist("1.2.3.5", rules));
  check("neznámá IP (null) mimo", !guard.ipMatchesAllowlist(null, rules));
  check("prázdný allowlist = žádná pravidla", guard.parseAllowlist("").rules.length === 0);
  check("/0 povolí vše IPv4", guard.ipMatchesAllowlist("203.0.113.9", guard.parseAllowlist("0.0.0.0/0").rules));

  // ───────── chráněné cesty ─────────
  section("chráněné cesty");
  const mustProtect = [
    "/studio",
    "/studio/",
    "/Studio",
    "/studio/knihovna",
    "/studio/x.png",
    "/api/radio/skip",
    "//api/radio/skip",
    "/api/radio/skip/",
    "/API/radio/skip",
    "/api/RADIO/Skip",
    "/api/radio/play.mp3",
    // Path traversal přes zakódované lomítko v parametru (nález kritický): Next předá routě id="../../x".
    "/api/jobs/..%2F..%2Fx",
    "/api/jobs/..%5C..%5Cpush",
    "/api/jobs/%2e%2e%2f%2e%2e%2fpackage",
    "/api/jobs/x%2F..%2F..%2F..%2Fpush",
    "/api/jobs/..%2F.studio-sessions",
    "/studio/..%2Fx",
    "/api/radio/play",
    "/api/radio/%73kip",
    "/api/%2fradio/skip",
    "/api/radio/%2e%2e/radio/skip",
    "/api/radio/./skip",
    "/studio/../api/library",
    "/player/../api/import",
    "/api\\radio\\skip",
    "/api/radio/skip;x=1",
    "/api/audio/0f8fad5b-d9cb-469f-a165-70867728950e.mp3",
    "/api/library/0f8fad5b-d9cb-469f-a165-70867728950e",
    "/api/import",
    "/api/jobs/123",
    "/api/radio/mic-ticket",
    "/api/radio/ai-dj",
    "/api/radio/ai-dj/fivem",
    "/api/radio/stats/reset",
    "/api/radio/queue/remove",
    "/api/radio/requests/voice",
    "/api/radio/test-midsong",
    "/api/radio/transition-preview",
    "/api/studio/audit",
    "/api/studio/messages",
  ];
  for (const p of mustProtect) check(`chráněná: ${p}`, guard.isProtectedPath(p));
  const mustBePublic = [
    "/",
    "/player",
    "/embed",
    "/studio/login",
    "/api/studio/login",
    "/api/radio/stream",
    "/api/radio/status",
    "/api/radio/queue",
    "/api/radio/requests",
    "/api/radio/requests/status",
    "/api/radio/request",
    "/api/radio/fivem/report",
    "/api/messages",
    "/api/suggest",
    "/api/cover",
    "/studiox",
  ];
  for (const p of mustBePublic) check(`veřejná: ${p}`, !guard.isProtectedPath(p));
  check("oblast studia: /studio/login", guard.isStudioAreaPath("/studio/login"));
  check("oblast studia: /api/studio/logout", guard.isStudioAreaPath("/api/studio/logout"));
  check("oblast studia: /player ne", !guard.isStudioAreaPath("/player"));

  // Matcher proxy musí pouštět /api a /studio vždy (i s příponou).
  const proxySrc = readFileSync(path.join(__dirname, "..", "src", "proxy.ts"), "utf8");
  check("matcher obsahuje /api/:path*", proxySrc.includes('"/api/:path*"'));
  check("matcher obsahuje /studio/:path*", proxySrc.includes('"/studio/:path*"'));

  // ───────── CSRF ─────────
  section("CSRF");
  const H = (o: Record<string, string>) => new Headers({ host: "radio.example.com", ...o });
  check("POST z cizího Origin → blok", guard.isCrossSiteRequest("POST", H({ origin: "https://evil.example" })));
  check("POST z vlastního Origin → ok", !guard.isCrossSiteRequest("POST", H({ origin: "https://radio.example.com" })));
  check("POST Origin null → blok", guard.isCrossSiteRequest("POST", H({ origin: "null" })));
  check("POST bez Origin, sec-fetch-site cross-site → blok", guard.isCrossSiteRequest("POST", H({ "sec-fetch-site": "cross-site" })));
  check("POST bez Origin a bez sec-fetch (server) → ok", !guard.isCrossSiteRequest("POST", H({})));
  check("GET z cizího Origin → ok (bez změny stavu)", !guard.isCrossSiteRequest("GET", H({ origin: "https://evil.example" })));

  // ───────── requireStudio (route handler) ─────────
  section("requireStudio");
  const base = "http://radio.example.com/api/radio/skip";
  const good = auth.createSession(password);
  const req = (o: { cookie?: string; origin?: string; xff?: string; method?: string } = {}) => {
    const headers: Record<string, string> = { host: "radio.example.com" };
    if (o.cookie) headers.cookie = o.cookie;
    if (o.origin) headers.origin = o.origin;
    if (o.xff) headers["x-forwarded-for"] = o.xff;
    return new Request(base, { method: o.method ?? "POST", headers });
  };
  const cookie = `other=1; ${auth.STUDIO_COOKIE}=${good}`;
  check("s platnou cookie → povoleno", (await guard.requireStudio(req({ cookie, origin: "http://radio.example.com" }))) === null);
  check("bez cookie → 401", (await guard.requireStudio(req()))?.status === 401);
  check(
    "padělaná cookie → 401",
    (await guard.requireStudio(req({ cookie: `${auth.STUDIO_COOKIE}=${forged}` })))?.status === 401,
  );
  check(
    "cizí Origin i s cookie → 403",
    (await guard.requireStudio(req({ cookie, origin: "https://evil.example" })))?.status === 403,
  );
  const denied = await guard.requireStudio(req());
  check("odpověď má Cache-Control: no-store", denied?.headers.get("cache-control") === "no-store");

  env.STUDIO_ALLOWED_IPS = "203.0.113.7";
  check("allowlist bez TRUST_PROXY → 404 (fail-closed)", (await guard.requireStudio(req({ cookie })))?.status === 404);
  env.TRUST_PROXY = "xff";
  check("allowlist: povolená IP → ok", (await guard.requireStudio(req({ cookie, xff: "203.0.113.7" }))) === null);
  check("allowlist: cizí IP → 404", (await guard.requireStudio(req({ cookie, xff: "198.51.100.1" })))?.status === 404);
  delete env.STUDIO_ALLOWED_IPS;
  delete env.TRUST_PROXY;

  const realPassword = env.STUDIO_PASSWORD;
  const realEnv = env.NODE_ENV;
  env.NODE_ENV = "production";
  env.STUDIO_PASSWORD = "change-me";
  const origWarn = console.warn;
  console.warn = () => {};
  check("produkce + slabé heslo → 503", (await guard.requireStudio(req({ cookie })))?.status === 503);
  delete env.STUDIO_PASSWORD;
  check("produkce + chybějící heslo → 503 (ne otevřeno)", (await guard.requireStudio(req()))?.status === 503);
  console.warn = origWarn;
  env.NODE_ENV = realEnv;
  env.STUDIO_PASSWORD = realPassword;

  // ───────── broker ─────────
  section("broker");
  const broker = await import("../src/lib/broker-auth");
  check("broker token: shoda", broker.brokerTokenMatches("abc", "abc"));
  check("broker token: neshoda", !broker.brokerTokenMatches("abd", "abc"));
  check("broker token: jiná délka", !broker.brokerTokenMatches("abcd", "abc"));

  // ───────── cookie parser ─────────
  section("cookie");
  check("readCookie najde hodnotu", auth.readCookie("a=1; studio_session=xyz; b=2", "studio_session") === "xyz");
  check("readCookie nenajde prefix-shodu", auth.readCookie("xstudio_session=xyz", "studio_session") === undefined);
}

main()
  .catch((err) => {
    failed++;
    console.error("Test spadl:", err);
  })
  .finally(() => {
    try {
      rmSync(stateDir, { recursive: true, force: true });
    } catch {
      // nevadí
    }
    console.log(`\n${passed} OK, ${failed} chyb`);
    process.exit(failed ? 1 : 0);
  });
