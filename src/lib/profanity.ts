/**
 * Filtr textů od posluchačů (CZ + EN): vulgarity, odkazy, kontakty, reklama.
 * Moderátor přání schvaluje, ale do éteru (AI moderátor, otázka dne) smí jen
 * text, který projde `isAirSafe` — proto normalizace proti obcházení
 * (azbuka, leet, neviditelné znaky, „k u r v a“, „kkurva“, „example tečka cz“…).
 */

// ───────── normalizace ─────────

/** Vizuálně podobné znaky (azbuka, řečtina, latinka se škrtem) → latinka. */
const VISUAL: Record<string, string> = {
  // azbuka
  а: "a", в: "b", е: "e", ё: "e", є: "e", з: "z", і: "i", ї: "i", ј: "j", к: "k", м: "m",
  н: "h", о: "o", п: "n", р: "p", с: "c", т: "t", у: "y", х: "x", ѕ: "s", ԁ: "d", ԛ: "q",
  ԝ: "w", г: "r", и: "u", ь: "b", ъ: "b", ш: "w", щ: "w", ц: "u", л: "n", д: "d", ы: "bi",
  // řečtina
  α: "a", β: "b", γ: "y", δ: "d", ε: "e", ζ: "z", η: "n", ι: "i", κ: "k", μ: "u", ν: "v",
  ο: "o", ρ: "p", σ: "o", ς: "c", τ: "t", υ: "u", χ: "x", ω: "w", ϲ: "c", ϳ: "j",
  // latinka, kterou NFD nerozloží
  ı: "i", ł: "l", ø: "o", đ: "d", ħ: "h", ŧ: "t", ß: "ss", æ: "ae", œ: "oe", ð: "d", þ: "p",
  ɡ: "g", ɑ: "a", ɩ: "i", ʀ: "r", ꞵ: "b",
};

/** Přepis podle výslovnosti („курва“ = kurva, „хуй“ = chuj). */
const PHONETIC: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", ґ: "g", д: "d", е: "e", ё: "e", є: "e", ж: "z", з: "z",
  и: "i", і: "i", ї: "i", й: "j", ј: "j", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p",
  р: "r", с: "s", т: "t", у: "u", ф: "f", х: "ch", ц: "c", ч: "c", ш: "s", щ: "s", ъ: "",
  ы: "y", ь: "", э: "e", ю: "ju", я: "ja",
  α: "a", β: "b", γ: "g", δ: "d", ε: "e", ζ: "z", η: "i", θ: "th", ι: "i", κ: "k", λ: "l",
  μ: "m", ν: "n", ξ: "x", ο: "o", π: "p", ρ: "r", σ: "s", ς: "s", τ: "t", υ: "y", φ: "f",
  χ: "ch", ψ: "ps", ω: "o",
  ı: "i", ł: "l", ø: "o", đ: "d", ħ: "h", ŧ: "t", ß: "ss", æ: "ae", œ: "oe", ð: "d", þ: "th",
};

/** Leetspeak — jen hned vedle písmene („k0k0t“, „$hit“), samotná čísla („5 minut“) zůstanou. */
const LEET_VISUAL: Record<string, string> = {
  "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "9": "g",
  "@": "a", $: "s", "!": "i", "€": "e", "|": "l",
};
const LEET_PHONETIC: Record<string, string> = { ...LEET_VISUAL, "1": "i", "|": "i" };

type Variant = "visual" | "phonetic";
type Mapped = { s: string; from: number[] };

const INVISIBLE = /^[\p{Cf}\p{M}]+$/u;
const isLetter = (ch: string | undefined) => !!ch && /\p{L}/u.test(ch);

/**
 * Text → malá latinka bez diakritiky (jedna varianta homoglyfů).
 * `from[k]` = index znaku (code pointu) originálu, ze kterého k-tý znak vznikl.
 */
