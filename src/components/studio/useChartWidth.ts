"use client";

import { useEffect, useRef, useState } from "react";

/** Šířka kontejneru v px (graf se kreslí v reálných pixelech, takže text zůstane čitelný i na mobilu). */
export function useChartWidth(initial = 640) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => setWidth(Math.max(260, Math.round(el.clientWidth)));
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}
