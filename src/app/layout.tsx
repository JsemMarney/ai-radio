import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import type { CSSProperties } from "react";
import { JetBrains_Mono, Montserrat } from "next/font/google";
import { RadioProvider } from "@/components/RadioProvider";
import { PwaRegister } from "@/components/PwaRegister";
import { stationCssVars, stationIcons } from "@/lib/station-config";
import { getRequestStationConfig } from "@/lib/station-request";
import { getSiteOrigin, stationShareMetadata } from "@/lib/station-metadata";
import { isDefaultStation, isMultiStation } from "@/lib/stations";
import "./globals.css";

// Montserrat všude — text, nadpisy i čísla (globals.css z něj skládá --font-sans/display/mono).
const montserrat = Montserrat({
  variable: "--font-montserrat",
  subsets: ["latin", "latin-ext"],
});

// Skutečný mono font jen pro čísla a meta v přehrávači (hodiny, počty, časy) — `--font-data`.
const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains",
  subsets: ["latin", "latin-ext"],
});

/** Metadata podle stanice požadavku (cookie / ?station=) — výchozí stanice beze změny. */
export async function generateMetadata(): Promise<Metadata> {
  const station = await getRequestStationConfig();
  const own = !isDefaultStation(station.id);
  const icons = stationIcons(station.id);
  return {
    title: `${station.name} — live radio`,
    description: station.description,
    metadataBase: new URL(await getSiteOrigin()),
    ...stationShareMetadata(station, { pathname: "/player" }),
    applicationName: station.name,
    appleWebApp: {
      capable: true,
      title: station.name,
      statusBarStyle: "black-translucent",
    },
    icons: own
      ? {
          // Další stanice: PNG ikony z public/brand/<id>/ (když jsou), jinak logo SVG.
          icon: [
            ...(icons.icon32 ? [{ url: icons.icon32, sizes: "32x32", type: "image/png" }] : []),
            ...(icons.icon192 ? [{ url: icons.icon192, sizes: "192x192", type: "image/png" }] : []),
            { url: station.logoUrl, type: "image/svg+xml" },
          ],
          shortcut: icons.icon32 ?? station.logoUrl,
          apple: [{ url: icons.appleTouch ?? icons.icon192 ?? station.logoUrl, ...(icons.appleTouch ? { sizes: "180x180", type: "image/png" } : {}) }],
        }
      : {
          icon: [
            { url: "/icons/icon-16.png", sizes: "16x16", type: "image/png" },
            { url: "/icons/icon-32.png", sizes: "32x32", type: "image/png" },
            { url: "/brand/logo.svg", type: "image/svg+xml" },
          ],
          shortcut: "/icons/icon-32.png",
          // ?v= obejde ikonu, kterou si Safari zapamatoval dřív (jinak dá na plochu jen písmeno).
          apple: [
            { url: "/icons/apple-touch-icon-120.png?v=4", sizes: "120x120", type: "image/png" },
            { url: "/icons/apple-touch-icon-152.png?v=4", sizes: "152x152", type: "image/png" },
            { url: "/icons/apple-touch-icon-167.png?v=4", sizes: "167x167", type: "image/png" },
            { url: "/icons/apple-touch-icon-180.png?v=4", sizes: "180x180", type: "image/png" },
          ],
        },
    // Manifest PWA je taky per stanice (jméno, barvy, start_url s ?station=).
    manifest: own || isMultiStation() ? `/manifest.webmanifest?station=${encodeURIComponent(station.id)}` : "/manifest.webmanifest",
    formatDetection: { telephone: false },
  };
}

export async function generateViewport(): Promise<Viewport> {
  const station = await getRequestStationConfig();
  return {
    themeColor: station.colorBg,
    colorScheme: "dark",
    // Obsah až pod výřez/notch (aplikace na ploše); okraje řeší safe-area paddingy.
    viewportFit: "cover",
  };
}

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // Dynamické renderování — jinak by Next nemohl doplnit CSP nonce ke skriptům.
  await connection();
  const station = await getRequestStationConfig();
  // `data-station-param` jen u jiné než výchozí stanice (víc stanic) — klient pak přidá ?station=.
  const stationParam = isMultiStation() && !isDefaultStation(station.id) ? station.id : undefined;
  return (
    <html
      lang="cs"
      className={`${montserrat.variable} ${jetbrainsMono.variable} h-full antialiased`}
      data-station={station.id}
      data-station-param={stationParam}
      data-station-pin={isMultiStation() ? station.id : undefined}
      style={stationCssVars(station) as CSSProperties}
    >
      <body className="flex min-h-full flex-col">
        <PwaRegister />
        <RadioProvider>{children}</RadioProvider>
      </body>
    </html>
  );
}
