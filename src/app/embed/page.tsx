import { getRequestStationConfig } from "@/lib/station-request";
import { stationPath } from "@/lib/station-metadata";
import { EmbedPlayer } from "./EmbedPlayer";

export default async function EmbedPage() {
  const { name, id } = await getRequestStationConfig();
  return <EmbedPlayer stationName={name} playerHref={stationPath("/player", id)} />;
}
