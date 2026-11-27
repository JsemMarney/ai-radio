import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { BRAND, currentStationId, defaultStation, getStation, publicStations, type Station } from "@/lib/stations";
import type { PublicStation } from "@/lib/types";

export { BRAND };

export type StationConfig = {
  /** Id stanice (`miss`, `barz`…). */
  id: string;
  name: string;
  tagline: string;
  shortName: string;
  description: string;
  logoUrl: string;
  /** Nápis stanice (SVG) pro hlavičku; chybí = textový název. */
  wordmarkUrl: string | null;
  /** Čtvercová ikona aplikace (PNG 192 px, jinak logo). */
  iconUrl: string;
  genre: string;
  colorAccent: string;
  colorAccentSoft: string;
  colorAccent2: string;
  colorBg: string;
  colorBgMid: string;
  colorBgPanel: string;
  colorBgElevated: string;
};

const logoExists = new Map<string, boolean>();

/** Logo stanice z public/ — dokud soubor neexistuje (dodá se později), logo výchozí stanice. */
function resolveLogo(st: Station): string {
  if (!st.logoUrl.startsWith("/")) return st.logoUrl;
  if (st.isDefault) return versioned(st.logoUrl);
  let ok = logoExists.get(st.logoUrl);
  if (ok === undefined || !ok) {
    ok = existsSync(path.join(process.cwd(), "public", ...st.logoUrl.split("/").filter(Boolean)));
    logoExists.set(st.logoUrl, ok);
  }
  return ok ? versioned(st.logoUrl) : versioned(defaultStation().logoUrl);
}

/** Přidá `?v=<čas změny>`, aby prohlížeč po výměně loga nedržel starou (dlouho cachovanou) verzi. */
function versioned(url: string): string {
  try {
    const m = statSync(path.join(process.cwd(), "public", ...url.split("/").filter(Boolean))).mtimeMs;
    return `${url}?v=${Math.floor(m / 1000).toString(36)}`;
  } catch {
    return url;
  }
}

/** Nápis stanice jen když soubor v public/ existuje (jinak textový název). */
function resolveWordmark(st: Station): string | null {
  const u = st.wordmarkUrl;
  if (!u || st.isDefault) return null;
  return existsSync(path.join(process.cwd(), "public", ...u.split("/").filter(Boolean))) ? versioned(u) : null;
}

/**
 * Značka stanice (jméno, slogan, logo, barvy). Bez parametru = aktuální stanice
 * (kontext požadavku ve webu, STATION_ID v broadcasteru, jinak výchozí).
 * Výchozí stanice = přesně dřívější Miss Radio (STATION_NAME / STATION_LOGO_URL, BRAND).
 */
export function getStationConfig(stationId?: string): StationConfig {
  const st = getStation(stationId ?? currentStationId()) ?? defaultStation();
  return {
    id: st.id,
    name: st.name,
    // Slogan je součást značky — staré STATION_TAGLINE v .env.local se ignoruje.
    tagline: st.tagline,
    shortName: st.shortName,
    description: st.description,
    logoUrl: resolveLogo(st),
    wordmarkUrl: resolveWordmark(st),
    iconUrl: st.isDefault ? "/icons/icon-192.png" : stationIcons(st.id).icon192 ?? resolveLogo(st),
    genre: st.genre,
    colorAccent: st.colors.accent,
    colorAccentSoft: st.colors.accentSoft,
    colorAccent2: st.colors.accent2,
    colorBg: st.colors.bg,
    colorBgMid: st.colors.bgMid,
    colorBgPanel: st.colors.bgPanel,
    colorBgElevated: st.colors.bgElevated,
  };
}

export type StationIcons = {
  icon32: string | null;
  icon192: string | null;
  icon512: string | null;
  maskable512: string | null;
  appleTouch: string | null;
};

/**
 * PNG ikony další stanice z public/brand/<id>/ (icon-32/192/512.png, maskable-512.png,
 * apple-touch-icon.png) — co existuje, to se použije; chybějící = null (pak logo SVG).
 * Výchozí stanice má své ikony v /icons (řeší layout a manifest přímo, beze změny).
 */
export function stationIcons(stationId: string): StationIcons {
  const st = getStation(stationId) ?? defaultStation();
  const pick = (file: string): string | null => {
    const rel = `/brand/${st.id}/${file}`;
    return existsSync(path.join(process.cwd(), "public", "brand", st.id, file)) ? rel : null;
  };
  return {
    icon32: pick("icon-32.png"),
    icon192: pick("icon-192.png"),
    icon512: pick("icon-512.png"),
    maskable512: pick("maskable-512.png"),
    appleTouch: pick("apple-touch-icon.png"),
  };
}

/** CSS proměnné značky (nastaví je kořenový layout na <html>). */
export function stationCssVars(config: StationConfig): Record<string, string> {
  return {
    "--accent": config.colorAccent,
    "--accent-soft": config.colorAccentSoft,
    "--accent-2": config.colorAccent2,
    "--on-air": config.colorAccent,
    "--bg-deep": config.colorBg,
    "--bg-mid": config.colorBgMid,
    "--bg-panel": config.colorBgPanel,
    "--bg-elevated": config.colorBgElevated,
  };
}

/** Veřejný seznam stanic (přepínač, GET /api/stations) — logo s náhradou za výchozí. */
export function publicStationList(currentId: string = currentStationId()): PublicStation[] {
  return publicStations(currentId).map((s) => ({ ...s, logoUrl: getStationConfig(s.id).logoUrl }));
}
