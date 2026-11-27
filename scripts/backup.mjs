/**
 * Ruční záloha dat rádia (metadata + konfigurace, bez audia). Čistý Node, žádné externí programy.
 * Na serveru dělá totéž automaticky plánovač v broadcasteru (src/lib/backup-scheduler.ts);
 * sdílená logika je v src/lib/backup-core.mjs.
 *
 *   node scripts/backup.mjs              vytvoří backups/miss-radio-backup-<datum>-<čas>.tar.gz
 *   node scripts/backup.mjs --list       jen vypíše, co by šlo do zálohy (nic nevytváří)
 *   node scripts/backup.mjs --with-audio přidá i audio (mp3/m4a/wav/opus/webm) ze skladeb
 *   node scripts/backup.mjs --keep 7     kolik záloh držet (výchozí 7)
 *
 * Nikdy nezahrnuje: .env*, cookies.txt, config/icecast.xml, push.json (soukromý VAPID klíč),
 * skryté soubory v downloads/ (session, login limity, lock), _replaced/ a _preview/.
 * Obnova: node scripts/restore.mjs <archiv> --verify
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectFiles, createBackup, rotateBackups } from "../src/lib/backup-core.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "backups");
const args = process.argv.slice(2);
const listOnly = args.includes("--list");
const withAudio = args.includes("--with-audio");
const keepIdx = args.indexOf("--keep");
const keep = keepIdx >= 0 ? Math.max(1, Number(args[keepIdx + 1]) || 7) : 7;

if (listOnly) {
  const files = await collectFiles(ROOT, { withAudio });
  if (!files.length) {
    console.error("✗ Nic k zálohování (složka downloads/ chybí nebo je prázdná).");
    process.exit(1);
  }
  for (const f of files) console.log(`${String(f.size).padStart(10)}  ${f.rel}`);
  const total = files.reduce((s, f) => s + f.size, 0);
  console.log(
    `\n${files.length} souborů, ${(total / 1024 / 1024).toFixed(1)} MB (před kompresí), ${withAudio ? "s audiem" : "bez audia"}`,
  );
  process.exit(0);
}

try {
  const res = await createBackup({ root: ROOT, outDir: OUT, withAudio });
  console.log(`✓ ${path.relative(ROOT, res.file)} (${(res.bytes / 1024 / 1024).toFixed(1)} MB, ${res.files} souborů)`);
  for (const n of await rotateBackups(OUT, keep)) console.log(`  smazána stará záloha ${n}`);
} catch (e) {
  console.error(`✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
