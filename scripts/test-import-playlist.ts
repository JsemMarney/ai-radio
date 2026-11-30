/** Test čistých funkcí import-playlist (parsování, výběr shody). Bez sítě: npx tsx scripts/test-import-playlist.ts */
import { mergeStations, parseFile, parseLine, pickBest } from "./import-playlist";
import type { SpotifyTrackMeta } from "../src/lib/spotify";

let failed = 0;
function eq(name: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    failed++;
    console.error(`FAIL ${name}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`);
  }
}
const t = (id: string, title: string, artist: string, album = "Album"): SpotifyTrackMeta => ({
  id, title, artist, album, year: "1984", duration: 200, thumbnail: null, webpageUrl: "", releaseDate: null,
});

eq("parse artist", parseLine("Wham! - Last Christmas"), { raw: "Wham! - Last Christmas", artist: "Wham!", title: "Last Christmas" });
eq("parse ??", parseLine("?? Tichá noc"), { raw: "?? Tichá noc", artist: null, title: "Tichá noc" });
eq("parse comment/empty", [parseLine("# x"), parseLine("   ")], [null, null]);
eq("parse bad", "error" in (parseLine("jen název") as object), true);
eq("parse title with dash", (parseLine("A - B - C") as { title: string }).title, "B - C");
eq("parseFile", parseFile("# c\n\nA - B\r\n?? C\nx\n").wanted.length, 2);

const w = { raw: "", artist: "Wham!", title: "Last Christmas" };
eq("pick original over karaoke/cover/sped up", pickBest(w, [
  t("1", "Last Christmas (Karaoke Version)", "Karaoke Hits"),
  t("2", "Last Christmas - Sped Up", "Wham!"),
  t("3", "Last Christmas - Single Version", "Wham!", "Music From The Edge Of Heaven"),
  t("4", "Last Christmas", "Wham!"),
])?.id, "3");
eq("wrong artist rejected", pickBest(w, [t("1", "Last Christmas", "Taylor Swift")]), null);
eq("remix rejected", pickBest(w, [t("1", "Last Christmas - Remix", "Wham!")]), null);
eq("The/feat artist", pickBest({ raw: "", artist: "The Pogues", title: "Fairytale of New York" }, [t("1", "Fairytale of New York", "The Pogues, Kirsty MacColl")])?.id, "1");
eq("parentheses title kept", pickBest({ raw: "", artist: "John Lennon", title: "Happy Xmas (War Is Over)" }, [t("1", "Happy Xmas (War Is Over) - Remastered 2010", "John Lennon, Yoko Ono")])?.id, "1");
eq("title only picks first relevant", pickBest({ raw: "", artist: null, title: "Tichá noc" }, [t("1", "Něco jiného", "X"), t("2", "Tichá noc", "Y"), t("3", "Tichá noc", "Z")])?.id, "2");
eq("merge", mergeStations(["northstar", "x"], "northstar"), ["northstar", "x", "miss"]);
eq("merge empty", mergeStations(null, "northstar"), ["miss", "northstar"]);

if (failed) { console.error(`${failed} selhalo`); process.exit(1); }
console.log("OK");
