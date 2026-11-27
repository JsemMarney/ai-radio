import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./embed.css";

export const metadata: Metadata = {
  title: "Právě hraje",
  robots: { index: false },
};

export default function EmbedLayout({ children }: { children: ReactNode }) {
  return children;
}