function mapText(text: string, variant: Variant, useLeet = true): Mapped {
  const cps = Array.from(text);
  // Viditelné znaky (bez Cf a kombinujících značek) — kvůli sousedům u leetspeaku.
  const vis: number[] = [];
  const nf: string[] = cps.map((cp) => cp.normalize("NFKC").toLowerCase());
  for (let i = 0; i < cps.length; i++) if (nf[i] && !INVISIBLE.test(nf[i]!)) vis.push(i);
  const pos = new Map(vis.map((idx, k) => [idx, k]));
  const table = variant === "visual" ? VISUAL : PHONETIC;
  const leet = variant === "visual" ? LEET_VISUAL : LEET_PHONETIC;
  let s = "";
  const from: number[] = [];
  for (let i = 0; i < cps.length; i++) {
    const k = pos.get(i);
    if (k === undefined) continue; // neviditelný znak (měkký spojovník, zero-width…)
    const prev = vis[k - 1] !== undefined ? nf[vis[k - 1]!] : undefined;
    const next = vis[k + 1] !== undefined ? nf[vis[k + 1]!] : undefined;
    for (const c of nf[i]!) {
      if (INVISIBLE.test(c)) continue;
      let out: string;
      const l = useLeet ? leet[c] : undefined;
      // „!“ jen uvnitř slova („sh!t“), jinak by „kurva!“ → „kurvai“.
      if (l && (c === "!" ? isLetter(prev) && isLetter(next) : isLetter(prev) || isLetter(next))) out = l;
      else out = table[c] ?? c;
      out = out.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
      for (const o of out) {
        s += o;
        from.push(i);
      }
    }
  }
  return { s, from };
}

/** Malá písmena bez diakritiky a neviditelných znaků, vizuální homoglyfy → latinka, bez leetu (pro odkazy a blocklist). */
export function foldText(text: string): string {
  return mapText(text, "visual", false).s;
}

// ───────── vulgarity ─────────

/** Kořeny kdekoli ve slově („zkurvený“, „rozkurvit“, „kurevník“, „motherfucker“). */
const ANYWHERE = [
  // čeština / slovenština
  "kurv", "kurev", "kokot", "curak", "zmrd", "pizd", "prdel", "hovn", "debil", "kreten", "hajzl",
  "picus", "picovin", "buzerant", "cigan",
  // ruština (přepis)
  "cikan", "chuj", "bljad", "blyat", "bljat",
  // angličtina
  "fuck", "shit", "bitch", "asshole", "nigg", "faggot", "whore", "motherf",
];

/** Předpony, se kterými se kořen hledá na začátku slova („dojebat“, „vysrat“, „nasraný“). */
const PREFIX = "(?:do|na|nad|ne|nej|o|ob|od|ode|po|pod|pre|pri|pro|roz|u|v|vy|vz|z|za|ze|se)*";
/** Kořeny jen na začátku slova (po předponách) — uprostřed by chytaly běžná slova (smrdí, sranda). */
const PREFIXED = [
  "jeb", "mrd", "srat", "srac", "sral", "sran(?!d)", "suk(?:at|al|an|ac)", "buzn", "ebat", "eban", "ebal", "cunt", "slut",
];
const PREFIXED_RE = new RegExp(`^${PREFIX}(?:${PREFIXED.join("|")})`);

/** Slova, která jsou nadávkou jen celá (jinak „pick“, „fagot“, „negroni“, „Dickens“). Hodnota = kolik písmen smí následovat. */
const SHORT_ROOTS: Record<string, number> = {
  pica: 0, pico: 0, pice: 0, pici: 0, picu: 0, picou: 0,
  devka: 0, devko: 0, devky: 0, devce: 0,
  negr: 2, dick: 1, fag: 1, suka: 0, retard: 0, retards: 0, retarded: 0,
};

/** Běžná slova, která by kořeny chytaly omylem. */
const WHITELIST = new Set([
  "shiitake", "shitake", "kokotice", "scunthorpe", "penistone", "cockburn",
]);

const hasDouble = (s: string) => /(.)\1/.test(s);

