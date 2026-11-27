/**
 * Jednotný styl názvů skladeb („house style“) — čistá funkce, bez závislostí.
 *
 *  1. Verzové přívěsky (sped up / techno / nightcore / slowed …) → vždy `Název (Techno Sped Up)`:
 *     závorka, Title Case, bez pomlčky, bez „Version“/„Official“/roku.
 *  2. Názvy psané samými VELKÝMI → Title Case (zachová apostrofy, malá spojková slova,
 *     akronymy z allowlistu, tokeny s číslicemi/tečkami/$ apod., češtinu s diakritikou).
 *  3. Mezery, pomlčky, uvozovky se sjednotí. Remix se jménem remixéra („- Tiësto Remix“, „- FISHER Rework“,
 *     „(Olodum Mix)“) → `Název (Remix)`; „Radio Edit“, „Extended Mix“, live … se nemění.
 *  4. Dovětky „(feat. X)“, „[ft. X]“, „(with X)“, „(prod. X)“, „- feat. X“ se odstraní (interpret je v poli artist).
 *
 * Idempotentní: cleanTitle(cleanTitle(x)) === cleanTitle(x). Nikdy nevrací prázdný řetězec.
 */

/** Kanonické „příchutě“ verzového přívěsku. */
type Flavour = "Techno" | "Hypertechno" | "Tekkno" | "Sped Up" | "Slowed" | "Slowed Down" | "Reverb" | "Nightcore" | "Remix";

/** Slova, která se v přívěsku zahodí (nemají význam navíc). */
const SUFFIX_FILLER = new Set(["official", "version", "single", "mix", "edit"]);

/**
 * Rozebere vnitřek přívěsku na kanonické části. Vrátí null, když v něm je cokoli jiného
 * (jméno remixéra, „Radio Edit“ …) — takové přívěsky se nechají být.
 */
function parseFlavour(inner: string): string | null {
  const raw = inner
    .toLowerCase()
    .replace(/[+&]/g, " + ")
    .replace(/[^a-z0-9+\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const words = raw.filter((w) => !/^(19|20)\d\d$/.test(w));
  const parts: Flavour[] = [];
  let hasFlavour = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const n = words[i + 1];
    if (SUFFIX_FILLER.has(w)) {
      // „mix“/„edit“ samotné (Radio Mix) bez příchuti by přívěsek stejně neprošlo; tady jen zahazujeme.
      continue;
    }
    if (w === "hyper" && n === "techno") {
      parts.push("Hypertechno");
      hasFlavour = true;
      i++;
    } else if (w === "hypertechno") {
      parts.push("Hypertechno");
      hasFlavour = true;
    } else if (w === "techno") {
      parts.push("Techno");
      hasFlavour = true;
    } else if (w === "tekkno") {
      parts.push("Tekkno");
      hasFlavour = true;
    } else if ((w === "sped" || w === "speed") && n === "up") {
      parts.push("Sped Up");
      hasFlavour = true;
      i++;
    } else if (w === "spedup" || w === "speedup") {
      parts.push("Sped Up");
      hasFlavour = true;
    } else if (w === "slowed") {
      hasFlavour = true;
      // slowed + reverb / slowed and reverb / slowed reverb
      let j = i + 1;
      if (words[j] === "+" || words[j] === "and") j++;
      if (words[j] === "reverb") {
        parts.push("Slowed", "Reverb");
        i = j;
      } else if (n === "down") {
        parts.push("Slowed Down");
        i++;
      } else {
        parts.push("Slowed");
      }
    } else if (w === "reverb") {
      parts.push("Reverb");
      hasFlavour = true;
    } else if (w === "nightcore") {
      parts.push("Nightcore");
      hasFlavour = true;
    } else if (w === "remix") {
      parts.push("Remix");
    } else {
      return null;
    }
  }
  if (!hasFlavour || !parts.length) return null;
  // „Slowed“ + „Reverb“ → „Slowed + Reverb“
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === "Slowed" && parts[i + 1] === "Reverb") {
      out.push("Slowed + Reverb");
      i++;
    } else {
      out.push(parts[i]!);
    }
  }
  return out.join(" ");
}

/** Akronymy / zkratky, které zůstanou VELKÝMI i uvnitř názvu psaného velkými. */
const KEEP_UPPER = new Set([
  "DJ", "MC", "TV", "USA", "UK", "US", "EU", "OK", "II", "III", "IV", "VI", "VII", "VIII", "IX", "XI", "XII",
  "NYC", "LA", "DC", "ABC", "BBC", "UFO", "CD", "ID", "GTA", "FM", "AM", "PM", "IDGAF", "OMG", "WTF", "LOL",
  "XXX", "BPM", "AC", "ACDC", "NF", "MGMT", "KO", "SOS", "VIP", "DNA", "HIV", "ASAP", "RIP", "BMW", "MTV", "ATM",
]);

