import Link from "next/link";
import type { ReactNode } from "react";
import { getRequestStationConfig } from "@/lib/station-request";

/** Společné rozvržení právních stránek (Zásady ochrany osobních údajů, Podmínky použití). */
export async function LegalPage({
  title,
  updated,
  children,
}: {
  title: string;
  updated: string;
  children: ReactNode;
}) {
  const station = await getRequestStationConfig();
  return (
    <div lang="cs" className="ambient flex min-h-screen flex-col pt-[env(safe-area-inset-top)]">
      <header className="border-b border-[var(--line)] bg-[var(--bg-deep)]/60 backdrop-blur-xl">
        <div className="mx-auto flex h-14 w-full max-w-3xl items-center justify-between gap-3 px-4 sm:px-6">
          <Link href="/player" className="flex min-w-0 items-center gap-2 truncate font-bold tracking-tight">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={station.logoUrl} alt="" className="h-7 w-7" />
            {station.name}
          </Link>
          <Link
            href="/player"
            className="shrink-0 text-sm text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)]"
          >
            ← Zpět do rádia
          </Link>
        </div>
      </header>
      <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 sm:px-6 sm:py-12">
        <h1 className="text-3xl font-extrabold tracking-tight break-words sm:text-4xl">{title}</h1>
        <p className="mt-2 text-sm text-[var(--ink-muted)]">Naposledy aktualizováno: {updated}</p>
        <div className="mt-8 space-y-4 text-[15px] leading-relaxed text-[var(--ink)]/90 [&_a]:text-[var(--accent-soft)] [&_a]:underline [&_a]:underline-offset-2 [&_h2]:!mt-10 [&_h2]:text-xl [&_h2]:font-bold [&_h2]:tracking-tight [&_h2]:text-[var(--ink)] [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5">
          {children}
        </div>
      </main>
      <footer className="border-t border-[var(--line)] pb-[env(safe-area-inset-bottom)]">
        <div className="mx-auto flex w-full max-w-3xl flex-wrap gap-x-5 gap-y-2 px-4 py-5 text-xs text-[var(--ink-muted)] sm:px-6">
          <span>{station.name}</span>
          <Link href="/privacy" className="hover:text-[var(--ink)]">
            Ochrana osobních údajů
          </Link>
          <Link href="/terms" className="hover:text-[var(--ink)]">
            Podmínky použití
          </Link>
        </div>
      </footer>
    </div>
  );
}

/** Kontakt na provozovatele: STATION_CONTACT_EMAIL, jinak záložka Navrhnout novou. */
export function ContactLine() {
  const email = process.env.STATION_CONTACT_EMAIL?.trim();
  return email ? (
    <a href={`mailto:${email}`}>{email}</a>
  ) : (
    <>
      záložka <Link href="/player/suggest">Navrhnout novou</Link> na stránce přehrávače (do poznámky
      napiš „soukromí“)
    </>
  );
}

/** Zvýrazněná značka `[doplnit: …]` — provozovatel musí údaj před spuštěním doplnit. */
export function Fill({ children }: { children: ReactNode }) {
  return (
    <mark className="rounded bg-yellow-300 px-1 font-semibold text-black ring-1 ring-yellow-500">{children}</mark>
  );
}
