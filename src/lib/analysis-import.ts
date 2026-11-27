import { readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { getDataDir, getDownloadsDir, getTrackDir, readTrackInfo, updateTrackInfo, isTrackId } from "@/lib/library";
import { radioLog, c } from "@/lib/radio-log";

/**
 * Import hotové analýzy z PC: `npm run analyze` (na tvém počítači) vyrobí analysis-export.json,
 * ten se nahraje na server jako downloads/analysis-import.json a rádio ho při dalším startu
 * skladby převezme. Použije se jen výsledek, který patří přesně k souboru skladby na serveru
 * (stejný název a velikost), jinak se přeskočí. Po importu se soubor přejmenuje na *.done.json.
 */
export const ANALYSIS_IMPORT_FILE = "analysis-import.json";

type Entry = { mixAnalysis?: Record<string, unknown> | null; health?: Record<string, unknown> | null };

export async function importAnalysisFile(): Promise<number> {
  // Sdílená knihovna: soubor leží v knihovně (výchozí stanice = downloads/, beze změny);
  // stanice s vlastním dataDir ho přijme i odtud. Import dělá jen držitel skenu tempa.
  let total = 0;
  const dirs = [...new Set([getDownloadsDir(), getDataDir()])];
  for (const dir of dirs) total += await importAnalysisFrom(path.join(dir, ANALYSIS_IMPORT_FILE));
  return total;
}

async function importAnalysisFrom(file: string): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return 0; // žádný soubor k importu
  }
  let data: { tracks?: Record<string, Entry> };
  try {
    data = JSON.parse(raw) as { tracks?: Record<string, Entry> };
  } catch {
    radioLog.warn("Import analýzy: soubor není platný JSON", "přeskakuji");
    await rename(file, file.replace(/\.json$/, ".bad.json")).catch(() => {});
    return 0;
  }
  const tracks = data.tracks && typeof data.tracks === "object" ? data.tracks : {};
  // Název souboru z importu musí být jen jméno v adresáři skladby (žádné ../).
  const plainName = (f: string) => f.length > 0 && f.length <= 200 && path.basename(f) === f && f !== "." && f !== "..";
  let applied = 0;
  let skipped = 0;
  for (const [uuid, entry] of Object.entries(tracks)) {
    if (!isTrackId(uuid) || !entry || typeof entry !== "object") continue;
    try {
      const info = await readTrackInfo(uuid);
      if (!info) {
        skipped++;
        continue;
      }
      const a = entry.mixAnalysis as { file?: string; size?: number } | null | undefined;
      const patch: Partial<NonNullable<typeof info>> = {};
      let changed = false;
      if (a && typeof a.file === "string" && plainName(a.file) && typeof a.size === "number") {
        const st = await stat(path.join(getTrackDir(uuid), a.file)).catch(() => null);
        if (st && st.size === a.size) {
          patch.mixAnalysis = a as unknown as typeof info.mixAnalysis;
          changed = true;
        }
      }
      const h = entry.health as { file?: string; size?: number } | null | undefined;
      if (h && typeof h.file === "string" && plainName(h.file) && typeof h.size === "number") {
        const st = await stat(path.join(getTrackDir(uuid), h.file)).catch(() => null);
        if (st && st.size === h.size) {
          patch.health = h as unknown as typeof info.health;
          changed = true;
        }
      }
      if (changed) {
        await updateTrackInfo(uuid, patch);
        applied++;
      } else skipped++;
    } catch {
      skipped++;
    }
  }
  await rename(file, file.replace(/\.json$/, ".done.json")).catch(() => {});
  radioLog("📥", c.cyan(`Import analýzy z PC: ${applied} skladeb převzato`), skipped ? `${skipped} přeskočeno (jiný soubor nebo chybí)` : undefined);
  return applied;
}
