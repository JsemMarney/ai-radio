/**
 * Test cleanTitle (odstranění feat. dovětků). Spuštění: npx tsx scripts/test-title-style.ts
 * Exit kód ≠ 0 při chybě.
 */
import { cleanTitle } from "../src/lib/title-style";

const cases: [string, string][] = [
  ["Head & Heart (feat. MNEK) - Tiësto Remix", "Head & Heart (Remix)"],
  ["Crazy In Love (feat. JAŸ-Z)", "Crazy In Love"],
  ["Sexy Chick (feat. Akon)", "Sexy Chick"],
  ["World Hold On (Children Of The Sky) - FISHER Rework", "World Hold On (Children Of The Sky) (Remix)"],
  ["Forever Young (feat. Ava Max) - Hypaton Remix", "Forever Young (Remix)"],
  ["We Are One - Olodum Mix", "We Are One (Remix)"],
  ["Song (Tiësto Remix)", "Song (Remix)"],
  ["Song - Extended Mix", "Song - Extended Mix"],
  ["Song - Original Mix", "Song - Original Mix"],
  ["Song - Remix", "Song (Remix)"],
  ["Blue (Da Ba Dee) - Gabry Ponte Ice Pop Radio", "Blue (Da Ba Dee)"],
  ["It Must Have Been Love - From the Film \"Pretty Woman\"", "It Must Have Been Love"],
  ["Feel So Close - Radio Edit", "Feel So Close - Radio Edit"],
  ["Song - Radio Mix", "Song - Radio Mix"],
  ["Flower In A Hurricane (feat. Tame Impala, SZA, King Gizzard & the Lizard Wizard) [From GTAVI: Original Score]", "Flower In A Hurricane"],
  ["Cruel Summer (From \"Barbie The Album\")", "Cruel Summer"],
  ["Theme (Original Motion Picture Soundtrack)", "Theme"],
  ["Man from Nowhere", "Man from Nowhere"],
  ["Song (From the Vault)", "Song"],
  ["Song [feat. X]", "Song"],
  ["Song (ft. X)", "Song"],
  ["Song (Ft X & Y)", "Song"],
  ["Song (featuring X)", "Song"],
  ["Song (with X)", "Song"],
  ["Song (prod. X)", "Song"],
  ["Song - feat. X", "Song"],
  ["Song - ft. X - Remix", "Song (Remix)"],
  ["Song (feat. X) (Sped Up)", "Song (Sped Up)"],
  ["(feat. X)", "(feat. X)"],
  // negativní — beze změny
  ["Dance with Somebody", "Dance with Somebody"],
  ["Stay With Me", "Stay With Me"],
  ["Without Me", "Without Me"],
  ["Lose Yourself", "Lose Yourself"],
  ["Uptown Funk", "Uptown Funk"],
  ["Feel So Close - Radio Edit", "Feel So Close - Radio Edit"],
  ["Featherweight", "Featherweight"],
  ["Song (Live)", "Song (Live)"],
];

let failed = 0;
for (const [input, want] of cases) {
  const got = cleanTitle(input);
  const idem = cleanTitle(got);
  if (got !== want || idem !== got) {
    failed++;
    console.error(`FAIL: "${input}"\n  want: "${want}"\n  got:  "${got}"${idem !== got ? `\n  not idempotent -> "${idem}"` : ""}`);
  }
}
console.log(failed ? `${failed} / ${cases.length} FAILED` : `OK: ${cases.length} cases`);
process.exit(failed ? 1 : 0);
