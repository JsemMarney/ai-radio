import { notFound } from "next/navigation";
import Link from "next/link";
import type { PublicQuiz } from "@/lib/radio-engine";
import { ActivitiesPanel } from "@/components/player/ActivitiesPanel";

export const dynamic = "force-dynamic";

const VARIANTS = [
  ["open", "Otevřená otázka"],
  ["empty", "Bez odpovědi"],
  ["closed", "Uzavřená otázka"],
  ["both", "Kvíz + otázka dne zároveň"],
  ["revealed", "Kvíz odhalený + otázka"],
] as const;

const QUIZ: PublicQuiz = {
  id: "preview",
  kind: "year",
  phase: "open",
  artist: "????",
  title: "????",
  answers: 4,
  result: null,
};

/** Náhled záložky „Kvíz a otázka dne“ s vymyšlenými daty — jen lokálně (ne v produkci). */
export default async function QuizPreviewPage({
  searchParams,
}: {
  searchParams: Promise<{ v?: string }>;
}) {
  if (process.env.NODE_ENV === "production") notFound();
  const { v } = await searchParams;
  const variant = VARIANTS.find(([k]) => k === v)?.[0] ?? "open";
  return (
    <main className="mx-auto max-w-xl px-4 py-8">
      <div className="mb-4 flex flex-wrap gap-2">
        {VARIANTS.map(([k, label]) => (
          <Link
            key={k}
            href={`/dev/quiz-preview?v=${k}`}
            className={`rounded-md px-3 py-1.5 text-sm ${k === variant ? "bg-[var(--accent)] text-[var(--ink)]" : "bg-[var(--bg-panel)] text-[var(--ink-muted)]"}`}
          >
            {label}
          </Link>
        ))}
      </div>
      <ActivitiesPanel
        preview={variant === "empty" || variant === "closed" ? variant : "open"}
        previewQuiz={
          variant === "revealed"
            ? {
                ...QUIZ,
                phase: "revealed",
                artist: "Avicii",
                title: "Hey Brother",
                result: { answer: "2013", winners: ["Martin", "Lucka"], right: 3, total: 6, closest: null },
              }
            : variant === "both"
              ? QUIZ
              : undefined
        }
      />
    </main>
  );
}
