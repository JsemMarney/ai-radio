import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

type EnvMap = Record<string, string | undefined>;

/** Parsuje obsah .env souboru (KEY=VALUE, # komentáře, uvozovky). Čistá funkce. */
export function parseEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** Klíče, které jsme do procesu zapsali my (ne panel) — ty smí další vrstva/volání přepsat. */
const ownedKeys = new Set<string>();

/**
 * Aplikuje vrstvy (pozdější přepíše dřívější) na `env`. Proměnná, která už v procesu byla
 * nastavená zvenku (panel Pterodactyl, shell, supervisor), má PŘEDNOST a nepřepíše se —
 * pokud není `override` (RADIO_ENV_OVERRIDE=1). Vrací klíče, které se NEpřepsaly.
 */
export function applyEnvLayers(
  env: EnvMap,
  layers: Record<string, string>[],
  override: boolean,
  owned: Set<string> = ownedKeys,
): string[] {
  const kept: string[] = [];
  for (const layer of layers) {
    for (const [key, val] of Object.entries(layer)) {
      const external = env[key] !== undefined && !owned.has(key);
      if (external && !override) {
        if (env[key] !== val && !kept.includes(key)) kept.push(key);
        continue;
      }
      env[key] = val;
      owned.add(key);
    }
  }
  return kept;
}

/**
 * Načte .env a .env.local (pozdější soubor přepíše dřívější). Už nastavená proměnná procesu
 * (např. z panelu Pterodactyl) má přednost — výjimka: RADIO_ENV_OVERRIDE=1 (v procesu, nebo
 * v souboru) = soubory přepíšou vše. Stejnou sémantiku má i web (`@next/env` v index.js / Next).
 */
export function loadEnvFiles(cwd: string = process.cwd(), env: EnvMap = process.env): void {
  const layers: Record<string, string>[] = [];
  for (const name of [".env", ".env.local"]) {
    const file = path.join(cwd, name);
    if (!existsSync(file)) continue;
    layers.push(parseEnvText(readFileSync(file, "utf8")));
  }
  const flag = (v: string | undefined) => v === "1" || v?.toLowerCase() === "true";
  const fromFiles = layers.reduce<string | undefined>((acc, l) => l.RADIO_ENV_OVERRIDE ?? acc, undefined);
  const override = flag(env.RADIO_ENV_OVERRIDE ?? fromFiles);
  const kept = applyEnvLayers(env, layers, override, env === process.env ? ownedKeys : new Set());
  if (kept.length) {
    console.log(
      `[env] ${kept.length} proměnných z prostředí (panel) má přednost před .env*: ${kept.join(", ")} ` +
        `(RADIO_ENV_OVERRIDE=1 = přepsat soubory)`,
    );
  }
}
