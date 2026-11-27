import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getRequestStationConfig, getStationSwitcherList } from "@/lib/station-request";
import { stationShareMetadata } from "@/lib/station-metadata";
import { LISTENER_TABS, RETIRED_PLAYER_SLUGS } from "@/lib/page-tabs";
import { PlayerClient } from "../PlayerClient";

type Props = { params: Promise<{ tab: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { tab } = await params;
  const t = LISTENER_TABS.find((x) => x.slug === tab && x.slug);
  const station = await getRequestStationConfig();
  return {
    title: t ? `${t.label} — ${station.name}` : station.name,
    ...stationShareMetadata(station, { pathname: `/player/${tab}` }),
  };
}

export default async function PlayerTabPage({ params }: Props) {
  const { tab } = await params;
  if (RETIRED_PLAYER_SLUGS.includes(tab)) redirect("/player");
  const t = LISTENER_TABS.find((x) => x.slug === tab && x.slug);
  if (!t) notFound();
  const [station, stations] = await Promise.all([getRequestStationConfig(), getStationSwitcherList()]);
  return <PlayerClient station={station} stations={stations} initialTab={t.tab} />;
}
