import { cookies, headers } from "next/headers";
import {
  STATION_COOKIE,
  STATION_HEADER,
  defaultStation,
  isMultiStation,
  isValidStationId,
} from "@/lib/stations";
import { getStationConfig, publicStationList, type StationConfig } from "@/lib/station-config";
import type { PublicStation } from "@/lib/types";

/**
 * Stanice pro server komponenty (layout, stránky, metadata): hlavička x-station (nastaví ji
 * proxy.ts z ?station= / cookie) → cookie → výchozí. Volání dělá stránku dynamickou.
 */
export async function getRequestStationId(): Promise<string> {
  if (!isMultiStation()) return defaultStation().id;
  const h = await headers();
  const fromHeader = h.get(STATION_HEADER)?.trim().toLowerCase();
  if (fromHeader && isValidStationId(fromHeader)) return fromHeader;
  const fromCookie = (await cookies()).get(STATION_COOKIE)?.value?.trim().toLowerCase();
  if (fromCookie && isValidStationId(fromCookie)) return fromCookie;
  return defaultStation().id;
}

export async function getRequestStationConfig(): Promise<StationConfig> {
  return getStationConfig(await getRequestStationId());
}

/** Seznam stanic pro přepínač — prázdný, když je jen jedna (přepínač se neukáže). */
export async function getStationSwitcherList(): Promise<PublicStation[]> {
  if (!isMultiStation()) return [];
  return publicStationList(await getRequestStationId());
}
