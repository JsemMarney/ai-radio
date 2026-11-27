/**
 * Test filtru vulgarit, odkazů a reklamy (src/lib/profanity.ts) — bez sítě.
 *
 *   npx tsx scripts/test-profanity.ts
 *
 * Exit code 1, když kterýkoli případ dopadne jinak, než se čeká.
 */
import { airSafeText, censor, containsLink, isAirSafe } from "../src/lib/profanity";

type Group = { name: string; expect: boolean; check: (t: string) => boolean; cases: string[] };

const groups: Group[] = [
  {
    name: "vulgarity — musí být zachyceny",
    expect: true,
    check: (t) => censor(t).flagged,
    cases: [
      "курва",
      "kurvа", // latinka + azbuka „а“
      "ku­rva", // měkký spojovník
      "ku​rva", // zero-width space
      "ku⁠rva", // word joiner
      "k u r v a",
      "k.u.r.v.a",
      "ku-rva",
      "kkurva",
      "kuuurvaaa",
      "fuuuck",
      "f u c k",
      "dojebat",
      "rozkurvit",
      "zkurvený",
      "skurvysyn",
      "k0k0t",
      "$hit",
      "sh1t",
      "ｋｕｒｖａ", // plnošířková písmena
      "𝐤𝐮𝐫𝐯𝐚", // matematické tučné
      "píča",
      "čůrák",
      "ty zmrde",
      "do prdele",
      "nasraný",
      "posraná sračka",
      "vyjebaný",
      "hajzle",
      "хуй",
      "блядь",
      "ебать",
      "motherfucker",
      "asssshole",
      "Kurva!",
    ],
  },
  {
    name: "odkazy a kontakty — musí být zachyceny",
    expect: true,
    check: containsLink,
    cases: [
      "example tečka cz",
      "example . cz",
      "example.xyz",
      "example.shop",
      "example.de",
      "navštivte example.me",
      "discord gg/abc",
      "discord.gg/abc",
      "bit.ly/abc",
      "example。cz",
      "example(dot)com",
      "example dot com",
      "example [.] com",
      "t.me/kanal",
      "napište na jan@seznam.cz",
      "sledujte @radio_fan",
      "volejte +420 777 123 456",
      "777123456",
      "www kurz",
      "HTTPS://neco",
      "ехаmple.сz", // azbuka
    ],
  },
  {
    name: "reklama / blocklist — neprojde do éteru",
    expect: false,
    check: (t) => isAirSafe(t),
    cases: [
      "Volte nás v neděli!",
      "Kupte si naše trička",
      "Slevový kód RADIO20 platí do pátku",
      "Sleva 50 procent jen dnes",
      "Zdarma získej iPhone",
      "Přihlas se na mém kanálu",
      "Mrkněte na www stránky",
    ],
  },
  {
    name: "běžné texty — musí projít (žádná vulgarita, odkaz ani reklama)",
    expect: true,
    check: (t) => isAirSafe(t),
    cases: [
      "Na kurzu angličtiny jsem dostal pokutu, ale v kurníku máme slepice.",
      "Kurz eura dneska zase stoupl.",
      "Pozdrav do Scunthorpe a celé Anglii!",
      "Hraju na fagot a k večeři si dám negroni.",
      "Čtu Dickense a poslouchám vás.",
      "Ať žije sranda a dobrá nálada!",
      "Srážka vlaků u Prahy, naštěstí bez zranění.",
      "Moje nová sukně je modrá.",
      "Michal Hrůza s písní Napořád, prosím.",
      "Pusťte Kabát, Pohoda!",
      "Jsem z Prahy, poslouchám vás každé ráno. 5 hvězd!",
      "Těším se na koncert 25. 11. 2026 v Brně.",
      "Kurt Cobain je legenda.",
      "Sejdeme se v sobotu u Kokořína.",
      "Zvolte si nějakou hezkou písničku.",
      "Ve 3 ráno nemůžu spát, tak vás poslouchám.",
      "Mám rád houby shiitake.",
      "Pozdravuju Debbie a celou rodinu.",
      "Ahoj.Jak se máte?",
      "Díky moc. Info o koncertu bylo super.",
      "Byl jsem tam v letech 1999 2000 2001.",
      "Mňága a Žďorp, Hodinový hotel.",
      "Tata Bojs, Ať žije Fernet!",
      "Eminem, Lose Yourself. Nebo Maroon 5.",
      "Ewa Farna, Boky jak skříň",
      "Holky z naší školky",
      "Nasrovnej to, kámo, a pusť Lucii.",
      "Posíláme pozdrav z Posázaví, je tu krásně.",
      "Retardér před školou je fakt vysoký.",
      "P.S. díky za skvělé ráno, atd.",
      "Bylo to 5.5. a pršelo.",
      "Výlet do Ostravy a pak do Opavy.",
    ],
  },
];

let failed = 0;
let total = 0;
const rows: string[] = [];
for (const g of groups) {
  let ok = 0;
  for (const t of g.cases) {
    total++;
    const got = g.check(t);
    if (got === g.expect) {
      ok++;
      continue;
    }
    failed++;
    const detail = airSafeText(t).reasons.join(", ") || "—";
    rows.push(`  FAIL  ${JSON.stringify(t)} (čeká se ${g.expect}, je ${got}; důvody: ${detail}; censor: ${censor(t).text})`);
  }
  rows.unshift(`${ok}/${g.cases.length}  ${g.name}`);
}
console.log(rows.join("\n"));
console.log(`\n${total - failed}/${total} v pořádku`);
process.exit(failed ? 1 : 0);
