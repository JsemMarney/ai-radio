import { getRequestStationConfig, getStationSwitcherList } from "@/lib/station-request";
import { PlayerClient } from "./PlayerClient";

export default async function PlayerPage() {
  const [station, stations] = await Promise.all([getRequestStationConfig(), getStationSwitcherList()]);
  return <PlayerClient station={station} stations={stations} />;
}
