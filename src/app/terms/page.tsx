import type { Metadata } from "next";
import Link from "next/link";
import { ContactLine, LegalPage } from "@/components/legal/LegalPage";
import { getRequestStationConfig } from "@/lib/station-request";
import { stationShareMetadata } from "@/lib/station-metadata";

export async function generateMetadata(): Promise<Metadata> {
  const station = await getRequestStationConfig();
  return {
    title: `Podmínky použití — ${station.name}`,
    ...stationShareMetadata(station, { pathname: "/terms" }),
  };
}

export default async function TermsPage() {
  const { name } = await getRequestStationConfig();
  return (
    <LegalPage title="Podmínky použití" updated="20. listopadu 2026">
      <p>
        Používáním {name} (webu, přehrávače a instalovatelné aplikace) souhlasíte s těmito podmínkami. Pokud
        nesouhlasíte, službu prosím nepoužívejte.
      </p>

      <h2>1. Provozovatel a služba</h2>
      <p>
        {name} je bezplatný internetový rádiový stream pro osobní nekomerční poslech. Služba je poskytována „tak, jak je“ a „jak je
        dostupná“: vysílání se může kdykoli přerušit, změnit nebo ukončit, a to bez upozornění. Za dostupnost,
        nepřetržitost ani kvalitu streamu neručíme.
      </p>

      <h2>2. Umělá inteligence ve vysílání</h2>
      <p>
        Moderátoři jsou <strong>virtuální a jejich hlasy i texty vytváří umělá inteligence</strong>; nejde o
        skutečné osoby. Texty se píší automaticky a mohou obsahovat chyby nebo nepřesnosti (včetně informací o
        počasí, zprávách či hudbě). Vaše přání, vzkazy a hlasovky se k tomuto účelu předávají poskytovatelům
        AI služeb, jak popisují <Link href="/privacy">Zásady ochrany osobních údajů</Link>.
      </p>

      <h2>3. Přípustné užití</h2>
      <ul>
        <li>Poslouchejte v přehrávači, v nainstalované aplikaci nebo v hudebním přehrávači pro vlastní potřebu.</li>
        <li>
          Stream ani jeho obsah bez našeho písemného souhlasu nenahrávejte, dále nevysílejte, nevkládejte ani
          nešiřte a nepouštějte jej ve veřejných či komerčních prostorách.
        </li>
        <li>
          Nepokoušejte se službu přetížit, automaticky stahovat, obcházet její limity ani bez oprávnění
          přistupovat do redakčního studia.
        </li>
        <li>Službu mohou používat osoby starší 15 let; mladší jen se souhlasem rodiče či zákonného zástupce.</li>
      </ul>

      <h2>4. Přání, návrhy, vzkazy a hlasovky</h2>
      <p>Když pošlete přání, návrh, vzkaz, odpověď do kvízu nebo hlasovku, potvrzujete, že:</p>
      <ul>
        <li>neobsahuje nic protiprávního, nenávistného, obtěžujícího, obscénního ani pomlouvačného,</li>
        <li>neobsahuje osobní údaje jiných osob bez jejich souhlasu,</li>
        <li>máte právo ho poslat a hlasovka obsahuje váš vlastní hlas.</li>
      </ul>
      <p>
        Odesláním nám udělujete bezplatnou nevýhradní licenci, platnou po dobu provozu stanice, k tomu, abychom
        obsah vysílali v rádiu: přečetli ho, nechali ho namluvit AI moderátorem nebo přehráli nahraný, a
        zpracovali ho způsobem popsaným v Zásadách ochrany osobních údajů. Odesláním nevzniká nárok na odměnu
        ani na zařazení do vysílání. Tým stanice může obsah podle vlastního uvážení odmítnout, zkrátit, upravit
        nebo odstranit a při zneužití zablokovat další odesílání.
      </p>

      <h2>5. Hudba a obsah třetích stran</h2>
      <p>
        Hudba, obaly, jména a ochranné známky patří jejich vlastníkům. Návrhy písniček jsou jen podněty;
        o zařazení do knihovny rozhoduje stanice. Pokud jste nositelem práv k obsahu, který se ve vysílání
        objevil, a nesouhlasíte s ním, napište nám (<ContactLine />) a obsah odstraníme.
      </p>

      <h2>6. Odpovědnost</h2>
      <p>
        V rozsahu povoleném právními předpisy neneseme odpovědnost za škodu vzniklou používáním nebo
        nemožností používat službu ani za obsah vysílaný ve službě, včetně segmentů vytvořených umělou
        inteligencí a obsahu odeslaného posluchači. Tím nejsou dotčena vaše práva spotřebitele, která nelze
        smluvně vyloučit.
      </p>

      <h2>7. Ochrana osobních údajů</h2>
      <p>
        Jak nakládáme s osobními údaji, popisují <Link href="/privacy">Zásady ochrany osobních údajů</Link>.
      </p>

      <h2>8. Změny, rozhodné právo a kontakt</h2>
      <p>
        Podmínky můžeme změnit; dalším používáním služby po změně platí nová verze. Podmínky se řídí právem
        České republiky; spory řeší příslušné české soudy, aniž by tím byla dotčena ochrana spotřebitele.
        Dotazy: <ContactLine />.
      </p>
    </LegalPage>
  );
}