function isBadWord(word: string): boolean {
  if (word.length < 3) return false;
  // „kkurva“, „fuuuck“ → kurva, fuck; „asssshole“ → asshole (zdvojené písmeno v kořeni zůstane).
  const c1 = word.replace(/(.)\1+/g, "$1");
  const c2 = word.replace(/(.)\1{2,}/g, "$1$1");
  if (WHITELIST.has(word) || WHITELIST.has(c1) || WHITELIST.has(c2)) return false;
  for (const root of ANYWHERE) {
    if (hasDouble(root) ? c2.includes(root) || word.includes(root) : c1.includes(root)) return true;
  }
  if (PREFIXED_RE.test(c1) || PREFIXED_RE.test(c2)) return true;
  for (const form of new Set([word, c1, c2])) {
    for (const [root, extra] of Object.entries(SHORT_ROOTS)) {
      if (form.startsWith(root) && form.length <= root.length + extra) return true;
    }
  }
  return false;
}

type Candidate = { word: string; start: number; end: number };

/** Slova k ověření: tokeny, slepené části („ku-rva“) a řady jednotlivých písmen („k u r v a“). */
function candidates(s: string): Candidate[] {
  const tokens: { start: number; end: number }[] = [];
  const re = /[a-z]+/g;
  for (const m of s.matchAll(re)) tokens.push({ start: m.index, end: m.index + m[0].length });
  const out: Candidate[] = tokens.map((t) => ({ word: s.slice(t.start, t.end), start: t.start, end: t.end }));
  const gap = (a: { end: number }, b: { start: number }) => s.slice(a.end, b.start);
  // Části slepené interpunkcí bez mezery („ku-rva“, „ku.rva“, „ku*rva“).
  for (let i = 0; i < tokens.length; i++) {
    let j = i;
    while (j + 1 < tokens.length && /^[^\s]{1,3}$/.test(gap(tokens[j]!, tokens[j + 1]!))) j++;
    if (j > i) {
      for (let k = i + 1; k <= j; k++) {
        const word = tokens.slice(i, k + 1).map((t) => s.slice(t.start, t.end)).join("");
        out.push({ word, start: tokens[i]!.start, end: tokens[k]!.end });
      }
      i = j;
    }
  }
  // Jednotlivá písmena oddělená mezerami / tečkami („k u r v a“, „f.u.c.k“) — aspoň 3 za sebou.
  for (let i = 0; i < tokens.length; i++) {
    const len1 = (t: { start: number; end: number }) => t.end - t.start === 1;
    if (!len1(tokens[i]!)) continue;
    let j = i;
    while (j + 1 < tokens.length && len1(tokens[j + 1]!) && /^[^a-z]{1,3}$/.test(gap(tokens[j]!, tokens[j + 1]!))) j++;
    if (j - i >= 2) {
      // Všechny souvislé úseky aspoň 3 písmen („a k u r v a“ → i „kurva“).
      for (let a = i; a <= j - 2; a++)
        for (let b = a + 2; b <= Math.min(j, a + 12); b++)
          out.push({
            word: tokens.slice(a, b + 1).map((t) => s[t.start]).join(""),
            start: tokens[a]!.start,
            end: tokens[b]!.end,
          });
    }
    i = j;
  }
  return out;
}

export type FilterResult = { text: string; flagged: boolean };

/** Nahradí sprostá slova hvězdičkami (první písmeno zůstane). */
export function censor(text: string): FilterResult {
  const chars = Array.from(text);
  let flagged = false;
  const masked = new Set<number>();
  for (const variant of ["visual", "phonetic"] as const) {
    const { s, from } = mapText(text, variant);
    for (const c of candidates(s)) {
      if (!isBadWord(c.word)) continue;
      flagged = true;
      const a = from[c.start]!;
      const b = from[c.end - 1]!;
      for (let i = a + 1; i <= b; i++) masked.add(i);
    }
  }
  for (const i of masked) if (chars[i] && !/\s/.test(chars[i]!)) chars[i] = "*";
  return { text: chars.join(""), flagged };
}

/** Obsahuje text vulgaritu (i obfuskovanou)? */
export function containsProfanity(text: string): boolean {
  return censor(text).flagged;
}

// ───────── odkazy, kontakty ─────────

