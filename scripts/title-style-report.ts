/**
 * Read-only report: co by cleanTitle() změnila v downloads/<uuid>/info.json (nic nezapisuje).
 *
 *   npx tsx scripts/title-style-report.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { cleanTitle, titleStyleRules } from "../src/lib/title-style";

const root = path.join(process.cwd(), "downloads");
const rows: { uuid: string; title: string; artist: string }[] = [];
for (const name of readdirSync(root, { withFileTypes: true })) {
  if (!name.isDirectory() || name.name === "jobs") continue;
  try {
    const j = JSON.parse(readFileSync(path.join(root, name.name, "info.json"), "utf8")) as {
      title?: unknown;
      artist?: unknown;
    };
    if (typeof j.title === "string") rows.push({ uuid: name.name, title: j.title, artist: String(j.artist ?? "") });
  } catch {
    /* bez info.json */
  }
}

const byRule = new Map<string, number>();
let changed = 0;
const problems: string[] = [];
for (const r of rows) {
  const after = cleanTitle(r.title);
  if (cleanTitle(after) !== after) problems.push(`NOT IDEMPOTENT: "${r.title}" -> "${after}" -> "${cleanTitle(after)}"`);
  if (!after.trim()) problems.push(`EMPTY: "${r.title}"`);
  const fw = (s: string) => (s.match(/[\p{L}\p{N}]+/u)?.[0] ?? "").toLowerCase();
  if (fw(after) !== fw(r.title)) problems.push(`FIRST WORD LOST: "${r.title}" -> "${after}"`);
  if (after !== r.title) {
    changed++;
    for (const rule of titleStyleRules(r.title)) byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
    console.log(`${r.title}  ->  ${after}    [${r.artist}]`);
  }
}

console.log(`\nChanged ${changed} / ${rows.length}`);
console.log("\nBy rule:");
for (const [k, v] of [...byRule].sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(4)}  ${k}`);

const featChanged = rows.filter((r) => cleanTitle(r.title) !== r.title && titleStyleRules(r.title).includes("feat-strip"));
console.log(`\nfeat. dovětek odstraněn u ${featChanged.length} titulů; 10 příkladů před -> po:`);
for (const r of featChanged.slice(0, 10)) console.log(`  ${r.title}  ->  ${cleanTitle(r.title)}`);

const sped = new Set<string>();
for (const r of rows) {
  if (/sped|speed|slowed|nightcore|reverb|tekkno|techno/i.test(r.title)) sped.add(r.title);
}
console.log("\nDistinct sped-up-like patterns (raw -> clean):");
for (const t of [...sped].sort()) console.log(`  ${t}  ->  ${cleanTitle(t)}`);

console.log(problems.length ? `\nPROBLEMS (${problems.length}):\n${problems.join("\n")}` : "\nChecks OK: idempotent, no empty titles, first word preserved.");
process.exitCode = problems.length ? 1 : 0;