/** Spojky a předložky malým písmem (kromě prvního a posledního slova). */
const SMALL_WORDS = new Set([
  "of", "or", "to", "the", "a", "an", "and", "in", "on", "at", "for", "by", "vs", "feat", "ft", "with", "from",
  "as", "but", "nor", "so", "yet", "up", "off",
]);

function capitalizeWord(word: string): string {
  const lower = word.toLocaleLowerCase();
  const first = [...lower][0] ?? "";
  return first.toLocaleUpperCase() + lower.slice(first.length);
}

/** Title Case jednoho tokenu (bez okolních mezer). `forceCap` = první/poslední slovo. */
function caseToken(token: string, forceCap: boolean): string {
  // Okolní interpunkce (závorky, uvozovky, ! ? , …) nech být, upravuj jádro.
  const m = /^([^\p{L}\p{N}$@#&+*/]*)(.*?)([^\p{L}\p{N}$@#&+*/.]*\.?)$/u.exec(token);
  if (!m) return token;
  const [, pre, core, post] = m as unknown as [string, string, string, string];
  if (!core) return token;
  // Token s číslicí, $ @ # & + * / nebo vnitřní tečkou (K.O., M.I.A., CA$H, PET3R) — záměrná stylizace.
  if (/[\d$@#&+*/]/.test(core) || /\p{L}\.\p{L}/u.test(core)) return token;
  const bare = core.replace(/['’.-]/g, "");
  if (KEEP_UPPER.has(bare.toUpperCase()) && core === core.toUpperCase()) return token;
  // Spojovník: každá část zvlášť (Spider-Man).
  const cased = core
    .split("-")
    .map((part, i) => {
      const lower = part.toLocaleLowerCase();
      if (!forceCap && i === 0 && SMALL_WORDS.has(lower)) return lower;
      // I'M → I'm, DON'T → Don't, O'CLOCK → O'clock, LOVIN' → Lovin'
      return capitalizeWord(part);
    })
    .join("-");
  return `${pre}${cased}${post}`;
}

/** Jsou všechna písmena latinková a žádné není malé (a aspoň jedno velké)? */
function isAllCaps(text: string): boolean {
  if (/\p{Ll}/u.test(text)) return false;
  if (!/\p{Lu}/u.test(text)) return false;
  // Jen latinka (čeština s diakritikou ok); řečtina/azbuka/CJK se nemění.
  const letters = text.match(/\p{L}/gu) ?? [];
  return letters.every((l) => /\p{Script=Latin}/u.test(l));
}

function titleCaseAllCaps(text: string): string {
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  const tokens = text.split(" ");
  const words = tokens.filter((t) => /\p{L}/u.test(t));
  // Jediné krátké slovo/zkratka („AKM“, „K.O.“) — nelze poznat záměr, nech.
  if (letters < 4 && words.length <= 1) return text;
  const firstIdx = tokens.findIndex((t) => /\p{L}/u.test(t));
  let lastIdx = -1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (/\p{L}/u.test(tokens[i]!)) {
      lastIdx = i;
      break;
    }
  }
  return tokens
    .map((t, i) => {
      // Po pomlčce / dvojtečce / otevírací závorce začíná nová „fráze“ (velké písmeno).
      const prev = tokens[i - 1] ?? "";
      const startsPhrase = /^[-–:]$/.test(prev) || /[:]$/.test(prev) || /^[([]/.test(t);
      const credit = /^[([]?(feat|ft|vs|featuring)\.?$/i.test(t);
      return caseToken(t, i === firstIdx || i === lastIdx || (startsPhrase && !credit));
    })
    .join(" ");
}

function normalizeBasics(title: string): string {
  return title
    .replace(/[  -   　]/g, " ")
    .replace(/[​-‍﻿]/g, "")
    .replace(/[‘’´`ʼ]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/\s+[–—]\s+/g, " - ")
    .replace(/\s+-\s+/g, " - ")
    .replace(/([([])\s+/g, "$1")
    .replace(/\s+([)\]])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Obecné pojmenování verze — nejde o remix s cizím jménem („Radio Edit“, „Extended Mix“ zůstanou). */
const GENERIC_VERSION_WORDS = new Set([
  "radio", "extended", "original", "club", "album", "single", "dub", "instrumental", "short", "long", "main",
  "clean", "explicit", "acoustic", "live", "video", "vocal", "full", "night", "day", "version", "official",
]);

/**
 * Remix se jménem remixéra („Tiësto Remix“, „FISHER Rework“, „Olodum Mix“, „Hypaton Remix“) → jen „Remix“.
 * Jméno remixéra je už v poli artist; v názvu by se verze lišily jen šumem. Vrací null, když to remix není.
 */
function remixFlavour(inner: string): string | null {
  const t = inner.trim().replace(/\s+/g, " ");
  if (/(?:^|\s)(?:remix|rework|reworked|bootleg|refix|flip|rmx|re-edit)$/iu.test(t)) return "Remix";
  const m = /^(.+?)\s+(?:mix|edit|vip)$/iu.exec(t);
  if (m) {
    const first = m[1]!.toLowerCase().split(" ");
    if (!first.some((w) => GENERIC_VERSION_WORDS.has(w)) && !/\d/.test(m[1]!)) return "Remix";
  }
  return null;
}

/** Odtrhne verzový přívěsek: „Base - X“, „Base - (X)“, „Base (X)“, „Base [X]“. */
function splitSuffix(title: string): { base: string; flavour: string } | null {
  const forms: RegExp[] = [
    /^(.+)\s+-\s+[([]?([^()[\]]+?)[)\]]?$/u,
    /^(.+?)\s*[([]([^()[\]]+)[)\]]$/u,
  ];
  for (const re of forms) {
    const m = re.exec(title);
    if (!m) continue;
    const flavour = parseFlavour(m[2]!) ?? remixFlavour(m[2]!);
    const base = m[1]!.trim();
    if (flavour && base) return { base, flavour };
  }
  return null;
}

/**
 * Dovětky o hostujících interpretech: „(feat. X)“, „[ft. X, Y]“, „(featuring X)“, „(with X)“,
 * „(prod. X)“ a „- feat. X“ (pomlčková přípona jen když začíná feat./ft./featuring/prod.).
 * „with“ se bere jen v závorce — „Dance with Somebody“, „Stay With Me“ zůstanou.
 * Interpret je vidět v poli artist, v názvu je to zbytečný šum.
 */
const FEAT_BRACKET = /\s*[([]\s*(?:(?:feat|ft)\b\.?|featuring\b|with\s|prod(?:\.|\s+by\b))[^()[\]]*[)\]]/giu;
const FEAT_DASH = /\s+-\s+(?:(?:feat|ft)\b\.?|featuring\b|prod(?:\.|\s+by\b))\s*[^]*?(?=\s+-\s+|$)/giu;

/** Zdroj soundtracku v závorce: „[From GTAVI: Original Score]“, „(From "Barbie The Album")“, „(Original Motion Picture Soundtrack)“. */
const SOURCE_BRACKET = /\s*[([]\s*(?:from\s|music\s+from\b|original\s+(?:motion\s+picture\s+)?(?:soundtrack|score)\b|soundtrack\b)[^()[\]]*[)\]]/giu;

/** Zdroj za pomlčkou: „- From the Film "Pretty Woman"“, „- From "Barbie"“. */
const SOURCE_DASH = /\s+-\s+from\s+[^]*?(?=\s+-\s+|$)/giu;
/** Pojmenovaná rádiová verze za pomlčkou: „- Gabry Ponte Ice Pop Radio“ (prosté „- Radio Edit“ zůstává). */
const NAMED_RADIO_DASH = /\s+-\s+(?!radio\b)[^-]*?\S\s+radio$/iu;

function stripFeaturing(title: string): string {
  const out = normalizeBasics(
    title
      .replace(FEAT_BRACKET, " ")
      .replace(SOURCE_BRACKET, " ")
      .replace(FEAT_DASH, " ")
      .replace(SOURCE_DASH, " ")
      .replace(NAMED_RADIO_DASH, " "),
  );
  // Nikdy nezahodit celý název (např. „(feat. X)“ samotné).
  return out || title;
}

/** Hlavní vstup: jednotný název skladby. */
export function cleanTitle(title: string): string {
  if (typeof title !== "string") return title;
  const input = stripFeaturing(normalizeBasics(title));
  if (!input) return title.trim() || title;

  let base = input;
  let flavour: string | null = null;
  const split = splitSuffix(input);
  if (split) {
    base = split.base;
    flavour = split.flavour;
  }

  // Případné další závorkové přívěsky (feat.) zůstanou součástí základu, takže když je CELÝ
  // základ velkými, převede se i s nimi.
  if (isAllCaps(base)) base = titleCaseAllCaps(base);

  const out = flavour ? `${base} (${flavour})` : base;
  return out || title;
}

/** Který pravidlový „tag“ změnil název — pro report. */
export function titleStyleRules(before: string): string[] {
  const rules: string[] = [];
  const norm = normalizeBasics(before);
  if (norm !== before) rules.push("whitespace/quotes/dash");
  const basics = stripFeaturing(norm);
  if (basics !== norm) rules.push("feat-strip");
  const split = splitSuffix(basics);
  if (split) rules.push(`suffix:${split.flavour}`);
  if (isAllCaps(split ? split.base : basics)) rules.push("all-caps");
  return rules;
}