/** TLD, které se v běžném textu za tečkou skoro nevyskytují. */
const TLDS = [
  "cz", "sk", "com", "net", "org", "eu", "io", "gg", "tv", "ly", "xyz", "shop", "store", "online",
  "site", "website", "app", "dev", "info", "biz", "pro", "club", "top", "live", "link", "click",
  "fun", "space", "tech", "cloud", "ru", "ua", "pl", "uk", "fr", "nl", "hu", "ro", "bg", "hr",
  "rs", "ch", "lt", "lv", "ee", "fi", "dk", "cn", "jp", "kr", "au", "br", "mx", "fm", "cc", "ws",
  "su", "vip", "win", "bet", "casino", "porn", "sex", "xxx", "tk", "ml", "ga", "cf", "gq", "pw",
  "mobi", "page", "blog", "news", "email", "media", "social", "chat", "zone", "world", "today",
  "life", "lol", "icu", "cyou", "rest", "bar", "best", "buzz", "monster", "sbs", "cfd", "gl", "ai",
  "gov", "edu", "int", "tel", "travel", "music", "radio", "stream", "video", "games", "game",
  "network", "digital", "agency", "company", "eus", "de",
];
/** TLD, které jsou zároveň běžná slova („to“, „me“, „co“, „se“…) — jen na konci textu nebo s „/“. */
const AMBIGUOUS_TLDS = [
  "to", "me", "co", "it", "be", "in", "us", "no", "se", "si", "do", "ne", "ni", "mu", "my", "jo",
  "ma", "na", "by", "za", "ve", "am", "is", "as", "an", "es", "ca", "li", "pa", "so", "tu", "ty",
  "at",
];
const tld = (xs: string[]) => xs.slice().sort((a, b) => b.length - a.length).join("|");
const DOMAIN_RE = new RegExp(`(?<![a-z0-9])[a-z0-9][a-z0-9-]*(?:\\.[a-z0-9-]+)*\\.(?:${tld(TLDS)})(?![a-z0-9])`);
const DOMAIN_AMBIG_RE = new RegExp(
  `(?<![a-z0-9])[a-z0-9][a-z0-9-]*\\.(?:${tld(AMBIGUOUS_TLDS)})(?=\\s*[/:]|[\\s!?.,)]*$)`,
);
/** „discord gg/abc“, „example cz/neco“ — adresa s cestou, jen oddělená mezerou. */
const SPACED_PATH_RE = new RegExp(`(?<![a-z0-9])[a-z0-9-]{2,}\\s+(?:${tld([...TLDS, ...AMBIGUOUS_TLDS])})\\s*/\\s*[a-z0-9]`);
const INVITE_RE = /\bdiscord(?:app)?\s*[./]?\s*(?:gg|com|me|io)\b|\bdiscord\s*\/|\bt\.me\b|\bwa\.me\b/;
const URL_RE = /\bhttps?\b|:\/\/|\bwww\b/;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/;
const HANDLE_RE = /(?:^|[^a-z0-9._%+-])@[a-z0-9_][a-z0-9_.]{1,}/;

/** Text pro hledání adres: tečky slovem a závorkami → „.“, mezery kolem tečky pryč. */
function linkNorm(text: string): string {
  return foldText(text)
    .replace(/[。｡．․﹒]/g, ".")
    .replace(/\s*[([{]\s*(?:dot|tecka|\.)\s*[)\]}]\s*/g, ".")
    .replace(/\s+(?:dot|tecka|teckou)\s+/g, ".")
    .replace(/\s+\.\s+/g, ".")
    .replace(/\s*[([{]\s*(?:at|zavinac)\s*[)\]}]\s*/g, "@")
    .replace(/\s+zavinac\s+/g, "@");
}

/** Telefonní číslo (aspoň 9 číslic, mezery/pomlčky/tečky smí). Řada roků („1999 2000 2001“) se nepočítá. */
export function containsPhone(text: string): boolean {
  const t = foldText(text);
  for (const m of t.matchAll(/(?:\+|00)?\d(?:[\s./()-]{0,2}\d){8,}/g)) {
    const groups = m[0].split(/[^\d]+/).filter(Boolean);
    if (groups.length > 1 && groups.every((g) => /^(?:19|20)\d\d$/.test(g))) continue;
    if (m[0].replace(/\D/g, "").length >= 9) return true;
  }
  return false;
}

