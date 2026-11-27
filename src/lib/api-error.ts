/**
 * Chyby pro klienta API. Syrové `err.message` (cesty, výstup nástrojů, odpovědi cizích API) nikdy
 * nejde ven — klient dostane generickou českou větu, detail zůstane v logu serveru.
 * Záměrně uživatelské chyby (validace) se hází jako `UserFacingError` (nebo se předají v `passThrough`).
 */

/** Chyba, jejíž zpráva je určená uživateli (validace vstupu) — smí ven tak, jak je. */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserFacingError";
  }
}

export const GENERIC_ERROR_CS = "Něco se pokazilo. Zkus to prosím znovu.";

function detail(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  try {
    return typeof err === "string" ? err : JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Text chyby bezpečný pro odpověď: zpráva `UserFacingError` (nebo třídy z `passThrough`),
 * jinak `fallback`. Detail se vždy zaloguje s kontextem (`context`, např. "[import]").
 */
export function publicError(
  err: unknown,
  fallback: string = GENERIC_ERROR_CS,
  options: { context?: string; passThrough?: Array<abstract new (...args: never[]) => Error> } = {},
): string {
  const { context = "[api]", passThrough = [] } = options;
  console.error(context, detail(err));
  if (err instanceof UserFacingError) return err.message;
  if (err instanceof Error && passThrough.some((C) => err instanceof C)) return err.message;
  return fallback;
}
