import type { Metadata } from "next";
import { getRequestStationConfig } from "@/lib/station-request";
import { stationShareMetadata } from "@/lib/station-metadata";

// Stanici určuje ?station= (proxy ji dává do hlavičky x-station) — crawler nemá cookie.
export async function generateMetadata(): Promise<Metadata> {
  const station = await getRequestStationConfig();
  const description = `Poslouchej živý stream ${station.name}.`;
  return {
    title: `${station.name} — Live Player`,
    description,
    ...stationShareMetadata(station, { pathname: "/player", description: station.description }),
  };
}

export default function PlayerLayout({ children }: LayoutProps<"/player">) {
  return children;
}
