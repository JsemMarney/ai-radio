/** looksGarbled: JSON s UUID (žánry) není nesmysl, směs písem pořád ano. npx tsx scripts/test-garbled.ts */
import { looksGarbled } from "../src/lib/ai-dj";

let fail = 0;
const ok = (c: boolean, m: string) => {
  console.log(`${c ? "OK  " : "FAIL"} ${m}`);
  if (!c) fail++;
};
const genreJson = JSON.stringify({
  "01c1b427-d928-4b81-95f2-8f6987e42211": { genre: "český rock", energy: 3 },
  "02d25602-1111-4b81-95f2-8f6987e42211": { genre: "rap", energy: 4 },
});
ok(!looksGarbled(genreJson), "JSON s UUID a žánry projde");
ok(looksGarbled(".тин(c.、한多 ж多한 тин 한多 тин"), "směs písem je nesmysl");
ok(!looksGarbled("Dnes hraje Kabát a potom Lucie, tak zůstaňte u nás."), "normální věta projde");
process.exit(fail ? 1 : 0);
