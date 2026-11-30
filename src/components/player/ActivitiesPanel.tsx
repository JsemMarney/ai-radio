"use client";

import type { PublicQuiz } from "@/lib/radio-engine";
import { stationStorageKey } from "@/lib/station-client";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { useVisiblePoll } from "@/lib/use-visible-poll";
import { clientId, FROM_KEY, QuizPanel, read, write } from "@/components/player/QuizPanel";

const ANSWER_KEY = "ai-radio-day-answer";

type Question = {
  date: string;
  text: string;
  open: boolean;
  closesAt?: number;
  closed?: boolean;
  read: boolean;
  answers: number;
};

/** „zbývá 2 h 15 min“ / „zbývá 12 min“ do konce sběru odpovědí. */
function untilClose(closesAt: number | undefined, now: number): string | null {
  if (!closesAt || closesAt <= now) return null;
  const min = Math.ceil((closesAt - now) / 60_000);
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `zbývá ${h} h${m ? ` ${m} min` : ""}` : `zbývá ${m} min`;
}

const inputClass =
  "mt-1 block w-full border-b border-[var(--line-strong)] bg-transparent py-1.5 text-sm text-[var(--ink)] outline-none placeholder:text-[var(--ink-faint)] focus:border-[var(--accent)]";

function readMyAnswer(date: string): string | null {
  try {
    const raw = JSON.parse(read(stationStorageKey(ANSWER_KEY)) ?? "null") as { date: string; text: string } | null;
    return raw && raw.date === date ? raw.text : null;
  } catch {
    return null;
  }
}

/** Záložka „Kvíz“: otázka dne (odpověď z webu). */
export function ActivitiesPanel({
  preview,
  previewQuiz,
}: {
  preview?: "empty" | "open" | "closed";
  previewQuiz?: PublicQuiz;
} = {}) {
  const [question, setQuestion] = useState<Question | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(0);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [mine, setMine] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setNow(Date.now());
    // Náhled pro vývoj (/dev/quiz-preview): vymyšlená data, nic se neposílá na server.
    if (preview) {
      const now = Date.now();
      setQuestion({
        date: "preview",
        text: "Na čí koncert byste chtěli jít?",
        open: preview !== "closed",
        closed: preview === "closed",
        closesAt: now + 6 * 3600_000,
        read: false,
        answers: 12,
      });
      setMine(preview === "empty" ? null : "Chtěl bych na koncert Řezníka, protože má fakt super hudbu.");
      setLoaded(true);
      return;
    }
    try {
      // Bez no-store: dva pollery na stránce (záložky + panel) sdílí HTTP cache prohlížeče (max-age 10 s).
      const res = await fetch("/api/radio/activities");
      const data = (await res.json()) as { question?: Question | null };
      setQuestion(data.question ?? null);
      if (data.question) setMine(readMyAnswer(data.question.date));
    } catch {
      // offline — zkusí to znovu
    } finally {
      setLoaded(true);
    }
  }, [preview]);

  useEffect(() => {
    const t = setTimeout(() => setName(read(FROM_KEY) ?? ""), 0);
    return () => clearTimeout(t);
  }, []);

  // Otázka i body přibývají během vysílání → obnovit, když je stránka vidět.
  useVisiblePoll(load, 30_000);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!question || busy || preview) return;
    const answer = text.trim();
    if (answer.length < 2) {
      setError("Napiš odpověď.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/radio/activities", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), text: answer, client: clientId() }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!data.ok) {
        setError(data.error ?? "Odpověď se nepodařilo odeslat.");
        return;
      }
      if (name.trim()) write(FROM_KEY, name.trim());
      write(stationStorageKey(ANSWER_KEY), JSON.stringify({ date: question.date, text: answer }));
      setMine(answer);
      setText("");
    } catch {
      setError("Odpověď se nepodařilo odeslat, zkus to znovu.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Běžící kvíz je ve stejném stylu jako otázka dne — obojí v jedné záložce. */}
      <QuizPanel preview={previewQuiz} />
      <section className="rounded-lg border border-[var(--line)] bg-[var(--bg-panel)] p-4">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h3 className="label">Otázka dne</h3>
          {question ? (
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                question.open && !question.closed
                  ? "bg-[var(--accent)]/20 text-[var(--accent-soft)]"
                  : "bg-[var(--line)] text-[var(--ink-muted)]"
              }`}
            >
              {question.read ? "Přečteno ve vysílání" : question.closed || !question.open ? "Uzavřeno" : "Otevřeno"}
            </span>
          ) : null}
        </div>
        {!loaded ? (
          <p className="text-sm text-[var(--ink-muted)]">Načítám…</p>
        ) : !question ? (
          <p className="text-sm text-[var(--ink-muted)]">
            Dnešní otázka ještě nezazněla. Moderátoři ji položí ve vysílání, pak sem můžeš poslat odpověď.
          </p>
        ) : (
          <>
            <p className="text-lg font-semibold leading-snug text-[var(--ink)]">{question.text}</p>
            {question.open && question.closesAt && !question.closed ? (
              <p className="mt-1 text-xs text-[var(--ink-faint)]">
                Odpovědi do{" "}
                {new Date(question.closesAt).toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Prague" })}
                {untilClose(question.closesAt, now) ? ` · ${untilClose(question.closesAt, now)}` : ""}
              </p>
            ) : null}
            {mine ? (
              <div className="mt-3 rounded-md border-l-2 border-[var(--accent)] bg-[var(--bg-deep)] px-3 py-2">
                <p className="text-xs text-[var(--ink-muted)]">Tvoje odpověď</p>
                <p className="mt-0.5 text-sm text-[var(--ink)]">{mine}</p>
                {question.read ? null : (
                  <p className="mt-1 text-xs text-[var(--ink-muted)]">Nejlepší odpovědi přečteme ve vysílání.</p>
                )}
              </div>
            ) : question.read ? (
              <p className="mt-2 text-sm text-[var(--ink-muted)]">
                Odpovědi jsme už přečetli ve vysílání. Zítra je nová otázka.
              </p>
            ) : question.closed ? (
              <p className="mt-2 text-sm text-[var(--ink-muted)]">
                Odpovědi se sbíraly do uzávěrky. Nejlepší přečteme ve vysílání, zítra bude nová otázka.
              </p>
            ) : (
              <form onSubmit={submit} className="mt-2 space-y-3">
                <label className="block text-xs text-[var(--ink-muted)]">
                  Jméno <span className="text-[var(--ink-faint)]">(nepovinné, přečteme ho s odpovědí)</span>
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={24}
                    placeholder="Martin"
                    autoComplete="given-name"
                    className={inputClass}
                  />
                </label>
                <label className="block text-xs text-[var(--ink-muted)]">
                  Odpověď <span className="text-[var(--ink-faint)]">({140 - text.length} znaků)</span>
                  <textarea
                    value={text}
                    onChange={(e) => setText(e.target.value.slice(0, 140))}
                    rows={2}
                    required
                    className={`${inputClass} resize-none`}
                  />
                </label>
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs text-[var(--ink-faint)]">
                    Jedna odpověď na posluchače{question.answers ? ` · zatím ${question.answers}` : ""}.
                  </p>
                  <button
                    type="submit"
                    disabled={busy || text.trim().length < 2}
                    className="shrink-0 rounded-md bg-[var(--accent)] px-5 py-2 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--accent-soft)] disabled:opacity-50"
                  >
                    {busy ? "Posílám…" : "Odeslat"}
                  </button>
                </div>
              </form>
            )}
            {error ? (
              <p className="mt-2 text-sm text-[var(--danger)]" role="alert">
                {error}
              </p>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
