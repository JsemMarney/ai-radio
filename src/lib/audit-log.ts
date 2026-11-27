import { appendFile, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { ensureDownloadsDir, getDataDir } from "@/lib/library";

/**
 * Audit log akcí ze studia (skip, přehrání, moderace přání, smazání skladby…).
 * JSONL v downloads/audit-log.jsonl (jde do zálohy), při >1 MB se přejmenuje na .1.
 * Nikdy nehází — audit nesmí rozbít samotnou akci.
 */

export type AuditEntry = { ts: string; action: string; detail: string | null; ip: string | null };

const MAX_BYTES = 1024 * 1024;
const MAX_DETAIL = 300;

const file = () => path.join(getDataDir(), "audit-log.jsonl");

/** Zápisy po jednom, ať se řádky a rotace neprolínají. */
let chain: Promise<void> = Promise.resolve();

export function appendAudit(e: { action: string; detail?: string; ip?: string | null }): Promise<void> {
  const line =
    JSON.stringify({
      ts: new Date().toISOString(),
      action: String(e.action).slice(0, 80),
      detail: e.detail ? String(e.detail).slice(0, MAX_DETAIL) : null,
      ip: e.ip ? String(e.ip).slice(0, 64) : null,
    }) + "\n";
  chain = chain
    .then(async () => {
      await ensureDownloadsDir();
      const f = file();
      const size = await stat(f).then((s) => s.size, () => 0);
      if (size > MAX_BYTES) await rename(f, `${f}.1`);
      await appendFile(f, line, "utf8");
    })
    .catch(() => {});
  return chain;
}

function parse(raw: string): AuditEntry[] {
  const out: AuditEntry[] = [];
  for (const l of raw.split("\n")) {
    if (!l.trim()) continue;
    try {
      const o = JSON.parse(l) as Partial<AuditEntry>;
      if (typeof o.ts === "string" && typeof o.action === "string") {
        out.push({ ts: o.ts, action: o.action, detail: o.detail ?? null, ip: o.ip ?? null });
      }
    } catch {
      // poškozený řádek přeskočit
    }
  }
  return out;
}

/** Posledních `limit` záznamů, nejnovější první. */
export async function readAudit(limit = 100): Promise<AuditEntry[]> {
  const n = Math.min(Math.max(Math.floor(limit) || 100, 1), 1000);
  try {
    const f = file();
    let entries = parse(await readFile(f, "utf8").catch(() => ""));
    if (entries.length < n) entries = [...parse(await readFile(`${f}.1`, "utf8").catch(() => "")), ...entries];
    return entries.slice(-n).reverse();
  } catch {
    return [];
  }
}