/** Odkaz, adresa webu (i slovně), pozvánka na Discord, e-mail, @účet nebo telefon. */
export function containsLink(text: string): boolean {
  const t = linkNorm(text);
  return (
    URL_RE.test(t) ||
    DOMAIN_RE.test(t) ||
    DOMAIN_AMBIG_RE.test(t) ||
    SPACED_PATH_RE.test(t) ||
    INVITE_RE.test(t) ||
    EMAIL_RE.test(t) ||
    HANDLE_RE.test(t) ||
    containsPhone(text)
  );
}

// ───────── reklama / politika ─────────

/** Výchozí blocklist frází do éteru (krátký; RADIO_AIR_BLOCKLIST přidává, „-fráze“ výchozí ruší). */
const DEFAULT_BLOCKLIST = [
  "volte", "kupte", "kupujte", "slevovy kod", "slevový kód", "promo kod", "sleva", "slevu",
  "zdarma ziskej", "ziskejte zdarma", "zdarma získej", "přihlas se na", "prihlaste se na",
  "registruj se", "http", "www",
];

let blockCache: { env: string | undefined; list: RegExp[]; labels: string[] } | null = null;

function blocklist(): { list: RegExp[]; labels: string[] } {
  const env = process.env.RADIO_AIR_BLOCKLIST;
  if (blockCache && blockCache.env === env) return blockCache;
  const extra = (env ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const removed = new Set(extra.filter((x) => x.startsWith("-")).map((x) => foldText(x.slice(1)).trim()));
  const phrases = [...new Set([...DEFAULT_BLOCKLIST, ...extra.filter((x) => !x.startsWith("-"))].map((x) => foldText(x).trim()))]
    .filter((x) => x && !removed.has(x));
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  blockCache = {
    env,
    labels: phrases,
    list: phrases.map((p) => new RegExp(`(?<![a-z0-9])${esc(p)}(?![a-z0-9])`)),
  };
  return blockCache;
}

/** První fráze z blocklistu, která v textu je (null = žádná). */
export function blockedPhrase(text: string): string | null {
  const t = foldText(text).replace(/\s+/g, " ");
  const { list, labels } = blocklist();
  for (let i = 0; i < list.length; i++) if (list[i]!.test(t)) return labels[i]!;
  return null;
}

// ───────── finální kontrola před vysíláním ─────────

export type AirCheck = { ok: boolean; reasons: string[] };

/**
 * Smí text do éteru? Vulgarity, odkazy/kontakty/telefon a reklamní fráze.
 * `allow` = známé řetězce (názvy písniček, interpreti, stanice), které se před kontrolou vyjmou.
 */
export function airSafeText(text: string, opts: { allow?: (string | null | undefined)[] } = {}): AirCheck {
  let t = text;
  for (const a of opts.allow ?? []) {
    const s = a?.trim();
    if (!s || s.length < 2) continue;
    t = t.replace(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu"), " ");
  }
  const reasons: string[] = [];
  if (containsProfanity(t)) reasons.push("vulgarita");
  if (containsPhone(t)) reasons.push("telefonní číslo");
  else if (containsLink(t)) reasons.push("odkaz nebo kontakt");
  const b = blockedPhrase(t);
  if (b) reasons.push(`zakázaná fráze „${b}“`);
  return { ok: !reasons.length, reasons };
}

export function isAirSafe(text: string, opts: { allow?: (string | null | undefined)[] } = {}): boolean {
  return airSafeText(text, opts).ok;
}

// ───────── úklid vstupu ─────────

/** Úklid vstupu: ořez, jedna mezera, bez řídicích a neviditelných znaků, max. délka. */
export function cleanInput(raw: unknown, maxLength: number): string {
  if (typeof raw !== "string") return "";
  return Array.from(
    raw
      .replace(/[\p{Cf}]/gu, "")
      .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, maxLength)
    .join("");
}
