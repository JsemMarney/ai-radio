import type { Metadata } from "next";
import Link from "next/link";
import { ContactLine, LegalPage } from "@/components/legal/LegalPage";
import { getRequestStationConfig } from "@/lib/station-request";
import { stationShareMetadata } from "@/lib/station-metadata";

export async function generateMetadata(): Promise<Metadata> {
  const station = await getRequestStationConfig();
  return {
    title: `Zásady ochrany osobních údajů — ${station.name}`,
    ...stationShareMetadata(station, { pathname: "/privacy" }),
  };
}

export default async function PrivacyPage() {
  const { name } = await getRequestStationConfig();
  return (
    <LegalPage title="Zásady ochrany osobních údajů" updated="20. listopadu 2026">
      <p>
        {name} je malé internetové rádio. Nemá uživatelské účty, nezobrazuje reklamu a nepoužívá analytické ani
        marketingové cookies. Tato stránka popisuje, jaké údaje při poslechu a při odesílání přání, vzkazů či
        hlasovek zpracováváme, proč a komu je případně předáváme.
      </p>

      <h2>1. Správce údajů</h2>
      <p>
        Správcem je provozovatel rádia. Kontakt: <ContactLine />.
      </p>

      <h2>2. Poslech streamu</h2>
      <ul>
        <li>
          Aby server mohl vysílat zvuk, vidí vaši IP adresu a základní technické údaje, které posílá prohlížeč
          (například User-Agent). IP adresu používáme k omezení počtu souběžných přehrávání z jedné adresy
          (ochrana před zneužitím) a po dobu spojení ji držíme jen v paměti serveru. Seznam posluchačů s IP
          adresami neukládáme do souboru.
        </li>
        <li>
          Počítáme, kolik lidí poslouchá. Ukládáme pouze anonymní čísla (např. „12 posluchačů v 18:00“, „za den poslouchalo 80 různých lidí“): hodinová
          čísla asi 35 dní, denní souhrnná čísla až 13 měsíců. Neobsahují osobní údaje; k určení „různých lidí“
          slouží jen krátkodobý otisk (hash) v paměti serveru, který se každou půlnoc zahodí a na disk se neukládá.
        </li>
        <li>
          Webový server a případná reverzní proxy nebo CDN před ním mohou podle svého nastavení běžně
          zaznamenávat přístupy včetně IP adresy do provozních logů. Délku jejich uchování nastavuje
          provozovatel serveru.
        </li>
      </ul>

      <h2>3. Přání písniček, návrhy, vzkazy a hlasovky</h2>
      <p>Když pošlete přání, návrh písničky nebo vzkaz do studia, ukládáme:</p>
      <ul>
        <li>vybranou nebo navrženou písničku,</li>
        <li>volitelnou přezdívku (max. 40 znaků) a volitelný text či věnování (max. 300 znaků),</li>
        <li>volitelnou hlasovku (max. 30 s, zvuk se uloží jako MP3),</li>
        <li>čas odeslání.</li>
      </ul>
      <p>
        Text se před uložením kontroluje filtrem vulgarismů (sprostá slova se vyhvězdičkují) a odkazy se
        odmítají. Přání zpravidla schvaluje moderátor, než se zařadí do vysílání. Schválené přání{" "}
        <strong>může zaznít v éteru</strong>: skladba se zahraje a vaše jméno, text nebo hlasovka mohou být
        přečteny či přehrány všem posluchačům. Neposílejte nic, co byste nechtěli zveřejnit. Vzkazy do studia
        čte tým stanice a moderátor na ně může odpovědět; odpověď se zobrazí na webu u vašeho vzkazu. Přání s hlasovkou se do vysílání zařadí až po ručním schválení
        týmem stanice a hlasovka posluchače se maže nejdéle po 7 dnech.
      </p>
      <p>
        K omezení spamu si server dočasně pamatuje IP adresu spolu s počtem odeslání (přání: výchozí 1 za hodinu,
        návrhy: 5 za hodinu, vzkazy: 3 za 10 minut). Tato počítadla jsou jen v paměti a po restartu serveru
        zmizí.
      </p>

      <h2>4. Otázka dne, kvíz a žebříček</h2>
      <p>
        Pokud odpovíte na otázku dne nebo se zapojíte do kvízu, uložíme přezdívku, odpověď a čas. Aby šlo
        omezit opakované hlasování, ukládáme také <strong>jednosměrný otisk (hash)</strong> vaší sítě a
        zařízení, ze kterého nelze IP adresu zpětně přečíst. Odpovědi se mohou číst v éteru a jména se mohou
        objevit v týdenním žebříčku. Moderátor může odpovědi skrýt.
      </p>

      <h2>5. Moderátoři jsou umělá inteligence</h2>
      <p>
        <strong>Hlasy moderátorů a jejich texty jsou vytvářeny umělou inteligencí.</strong> Nejde o skutečné
        lidi. Texty mohou obsahovat chyby. Aby moderátor mohl na vaše přání, vzkaz, odpověď nebo hlasovku
        reagovat, využíváme externí služby a odesíláme jim potřebný obsah:
      </p>
      <ul>
        <li>
          <strong>generování textu</strong> – služby umělé inteligence; dostanou název písničky, přezdívku a text
          přání nebo vzkazu, odpovědi na otázku dne a přepis hlasovky,
        </li>
        <li>
          <strong>hlas a přepis</strong> – služba pro převod scénáře na hlas a hlasovek na text (zvuk hlasovky se
          odesílá k přepisu),
        </li>
        <li>
          <strong>hosting</strong> – poskytovatel serveru, na kterém stanice běží a kde jsou data uložena.
        </li>
      </ul>
      <p>
        Do těchto služeb neposíláme vaši IP adresu ani přístupové údaje. Někteří poskytovatelé mohou data
        zpracovávat mimo EU podle vlastních podmínek. Počasí, svátky, zprávy a zajímavosti ve vysílání
        pocházejí z veřejných zdrojů; data posluchačů se tam neposílají. Hledání písniček a jejich metadata
        zajišťuje externí hudební katalog; náš server tam odesílá hledaný výraz. Obaly alb se v přehrávači mohou
        načítat přímo ze serverů tohoto katalogu, které tak uvidí vaši IP adresu.
      </p>

      <h2>6. Upozornění (web push)</h2>
      <p>
        Pokud si zapnete upozornění na kvíz, uložíme adresu vašeho push odběru (vydává ji push služba vašeho
        prohlížeče, např. Google, Mozilla nebo Apple) a čas přihlášení. Upozornění nic dalšího neobsahují.
        Odběr zrušíte vypnutím upozornění nebo v nastavení prohlížeče; neplatné odběry se při odesílání
        automaticky mažou.
      </p>

      <h2>7. Údaje uložené ve vašem prohlížeči</h2>
      <p>
        Přehrávač ukládá několik nastavení pouze ve vašem prohlížeči (local storage), nikoli na server:
        hlasitost, kvalitu streamu, odmítnutí nabídky „přidat na plochu“, naposledy použitou přezdívku, seznam
        vašich odeslaných přání (aby šel vidět jejich stav), oblíbené skladby a náhodné identifikační číslo
        zařízení pro kvíz a otázku dne. Smažete je vymazáním dat webu v prohlížeči. Nainstalovaná aplikace (PWA)
        si ukládá ikony a logo, aby se otevřela i bez připojení; stream ani data se nekešují.
      </p>
      <p>
        Jediná cookie, kterou web nastavuje, je technická přihlašovací cookie do redakčního studia (platnost 7
        dní). Posluchačům se nenastavuje. Protože jde o nezbytnou cookie, souhlas se nevyžaduje. Přihlášení do
        studia je omezeno počtem pokusů; při neúspěšných pokusech se IP adresa ukládá asi 15 minut.
      </p>

      <h2>8. Jak dlouho údaje uchováváme</h2>
      <ul>
        <li>Hlasovky: nejdéle 7 dní, poté se automaticky smažou.</li>
        <li>Vzkazy do studia: uchovává se posledních 100 vzkazů, starší se přepíšou; tým je může smazat dříve.</li>
        <li>Návrhy písniček: uchovává se posledních 200 návrhů; tým je může odmítnout a smazat dříve.</li>
        <li>Přání ve frontě: do zahrání nebo odmítnutí; přání, které zazní, se z fronty odstraní.</li>
        <li>Odpovědi na otázku dne a žebříček: po dobu aktuální otázky a týdne.</li>
        <li>Anonymní statistiky posluchačů: hodinová čísla asi 35 dní, denní souhrnná čísla až 13 měsíců.</li>
        <li>Push odběry: do odhlášení nebo do zjištění, že jsou neplatné (nejvýše 5000).</li>
        <li>Počítadla omezení spamu: jen v paměti serveru.</li>
        <li>Zálohy serveru: mohou obsahovat výše uvedená data po dobu uchování záloh.</li>
      </ul>

      <h2>9. Právní základ a vaše práva</h2>
      <p>
        Co nám pošlete, zpracováváme na základě vašeho jednání, kterým obsah dobrovolně odesíláte (čl. 6 odst. 1
        písm. b) a a) GDPR); technické údaje pro doručení streamu a ochranu před zneužitím na základě
        oprávněného zájmu (čl. 6 odst. 1 písm. f) GDPR). Podle GDPR máte právo na přístup, opravu a výmaz,
        omezení zpracování, vznesení námitky a přenositelnost a právo odvolat souhlas. Máte také právo podat
        stížnost u Úřadu pro ochranu osobních údajů (ÚOOÚ, Pplk. Sochora 27, Praha 7, uoou.gov.cz).
      </p>
      <p>
        Protože neukládáme účty, při žádosti uveďte přezdívku, přibližný čas a obsah, o který jde, abychom ho
        dokázali dohledat. Kontakt: <ContactLine />.
      </p>

      <h2>10. Děti</h2>
      <p>
        Rádio je určeno široké veřejnosti. Pokud je vám méně než 16 let, neposílejte hlas ani osobní údaje bez
        souhlasu rodiče či zákonného zástupce.
      </p>

      <h2>11. Změny</h2>
      <p>
        Zásady můžeme při změně stanice aktualizovat; aktuální verzi poznáte podle data nahoře. Viz také{" "}
        <Link href="/terms">Podmínky použití</Link>.
      </p>
    </LegalPage>
  );
}
