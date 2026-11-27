/**
 * Zkouška / obnova ze zálohy (scripts/backup.mjs nebo automatický plánovač). Čistý Node.
 *
 *   node scripts/restore.mjs <archiv> [--to <složka>] [--verify] [--yes]
 *
 * Archiv se VŽDY nejdřív rozbalí do staging složky (--to <složka>, jinak nová dočasná složka
 * v tmp), zkontrolují se všechny JSON soubory, vypíšou se počty a rozdíl proti živé downloads/.
 * Do živé downloads/ se zapisuje jen s `--to downloads --yes` (a jen pokud je archiv v pořádku);
 * bez --yes je to suchý běh (vypíše, co by se přepsalo).
 *   --verify   exit 1 při poškození (vadný archiv, nevalidní JSON, žádné downloads/ soubory)
 *   --to <d>   cílová složka: kořen, kam se rozbalí cesty z archivu (downloads/…, config/…);
 *              výjimka `--to downloads` = obnova přímo do živé downloads/ (vyžaduje --yes)
 * Podporuje .tar.gz i starší .zip zálohy (zip přes tar.exe / unzip).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectFiles, readTarGz } from "../src/lib/backup-core.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIVE = path.join(ROOT, "downloads");
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const archive = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--to");
const verify = flag("--verify");
const yes = flag("--yes");
const toArg = val("--to");

function fail(msg, code = 1) {
  console.error(`✗ ${msg}`);
  process.exit(code);
}

if (!archive) fail("Použití: node scripts/restore.mjs <archiv> [--to <složka>] [--verify] [--yes]", 2);
if (!existsSync(archive)) fail(`Archiv neexistuje: ${archive}`, 2);

const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const liveTarget = toArg !== undefined && (same(toArg, LIVE) || same(toArg, ROOT));
if (liveTarget && !yes) {
  console.log("ℹ Cíl je živá data — bez --yes jde jen o suchý běh (nic se nezapíše).");
}

// Kam se rozbalí: živý cíl a výchozí případ jdou přes dočasnou složku.
let staging;
if (toArg !== undefined && !liveTarget) {
  staging = path.resolve(toArg);
  await mkdir(staging, { recursive: true });
  if ((await readdir(staging)).length && !yes) fail(`Cílová složka není prázdná: ${staging} (použij prázdnou nebo --yes).`, 2);
} else {
  staging = await mkdtemp(path.join(os.tmpdir(), "miss-radio-restore-"));
}

const problems = [];

// ---- rozbalení ----
function safeJoin(base, rel) {
  const full = path.resolve(base, ...rel.split("/"));
  if (!full.startsWith(path.resolve(base) + path.sep)) throw new Error(`Nebezpečná cesta v archivu: ${rel}`);
  return full;
}

try {
  if (/\.zip$/i.test(archive)) {
    const bin =
      process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "unzip";
    const a = process.platform === "win32" ? ["-x", "-f", path.resolve(archive), "-C", staging] : ["-q", "-o", path.resolve(archive), "-d", staging];
    const r = spawnSync(bin, a, { stdio: "inherit" });
    if (r.status !== 0) throw new Error("Rozbalení ZIPu selhalo (potřeba tar.exe na Windows / unzip jinde).");
  } else {
    await readTarGz(path.resolve(archive), async ({ name }) => {
      const dest = safeJoin(staging, name);
      await mkdir(path.dirname(dest), { recursive: true });
      const ws = createWriteStream(dest);
      const done = new Promise((res, rej) => {
        ws.on("finish", res);
        ws.on("error", rej);
      });
      return {
        write: (chunk) => new Promise((res, rej) => ws.write(chunk, (e) => (e ? rej(e) : res()))),
        end: () => {
          ws.end();
          return done;
        },
      };
    });
  }
} catch (e) {
  fail(`Archiv je poškozený nebo ho nelze rozbalit: ${e instanceof Error ? e.message : e}`);
}

// ---- kontrola + statistiky ----
async function walk(dir, out = []) {
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) await walk(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

const all = await walk(staging);
const rels = all.map((f) => path.relative(staging, f).split(path.sep).join("/"));
const downloadsRels = rels.filter((r) => r.startsWith("downloads/"));
if (!downloadsRels.length) problems.push("V archivu nejsou žádné soubory z downloads/.");

let jsonOk = 0;
const badJson = [];
for (let i = 0; i < all.length; i++) {
  if (!/\.json$/i.test(all[i])) continue;
  try {
    JSON.parse((await readFile(all[i], "utf8")).replace(/^\uFEFF/, ""));
    jsonOk++;
  } catch (e) {
    badJson.push(`${rels[i]} (${e instanceof Error ? e.message : e})`);
  }
}
for (const b of badJson) problems.push(`Nevalidní JSON: ${b}`);

const inDl = (n) => rels.includes(`downloads/${n}`);
const trackInfos = downloadsRels.filter((r) => /^downloads\/[^/]+\/info\.json$/.test(r) && !/\/_/.test(r)).length;
const jobs = downloadsRels.filter((r) => r.startsWith("downloads/jobs/")).length;
const audioFiles = rels.filter((r) => /\.(mp3|m4a|wav|opus|webm|ogg|aac|flac)$/i.test(r)).length;
console.log(`Archiv: ${path.resolve(archive)}`);
console.log(`Rozbaleno do: ${staging}`);
console.log(`\nObsah`);
console.log(`  souborů celkem        ${rels.length} (z toho v downloads/: ${downloadsRels.length})`);
console.log(`  skladeb (info.json)   ${trackInfos}`);
console.log(`  ai-dj.json            ${inDl("ai-dj.json") ? "ano" : "ne"}`);
console.log(`  genres.json           ${inDl("genres.json") ? "ano" : "ne"}`);
console.log(`  radio-state.json      ${inDl("radio-state.json") ? "ano" : "ne"}`);
for (const n of ["listener-stats.json", "messages.json", "activities.json"]) {
  console.log(`  ${n.padEnd(21)} ${inDl(n) ? "ano" : "ne"}`);
}
console.log(`  jobs/                 ${jobs} souborů`);
console.log(`  audio souborů         ${audioFiles}`);
console.log(`  JSON validních        ${jsonOk}, vadných ${badJson.length}`);

// ---- rozdíl proti živé downloads/ ----
const sha = async (f) => createHash("sha1").update(await readFile(f)).digest("hex");
const added = [];
const changed = [];
let identical = 0;
for (let i = 0; i < all.length; i++) {
  if (!rels[i].startsWith("downloads/")) continue;
  const live = path.join(ROOT, ...rels[i].split("/"));
  if (!existsSync(live)) {
    added.push(rels[i]);
    continue;
  }
  const [a, b] = [await stat(all[i]), await stat(live)];
  if (a.size === b.size && (await sha(all[i])) === (await sha(live))) identical++;
  else changed.push(rels[i]);
}
const archived = new Set(rels);
const missing = (await collectFiles(ROOT, { withAudio: false }))
  .map((f) => f.rel)
  .filter((r) => r.startsWith("downloads/") && !archived.has(r));
const show = (title, list) => {
  console.log(`  ${title}: ${list.length}`);
  for (const r of list.slice(0, 8)) console.log(`      ${r}`);
  if (list.length > 8) console.log(`      … a dalších ${list.length - 8}`);
};
console.log(`\nRozdíl proti živé downloads/ (${existsSync(LIVE) ? LIVE : "neexistuje"})`);
console.log(`  shodných: ${identical}`);
show("by se PŘEPSALO (liší se)", changed);
show("by se PŘIDALO (v živé chybí)", added);
show("v živé jsou navíc (v záloze nejsou, zůstanou)", missing);

// ---- výsledek ----
if (problems.length) {
  console.log(`\nProblémy:`);
  for (const p of problems) console.log(`  ✗ ${p}`);
}

if (liveTarget) {
  if (problems.length) fail("Archiv má problémy — do živé downloads/ se nezapisuje.");
  if (!yes) {
    console.log("\nSuchý běh hotový. Pro skutečnou obnovu přidej --yes (nejdřív si zálohuj živou downloads/!).");
  } else {
    let n = 0;
    for (let i = 0; i < all.length; i++) {
      if (!rels[i].startsWith("downloads/")) continue; // config/icecast.example.xml do živých dat nekopírujeme
      const dest = path.join(ROOT, ...rels[i].split("/"));
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(all[i], dest);
      n++;
    }
    console.log(`\n✓ Obnoveno do živé downloads/: ${n} souborů. Restartuj rádio, aby si načetlo stav.`);
  }
} else {
  console.log(`\n${problems.length ? "✗" : "✓"} Záloha ${problems.length ? "MÁ PROBLÉMY" : "je v pořádku"}. Rozbaleno v: ${staging}`);
}
process.exit(verify && problems.length ? 1 : 0);
