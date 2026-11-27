/**
 * Společné regexy pro ID. Jediný zdroj — nedefinuj UUID regex znovu v jiných souborech.
 * (scripts/library-zip.mjs je čisté ESM bez TS a má vlastní kopii.)
 */

/** Libovolné UUID (case-insensitive, bez kontroly verze/variant) — ID skladeb, jobů, hlasových zpráv. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Striktní UUID v1–v5 s variantou 8/9/a/b (cesta /api/audio/[uuid]). */
export const UUID_STRICT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Volná kontrola: 36 znaků z [0-9a-f-] (id přání/zpráv v seznamech od klienta). */
export const UUID_LOOSE_RE = /^[0-9a-f-]{36}$/i;
