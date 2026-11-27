import type { AiHost, HostGender, HostWorld } from "@/lib/ai-dj";

/**
 * Profil AI moderátora — čisté funkce bez závislostí na Node (sdílí je broadcaster i studio).
 */

/** Limity délek profilu (formulář ve studiu i kontrola na serveru). */
export const HOST_LIMITS = {
  spoken: 40,
  nickname: 40,
  vocative: 40,
  bio: 300,
  traits: 120,
  quirk: 80,
  quirks: 5,
  relation: 40,
  relationNote: 120,
  relations: 8,
  fivemCity: 60,
  fivemServer: 80,
  fivemContext: 3000,
} as const;

/** Svět moderátora (staré záznamy bez pole = rádio). */
export function hostWorld(h: Pick<AiHost, "world">): HostWorld {
  return h.world === "fivem" ? "fivem" : "radio";
}

/** Moderátoři jednoho světa (rádio = vše kromě FiveM). */
export function hostsOfWorld<T extends Pick<AiHost, "world">>(hosts: T[], world: HostWorld): T[] {
  return hosts.filter((h) => hostWorld(h) === world);
}

const VOWEL_END = /[aeiouyáéíóúůýě]$/i;
const SOFT_END = /[šžčřcjďťňsxz]$/i;

/** 5. pád jednoho slova jména podle běžných pravidel (Zdenda → Zdendo, Josef → Josefe, Tomáš → Tomáši). */
function vocativeWord(w: string, gender: HostGender | undefined): string {
  // Zkratky a přezdívky velkými písmeny (DJ, MC) se neskloňují.
  if (w.length < 2 || !/\p{Ll}/u.test(w)) return w;
  if (w.toLowerCase() === "jan") return `${w.slice(0, 1)}ene`;
  if (/a$/i.test(w)) return `${w.slice(0, -1)}o`;
  if (VOWEL_END.test(w)) return w;
  // Ženská jména na souhlásku (Dagmar, Ester) se v 5. pádě nemění.
  if (gender === "f") return w;
  // Zdeněk → Zdeňku, Luděk → Luďku.
  const soft = /([ndt])ěk$/i.exec(w);
  if (soft) return `${w.slice(0, -3)}${{ n: "ň", d: "ď", t: "ť" }[soft[1]!.toLowerCase() as "n" | "d" | "t"]}ku`;
  if (/[^aeiouyáéíóúůý]ek$/i.test(w)) return `${w.slice(0, -2)}ku`;
  if (/(?:k|g|h)$/i.test(w)) return `${w}u`;
  if (/iel$/i.test(w)) return `${w}i`;
  if (/[vr]el$/i.test(w)) return `${w.slice(0, -2)}le`;
  if (/[^aeiouyáéíóúůý]r$/i.test(w)) return `${w.slice(0, -1)}ře`;
  if (SOFT_END.test(w) || /cel$/i.test(w)) return `${w}i`;
  return `${w}e`;
}

/** Výchozí oslovení (5. pád) z přezdívky nebo jména — každé slovo zvlášť. Jde ručně přepsat. */
export function defaultVocative(name: string, gender?: HostGender): string {
  return name
    .trim()
    .split(/(\s+|-)/)
    .map((part) => (/^\s+$|^-$/.test(part) ? part : vocativeWord(part, gender)))
    .join("");
}

/** Jak se moderátorovi říká (přezdívka, jinak jméno). */
export function hostCallName(h: Pick<AiHost, "name" | "nickname">): string {
  return h.nickname?.trim() || h.name;
}

/** Oslovení moderátora (ruční, jinak odvozené z přezdívky / jména). */
export function hostVocative(h: Pick<AiHost, "name" | "nickname" | "vocative" | "gender">): string {
  return h.vocative?.trim() || defaultVocative(hostCallName(h), h.gender);
}


// ───────────────────────── výslovnost jmen pro hlas ─────────────────────────

/**
 * Jak se anglická jména čtou česky — hlas je jinak čte „po svém“ („Connore“ → „Konor“).
 * Použije se jen při namluvení; text ve studiu a v logu zůstane se správným jménem.
 * Ruční „výslovnost“ u moderátora má přednost.
 */
const DEFAULT_SPOKEN: Record<string, string> = {
  john: "Džon",
  connor: "Konor",
  conor: "Konor",
  mike: "Majk",
  michael: "Majkl",
  jack: "Džek",
  jake: "Džejk",
  james: "Džejms",
  ryan: "Rajan",
  brian: "Brajan",
  steve: "Stýv",
  chris: "Kris",
  jason: "Džejsn",
  luke: "Lůk",
  kevin: "Kevin",
  ethan: "Íšn",
  dylan: "Dylan",
  oliver: "Olivr",
  harry: "Heri",
  jessica: "Džesika",
  emily: "Emili",
  sarah: "Sára",
  jennifer: "Dženifr",
};

/** Výslovnost jména: ruční, jinak ze slovníčku, jinak null (čte se tak, jak je napsáno). */
export function hostSpoken(h: Pick<AiHost, "name" | "spoken">): string | null {
  const own = h.spoken?.trim();
  if (own) return own;
  return DEFAULT_SPOKEN[h.name.trim().toLowerCase()] ?? null;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Přepíše jména moderátorů (jméno, přezdívka, oslovení) do tvaru, jak se čtou, těsně před namluvením.
 * Oslovení se vyskloňuje stejně jako původní (Connore → Konore).
 */
export function applySpoken(
  text: string,
  hosts: Pick<AiHost, "name" | "nickname" | "vocative" | "gender" | "spoken" | "spokenVocative">[],
): string {
  const pairs: [string, string][] = [];
  for (const h of hosts) {
    const spoken = hostSpoken(h);
    if (!spoken) continue;
    const spokenVoc = h.spokenVocative?.trim() || defaultVocative(spoken, h.gender);
    for (const from of [hostVocative(h), h.vocative?.trim(), defaultVocative(h.name, h.gender)]) {
      if (from) pairs.push([from, spokenVoc]);
    }
    for (const from of [h.name, h.nickname?.trim()]) {
      if (from) pairs.push([from, spoken]);
    }
  }
  // Delší tvary první (aby „Connore“ nepřepsalo „Connor“ + „e“).
  pairs.sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [from, to] of pairs) {
    out = out.replace(new RegExp(`(?<!\\p{L})${escapeRe(from)}(?!\\p{L})`, "giu"), to);
  }
  return out;
}
