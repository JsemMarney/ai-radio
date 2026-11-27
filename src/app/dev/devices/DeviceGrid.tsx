"use client";

import { useState } from "react";

type Device = { name: string; w: number; h: number; kind: "phone" | "tablet" };

const DEVICES: Device[] = [
  { name: "Malý mobil (iPhone SE)", w: 375, h: 667, kind: "phone" },
  { name: "Android (Galaxy S)", w: 360, h: 780, kind: "phone" },
  { name: "iPhone 14/15", w: 390, h: 844, kind: "phone" },
  { name: "iPhone Pro Max", w: 430, h: 932, kind: "phone" },
  { name: "Malý tablet (iPad mini)", w: 744, h: 1133, kind: "tablet" },
  { name: "iPad 10,9″", w: 820, h: 1180, kind: "tablet" },
  { name: "Android tablet 10″", w: 800, h: 1280, kind: "tablet" },
  { name: "iPad Pro 12,9″", w: 1024, h: 1366, kind: "tablet" },
];

const PATHS = [
  ["/player", "Přání"],
  ["/player/suggest", "Návrhy"],
  ["/player/kviz", "Kvíz"],
] as const;

/** Iframe s /player v reálné velikosti zařízení, zmenšený, ať se jich vejde víc. */
export function DeviceGrid() {
  const [filter, setFilter] = useState<"all" | "phone" | "tablet">("all");
  const [landscape, setLandscape] = useState(false);
  const [scale, setScale] = useState(0.5);
  const [path, setPath] = useState<string>("/player");
  const [nonce, setNonce] = useState(0);

  const list = DEVICES.filter((d) => filter === "all" || d.kind === filter);
  const btn = (on: boolean) =>
    `rounded-md px-3 py-1.5 text-sm ${on ? "bg-[var(--accent)] text-[var(--ink)]" : "bg-[var(--bg-panel)] text-[var(--ink-muted)]"}`;

  return (
    <main className="min-h-screen bg-[var(--bg-deep)] p-4 text-[var(--ink)]">
      <div className="sticky top-0 z-20 mb-4 flex flex-wrap items-center gap-2 rounded-md border border-[var(--line)] bg-[var(--bg-mid)] p-3">
        {(["all", "phone", "tablet"] as const).map((k) => (
          <button key={k} className={btn(filter === k)} onClick={() => setFilter(k)}>
            {k === "all" ? "Vše" : k === "phone" ? "Mobily" : "Tablety"}
          </button>
        ))}
        <span className="mx-2 h-5 w-px bg-[var(--line-strong)]" />
        <button className={btn(landscape)} onClick={() => setLandscape(!landscape)}>
          {landscape ? "Na šířku" : "Na výšku"}
        </button>
        <span className="mx-2 h-5 w-px bg-[var(--line-strong)]" />
        {PATHS.map(([p, label]) => (
          <button key={p} className={btn(path === p)} onClick={() => setPath(p)}>
            {label}
          </button>
        ))}
        <span className="mx-2 h-5 w-px bg-[var(--line-strong)]" />
        <label className="flex items-center gap-2 text-sm text-[var(--ink-muted)]">
          Zoom {Math.round(scale * 100)} %
          <input
            type="range"
            min={0.25}
            max={1}
            step={0.05}
            value={scale}
            onChange={(e) => setScale(Number(e.target.value))}
          />
        </label>
        <button className={btn(false)} onClick={() => setNonce(nonce + 1)}>
          Obnovit
        </button>
      </div>

      <div className="flex flex-wrap items-start gap-6">
        {list.map((d) => {
          const w = landscape ? d.h : d.w;
          const h = landscape ? d.w : d.h;
          return (
            <figure key={d.name} className="m-0">
              <figcaption className="mb-1 text-xs text-[var(--ink-muted)]">
                {d.name} · {w}×{h}
              </figcaption>
              <div style={{ width: w * scale, height: h * scale }} className="overflow-hidden rounded-lg border border-[var(--line-strong)]">
                <iframe
                  key={`${nonce}-${path}-${w}-${h}`}
                  src={path}
                  title={d.name}
                  style={{ width: w, height: h, transform: `scale(${scale})`, transformOrigin: "0 0", border: 0 }}
                />
              </div>
            </figure>
          );
        })}
      </div>
    </main>
  );
}
