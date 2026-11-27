import type { Metadata } from "next";
import { getRequestStationConfig, getStationSwitcherList } from "@/lib/station-request";
import { StudioClient } from "./StudioClient";

export const metadata: Metadata = {
  title: "Studio",
};

export default async function StudioPage() {
  const [station, stations] = await Promise.all([getRequestStationConfig(), getStationSwitcherList()]);
  return <StudioClient station={station} stations={stations} />;
}
