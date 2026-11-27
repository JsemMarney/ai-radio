/**
 * Test čistých částí zdroje YouTube Music (parsování výsledků, skóre, dotazy, přepínač).
 * Spuštění: npx tsx scripts/test-ytmusic-source.ts   (bez sítě)
 */
import {
  parseYtMusicLines,
  youtubeVideoId,
  ytMusicBonus,
  ytMusicEnabled,
  ytMusicQueries,
  ytMusicSearchUrl,
} from "../src/lib/ytmusic-search";

let failed = 0;
function eq(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) {
    failed++;
    console.error(`FAIL ${name}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`);
  }
}

const sample = [
  "Half Mast\thttps://music.youtube.com/watch?v=QAZMhohTbLo",
  "NA\thttps://music.youtube.com/browse/MPREb_XOCaJkOXBGo",
  "Half Mast (Slight Return)\thttps://music.youtube.com/watch?v=ZK9EEl55Hd8",
  "Half Mast\thttps://music.youtube.com/watch?v=QAZMhohTbLo",
  "Bez URL\t",
  "",
].join("\n");
const parsed = parseYtMusicLines(sample);
eq("parse count", parsed.length, 2);
eq("parse first", parsed[0], { title: "Half Mast", url: "https://music.youtube.com/watch?v=QAZMhohTbLo", rank: 0 });
eq("parse rank", parsed[1]?.rank, 1);

eq("videoId music", youtubeVideoId("https://music.youtube.com/watch?v=QAZMhohTbLo&list=x"), "QAZMhohTbLo");
eq("videoId short", youtubeVideoId("https://youtu.be/QAZMhohTbLo"), "QAZMhohTbLo");
eq("videoId none", youtubeVideoId("https://music.youtube.com/browse/abc"), null);

eq("url", ytMusicSearchUrl("Empire of the Sun Half Mast"), "https://music.youtube.com/search?q=Empire+of+the+Sun+Half+Mast#songs");
eq("url special", ytMusicSearchUrl("AC/DC T.N.T. & co"), "https://music.youtube.com/search?q=AC%2FDC+T.N.T.+%26+co#songs");

// Bonus klesá s pořadím a první výsledek přebije kanál „- Topic“ (+60).
eq("bonus rank0 > topic", ytMusicBonus(0) > 60, true);
eq("bonus decreasing", ytMusicBonus(0) > ytMusicBonus(1) && ytMusicBonus(1) > ytMusicBonus(4), true);
eq("bonus clamp", ytMusicBonus(99), ytMusicBonus(9));
eq("bonus neg", ytMusicBonus(-3), ytMusicBonus(0));

eq("queries simple", ytMusicQueries("Coldplay", "Clocks"), ["Coldplay Clocks"]);
eq(
  "queries subtitle",
  ytMusicQueries("Queen", "Bohemian Rhapsody - Remastered 2011"),
  ["Queen Bohemian Rhapsody Remastered 2011", "Queen Bohemian Rhapsody"],
);
eq(
  "queries no topic/official",
  ytMusicQueries("Daft Punk", "Get Lucky (feat. Pharrell)").some((q) => /official|topic|audio/i.test(q)),
  false,
);

eq("env default", ytMusicEnabled({} as NodeJS.ProcessEnv), true);
eq("env 0", ytMusicEnabled({ RADIO_YTMUSIC: "0" } as unknown as NodeJS.ProcessEnv), false);
eq("env off", ytMusicEnabled({ RADIO_YTMUSIC: " Off " } as unknown as NodeJS.ProcessEnv), false);
eq("env 1", ytMusicEnabled({ RADIO_YTMUSIC: "1" } as unknown as NodeJS.ProcessEnv), true);

if (failed) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log("test-ytmusic-source: OK");
