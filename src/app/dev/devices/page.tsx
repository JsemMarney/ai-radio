import { notFound } from "next/navigation";
import { DeviceGrid } from "./DeviceGrid";

export const dynamic = "force-dynamic";

/** Náhled přehrávače na různých mobilech a tabletech vedle sebe — jen lokálně (ne v produkci). */
export default function DevicesPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <DeviceGrid />;
}
