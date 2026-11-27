"use client";

import { useCallback, useState } from "react";
import { useVisiblePoll } from "@/lib/use-visible-poll";
import type { AiDjDraft, AiDjSettings, AiDjState } from "@/lib/ai-dj";

/** Počet skladeb (1–100) — uloží se po opuštění pole nebo Enteru. */
function GapInput({
  value,
  label,
  onCommit,
  disabled = false,
}: {
  value: number;
  label: string;
  onCommit: (n: number) => void;
  disabled?: boolean;
}) {
  const [text, setText] = useState(String(value));
  const commit = () => {
    const n = Math.round(Number(text));
    if (!Number.isFinite(n) || n < 1) {
      setText(String(value));
      return;
    }
    const v = Math.min(100, n);
    setText(String(v));
    if (v !== value) onCommit(v);
  };
  return (
    <input
      type="number"
      inputMode="numeric"
      min={1}
      max={100}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
      aria-label={label}
      disabled={disabled}
      className="w-14 border-b border-[var(--line-strong)] bg-transparent py-1 text-center text-sm text-[var(--ink)] outline-none disabled:cursor-not-allowed disabled:opacity-50"
    />
  );
}

type FlagKey =
  | "weather"
  | "news"
  | "hourlyNews"
  | "sport"
  | "invite"
  | "singing"
  | "trivia"
  | "chat"
  | "quiz"
  | "dayQuestion"
  | "voiceReplies"
  | "handover"
  | "dailySummary"
  | "onlyWithListeners";

/** Co moderátor sám dělá — přepínače ve studiu, po skupinách. */
const FLAG_GROUPS: { title: string; items: { key: FlagKey; label: string; hint: string }[] }[] = [
  {
    title: "O čem mluví",
    items: [
      { key: "weather", label: "Počasí", hint: "čas a počasí, občas zmínka, když se změní" },
      { key: "news", label: "Zprávy", hint: "krátké titulky z iRozhlasu a ČT24" },
      { key: "hourlyNews", label: "Zprávy v celou", hint: "kolem celé hodiny, jednou za 3 h" },
      { key: "trivia", label: "Zajímavosti o interpretech", hint: "krátký fakt z Wikipedie k další písničce, o každém jednou za 14 dní" },
      { key: "sport", label: "Sport", hint: "čerstvé sportovní novinky (ČT sport), nejvýš 1× za 1,5 h" },
      { key: "invite", label: "Pozvánky na web", hint: "zve na přání, vzkazy a hlasovky" },
      {
        key: "chat",
        label: "Pokec moderátorů",
        hint: "když mají směnu dva: krátký rozhovor 4–6 replik (~2,5× dražší než běžný vstup), jen do 85 % dnešního přídělu kreditů",
      },
      { key: "singing", label: "Zpívání", hint: "občas si zanotuje vlastní popěvek" },
    ],
  },
  {
    title: "Posluchači",
    items: [
      { key: "quiz", label: "Kvíz", hint: "sám občas vyhlásí kvíz, v neděli večer vítězové týdne" },
      { key: "dayQuestion", label: "Otázka dne", hint: "jednou denně otázka, po 40 min přečte odpovědi" },
      { key: "voiceReplies", label: "Odpovědi na hlasovky", hint: "po hlasovce posluchače odpoví" },
    ],
  },
  {
    title: "Provoz",
    items: [
      { key: "handover", label: "Předávka směny", hint: "moderátoři se při změně směny rozloučí a představí" },
      { key: "dailySummary", label: "Denní shrnutí", hint: "večer krátce shrne den v rádiu" },
      { key: "onlyWithListeners", label: "Jen když někdo poslouchá", hint: "do prázdna nemluví, šetří kredity" },
    ],
  },
];

/** Témata pro ruční vstup. */
const TOPICS: { value: string; label: string }[] = [
  { value: "", label: "Téma: náhodně" },
  { value: "music", label: "Hudba" },
  { value: "vibe", label: "Nálada" },
  { value: "time-weather", label: "Čas a počasí" },
  { value: "news", label: "Zprávy" },
  { value: "sport", label: "Sport" },
  { value: "trivia", label: "Zajímavost o interpretovi" },
  { value: "invite", label: "Pozvánka na web" },
  { value: "chat", label: "Pokec (dva moderátoři)" },
];

/** Malý přepínač (role switch). */
function Toggle({
  on,
  disabled,
  label,
  onChange,
}: {
  on: boolean;
  disabled?: boolean;
  label: string;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-40 ${
        on ? "bg-[var(--accent)]" : "bg-[var(--line-strong)]"
      }`}
    >
      <span
        className={`absolute top-0.5 h-4 w-4 rounded-full bg-[var(--ink)] transition-transform ${
          on ? "translate-x-[18px]" : "translate-x-0.5"
        }`}
      />
    </button>
  );
}

/** Návrh ručního vstupu: text jde upravit, namluví se až po „Namluvit a pustit“. */
function DraftReview({
  draft,
  disabled,
  onApprove,
  onRewrite,
  onDiscard,
}: {
  draft: AiDjDraft;
  disabled: boolean;
  onApprove: (lines: string[]) => void;
  onRewrite: () => void;
  onDiscard: () => void;
}) {
  const [texts, setTexts] = useState(() => draft.lines.map((l) => l.text));
  const multi = draft.lines.length > 1;
  return (
    <div className="mt-4 rounded-xl border border-[var(--accent)]/60 bg-[var(--bg-deep)]/60 p-3">
      <p className="text-sm font-semibold text-[var(--ink)]">Návrh vstupu — zkontroluj ho</p>
      <p className="mt-0.5 text-xs text-[var(--ink-faint)]">
        {FOCUS_LABEL[draft.focus] ?? draft.focus}
        {draft.forLabel ? ` · uvádí ${draft.forLabel}` : ""} · namluví se až po schválení, platí do začátku té
        písničky
      </p>
      <div className="mt-3 space-y-3">
        {draft.lines.map((line, i) => (
          <label key={i} className="block text-xs text-[var(--ink-muted)]">
            {multi ? line.name : "Text"}
            <textarea
              value={texts[i] ?? ""}
              onChange={(e) => setTexts((t) => t.map((x, j) => (j === i ? e.target.value.slice(0, 600) : x)))}
              rows={3}
              className="mt-1 w-full rounded-lg border border-[var(--line)] bg-[var(--bg-deep)] p-2 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
            />
          </label>
        ))}
      </div>
      <p className="mt-1 text-xs text-[var(--ink-faint)]">
        Tagy v hranatých závorkách ([excited], [laughs]…) jsou emoce hlasu, nahlas se nečtou.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={disabled || texts.every((t) => !t.trim())}
          onClick={() => onApprove(texts)}
          className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--accent-soft)] disabled:opacity-50"
        >
          Namluvit a pustit
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={onRewrite}
          className="rounded-full border border-[var(--line-strong)] px-4 py-1.5 text-sm font-semibold text-[var(--ink)] transition-colors hover:border-[var(--accent)] disabled:opacity-50"
        >
          Napsat znovu
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={onDiscard}
          className="rounded-full px-3 py-1.5 text-sm text-[var(--ink-muted)] transition-colors hover:text-[var(--danger)] disabled:opacity-50"
        >
          Zahodit
        </button>
      </div>
    </div>
  );
}

/** AI moderátor — mluví mezi písničkami tvým naklonovaným hlasem. */
const FOCUS_LABEL: Record<string, string> = {
  "time-weather": "čas a počasí",
  listeners: "vzkazy",
  news: "zprávy",
  sport: "sport",
  trivia: "zajímavost o interpretovi",
  music: "hudba",
  vibe: "nálada",
  invite: "pozvánka",
  quiz: "kvíz",
  "quiz-answer": "odpověď na kvíz",
  "quiz-winners": "vítězové kvízu",
  question: "otázka dne",
  "question-read": "odpovědi na otázku dne",
  "hourly-news": "zprávy v celou",
  "voice-reply": "odpověď na hlasovku",
  request: "přání",
  handover: "předávka směny",
  "daily-summary": "denní shrnutí",
  "city-news": "zprávy z města (FiveM)",
  chat: "pokec moderátorů",
};

export function AiDjPanel() {
  const [state, setState] = useState<AiDjState | null>(null);
  const [busy, setBusy] = useState(false);
  const [topic, setTopic] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/radio/ai-dj", { cache: "no-store" });
      if (!res.ok) return;
      setState((await res.json()) as AiDjState);
    } catch {
      // offline
    }
  }, []);

  /**
   * Čeká se na vstup z tlačítka: hodnota = lastAt ze serveru před kliknutím
   * (hotovo, až se změní — nezávisí na hodinách prohlížeče). undefined = nečeká se.
   */
  const [awaitingFrom, setAwaitingFrom] = useState<string | null | undefined>(
    undefined,
  );
  const lastAtBefore = awaitingFrom === undefined ? null : awaitingFrom;
  const awaiting = awaitingFrom !== undefined;
  const generating = Boolean(state?.generating);
  const fastPoll = generating || awaiting;
  // Během přípravy vstupu častěji, ať je hned vidět výsledek.
  useVisiblePoll(load, fastPoll ? 3_000 : 15_000);

  // Vstup z tlačítka dokončen (lastAt se změnil) → hláška podle výsledku.
  if (awaiting && state && !state.generating && state.lastAt !== lastAtBefore) {
    setAwaitingFrom(undefined);
    setMessage(
      state.lastError
        ? { ok: false, text: state.lastError }
        : state.draft
          ? { ok: true, text: "Návrh je hotový — zkontroluj ho níž a pak dej Namluvit a pustit." }
          : {
              ok: true,
              text: "Vstup je připravený — zazní na začátku další písničky.",
            },
    );
  }

  async function save(patch: Partial<AiDjSettings>) {
    if (!state) return;
    setState({ ...state, settings: { ...state.settings, ...patch } });
    try {
      const res = await fetch("/api/radio/ai-dj", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (res.ok) setState((await res.json()) as AiDjState);
    } catch {
      setMessage({ ok: false, text: "Nastavení se nepodařilo uložit." });
    }
  }

  async function rate(id: string, value: 1 | -1 | 0) {
    setState((s) =>
      s
        ? {
            ...s,
            log: s.log.map((e) =>
              e.id === id ? { ...e, rating: value || undefined } : e,
            ),
          }
        : s,
    );
    try {
      const res = await fetch("/api/radio/ai-dj", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rate: { id, value } }),
      });
      if (res.ok) setState((await res.json()) as AiDjState);
    } catch {
      setMessage({ ok: false, text: "Hodnocení se nepodařilo uložit." });
    }
  }

  async function speakNow(quiz?: "year" | "artist", focus?: string) {
    setBusy(true);
    const before = state?.lastAt ?? null;
    const draft = !quiz && state?.settings.reviewManual !== false;
    setMessage({
      ok: true,
      text: quiz ? "Chystám kvíz…" : draft ? "Píšu návrh vstupu…" : "Píšu a namlouvám vstup…",
    });
    try {
      const res = await fetch("/api/radio/ai-dj/now", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(quiz ? { quiz } : { ...(focus ? { focus } : {}), draft }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (data.ok) setAwaitingFrom(before);
      setMessage(
        data.ok
          ? {
              ok: true,
              text: quiz
                ? `Kvíz na ${quiz === "artist" ? "interpreta" : "rok"} — otázka zazní na začátku další písničky, posluchačům se na webu otevře kvíz.`
                : draft
                  ? "Píšu návrh — za chvilku se tu objeví ke kontrole."
                  : "Píšu a namlouvám vstup — zazní na začátku další písničky.",
            }
          : { ok: false, text: data.error ?? "Vstup se nepovedl." },
      );
    } catch {
      setMessage({ ok: false, text: "Server neodpovídá." });
    } finally {
      setBusy(false);
      void load();
    }
  }

  async function draftAction(body: { id: string; lines?: string[]; discard?: boolean }) {
    setBusy(true);
    const before = state?.lastAt ?? null;
    try {
      const res = await fetch("/api/radio/ai-dj/draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!data.ok) setMessage({ ok: false, text: data.error ?? "Nepovedlo se." });
      else if (body.discard) setMessage({ ok: true, text: "Návrh zahozen." });
      else {
        setAwaitingFrom(before);
        setMessage({ ok: true, text: "Namlouvám — zazní na začátku další písničky." });
      }
    } catch {
      setMessage({ ok: false, text: "Server neodpovídá." });
    } finally {
      setBusy(false);
      void load();
    }
  }

  if (!state) {
    return (
      <section>
        <h2 className="label mb-3">AI moderátor</h2>
        <p className="text-sm text-[var(--ink-muted)]">Načítám…</p>
      </section>
    );
  }

  const s = state.settings;
  const gapMax = Math.max(s.everyTracks, s.everyTracksMax ?? s.everyTracks);
  const autoOn = s.autoSpacing !== false;
  const reserve = s.autoSpacingReserve ?? 1;
  // Rozestup, který opravdu platí (starší broadcaster ho neposílá → ruční nastavení).
  const spacing = state.budget.spacing ?? {
    min: s.everyTracks,
    max: gapMax,
    auto: false,
    reserve,
  };
  const spacingText =
    spacing.max === spacing.min ? `${spacing.min}` : `${spacing.min}–${spacing.max}`;
  const gapLabel =
    spacing.max === spacing.min
      ? `jednou za ${spacing.min} skladeb`
      : `náhodně po ${spacing.min}–${spacing.max} skladbách`;
  const ready = state.configured.claude && state.configured.voice;

  return (
    <section>
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h2 className="label">AI moderátor</h2>
        {ready ? (
          <button
            type="button"
            role="switch"
            aria-checked={s.enabled}
            onClick={() => void save({ enabled: !s.enabled })}
            className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
              s.enabled ? "bg-[var(--accent)]" : "bg-[var(--line-strong)]"
            }`}
            title={s.enabled ? "Vypnout" : "Zapnout"}
          >
            <span
              className={`absolute top-0.5 h-5 w-5 rounded-full bg-[var(--ink)] transition-transform ${
                s.enabled ? "translate-x-[22px]" : "translate-x-0.5"
              }`}
            />
          </button>
        ) : null}
      </div>

      {!ready ? (
        <div className="space-y-1 text-sm text-[var(--ink-muted)]">
          <p>
            Chybí nastavení v{" "}
            <code className="text-[var(--ink)]">.env.local</code> na serveru:
          </p>
          {!state.configured.claude ? (
            <p>
              • NVIDIA_API_KEY (build.nvidia.com, zdarma) nebo ANTHROPIC_API_KEY
            </p>
          ) : null}
          {!state.configured.voice ? (
            <p>• ELEVENLABS_API_KEY a ELEVENLABS_VOICE_ID (elevenlabs.io)</p>
          ) : null}
          <p className="pt-1 text-xs text-[var(--ink-faint)]">
            Pak restartuj rádio.
          </p>
        </div>
      ) : (
        <>
          <p className="text-sm text-[var(--ink-muted)]">
            {s.enabled
              ? `Mluví přes začátek písničky ${gapLabel}. Když jsi v éteru ty, mlčí.`
              : "Vypnutý — zapni přepínačem, nebo pusť jeden vstup ručně."}
          </p>
          <p className="mt-1 text-xs text-[var(--ink-faint)]">
            {state.activeHosts?.length
              ? `Směna: ${state.activeHosts.join(" & ")}${state.activeHosts.length > 1 ? " (rozhovor)" : ""}`
              : "Teď nikdo nemá směnu — hraje AutoDJ."}{" "}
            · moderátory a časy nastavíš v záložce Moderátoři · ve Frontě vidíš,
            u které skladby promluví
          </p>

          <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-xs text-[var(--ink-muted)]">
            <div className="col-span-2 flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 flex-1">
                <span className="block text-sm text-[var(--ink)]">
                  Rozestup automaticky (rezerva +{reserve})
                </span>
                <span className="block text-xs text-[var(--ink-faint)]">
                  podle zbylých kreditů a dnů do obnovy, přepočítává se průběžně
                </span>
              </span>
              <label className="flex items-center gap-1">
                rezerva +
                <select
                  value={reserve}
                  disabled={!autoOn}
                  onChange={(e) =>
                    void save({ autoSpacingReserve: Number(e.target.value) })
                  }
                  aria-label="Rezerva skladeb navíc"
                  className="border-b border-[var(--line-strong)] bg-transparent py-1 text-sm text-[var(--ink)] outline-none disabled:opacity-50"
                >
                  {/* Studio nabízí 0–3; vyšší uložená hodnota (max 5) se jen zobrazí. */}
                  {[...new Set([0, 1, 2, 3, reserve])].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <Toggle
                on={autoOn}
                label="Rozestup automaticky"
                onChange={(v) => void save({ autoSpacing: v })}
              />
            </div>
            {autoOn ? (
              <p className="col-span-2 text-xs">
                {spacing.auto ? (
                  <>
                    Teď platí:{" "}
                    <strong className="text-[var(--ink)]">
                      {spacingText} skladeb
                    </strong>{" "}
                    (automaticky z kreditů)
                  </>
                ) : (
                  <>
                    Doporučení z kreditů zatím není (chybí kredity nebo směny) — platí
                    ruční rozestup{" "}
                    <strong className="text-[var(--ink)]">
                      {spacingText} skladeb
                    </strong>
                    .
                  </>
                )}
              </p>
            ) : null}
            <label
              className={`col-span-2 flex flex-wrap items-center gap-x-2 gap-y-1 ${spacing.auto ? "opacity-60" : ""}`}
            >
              {spacing.auto ? "Ručně (teď se nepoužije):" : "Mluvit náhodně po"}
              <GapInput
                key={`min-${s.everyTracks}`}
                value={s.everyTracks}
                disabled={spacing.auto}
                label="Nejméně skladeb"
                onCommit={(n) =>
                  void save({
                    everyTracks: n,
                    everyTracksMax: Math.max(n, gapMax),
                  })
                }
              />
              až
              <GapInput
                key={`max-${gapMax}`}
                value={gapMax}
                disabled={spacing.auto}
                label="Nejvíc skladeb"
                onCommit={(n) =>
                  void save(
                    n < s.everyTracks
                      ? { everyTracks: n, everyTracksMax: n }
                      : { everyTracksMax: n },
                  )
                }
              />
              skladbách
              {spacing.auto ? (
                <span className="w-full text-[var(--ink-faint)]">
                  Ruční rozestup je záloha — platí, když automatiku vypneš nebo
                  chybí údaje o kreditech.
                </span>
              ) : null}
            </label>
          </div>

          <div className="mt-5 space-y-4">
            {FLAG_GROUPS.map((group) => (
              <div key={group.title}>
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-[var(--ink-faint)]">
                  {group.title}
                </h3>
                <ul className="divide-y divide-[var(--line)]">
                  {group.items.map((item) => {
                    const on = s[item.key] !== false;
                    const blocked = item.key === "hourlyNews" && !s.news;
                    const every = state.chatEveryMin ?? 40;
                    const hint =
                      item.key === "chat"
                        ? every > 0
                          ? `${item.hint}, nejvýš 1× za ${every} min`
                          : "vypnuto v .env (AI_DJ_CHAT_EVERY_MIN=0) — ručně ho pustíš z nabídky témat níž"
                        : item.hint;
                    return (
                      <li key={item.key} className="flex items-center gap-3 py-2">
                        <span className="min-w-0 flex-1">
                          <span
                            className={`block text-sm ${on && !blocked ? "text-[var(--ink)]" : "text-[var(--ink-muted)]"}`}
                          >
                            {item.label}
                          </span>
                          <span className="block text-xs text-[var(--ink-faint)]">
                            {blocked ? "nejdřív zapni Zprávy" : hint}
                          </span>
                        </span>
                        <Toggle
                          on={on && !blocked}
                          disabled={blocked}
                          label={item.label}
                          onChange={(v) => void save({ [item.key]: v })}
                        />
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>

          <details className="mt-4">
            <summary className="cursor-pointer text-sm font-semibold text-[var(--ink)]">
              Jak to ovládat
            </summary>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-[var(--ink-muted)]">
              <li>Hlavní přepínač nahoře: moderátor mluví sám, náhodně po zvoleném počtu skladeb.</li>
              <li>Přepínače výš: co smí říkat sám od sebe. Vypnuté téma sám nevybere.</li>
              <li>
                „Vstup na další písničku“: napíše vstup hned, zazní na začátku další skladby. V nabídce vybereš téma
                (třeba Sport), jinak si ho vybere sám. „Pokec“ je delší rozhovor dvou moderátorů (4–6 replik) —
                jde jen, když mají směnu dva.
              </li>
              <li>
                S volbou „nejdřív ukázat jako text“ uvidíš návrh, můžeš ho přepsat, napsat znovu nebo zahodit.
                Namluví se až po „Namluvit a pustit“.
              </li>
              <li>
                „Kvíz: rok“ a „Kvíz: kdo zpívá“: kvíz k další písničce. U „kdo zpívá“ je interpret na webu schovaný
                jako ????. Odpověď řekne po písničce.
              </li>
              <li>
                Tipy do kvízu a odpovědi na otázku dne zkontroluješ v panelu „Kvíz a otázka dne“ (sloupec
                Posluchači). Skrytá odpověď nezazní.
              </li>
              <li>Když mluvíš živě do mikrofonu, AI mlčí.</li>
              <li>U vstupů v historii dávej 👍 / 👎. Podle toho se učí styl.</li>
              <li>
                Moderátory, hlasy a směny nastavíš v záložce Moderátoři. Ve Frontě vidíš, u které skladby promluví.
              </li>
              <li>
                Kredity: denní příděl je zbytek měsíce rozdělený na zbývající dny. Když dojde, moderátor ten den
                mlčí.
              </li>
            </ul>
          </details>

          <details className="mt-4">
            <summary className="cursor-pointer text-sm font-semibold text-[var(--ink)]">
              Slovník výslovnosti
            </summary>
            <p className="mt-1 text-xs text-[var(--ink-faint)]">
              Jeden řádek = „jak se píše = jak se čte“, třeba{" "}
              <code>CA$HANOVA = kešanova</code>. Hlas čte přepis, text zůstává.
            </p>
            <textarea
              defaultValue={s.pronunciations ?? ""}
              onBlur={(e) => {
                if (e.target.value !== (s.pronunciations ?? ""))
                  void save({ pronunciations: e.target.value });
              }}
              rows={5}
              spellCheck={false}
              placeholder={
                "CA$HANOVA = kešanova\nΛTLΛS = atlas\nImagine Dragons = imedžin dragons"
              }
              aria-label="Slovník výslovnosti"
              className="mt-2 w-full rounded-xl border border-[var(--line)] bg-[var(--bg-deep)]/60 p-2 font-mono text-sm text-[var(--ink)]"
            />
          </details>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <select
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              aria-label="Téma vstupu"
              className="rounded-full border border-[var(--line-strong)] bg-[var(--bg-deep)] px-3 py-1.5 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
            >
              {TOPICS.map((t) => (
                <option
                  key={t.value}
                  value={t.value}
                  disabled={t.value === "chat" && (state.activeHosts?.length ?? 0) < 2}
                >
                  {t.label}
                  {t.value === "chat" && (state.activeHosts?.length ?? 0) < 2 ? " — jen se dvěma na směně" : ""}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy || state.generating || awaiting}
              onClick={() => void speakNow(undefined, topic || undefined)}
              className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--accent-soft)] disabled:opacity-50"
            >
              {busy || state.generating || awaiting
                ? "Připravuji…"
                : "Vstup na další písničku"}
            </button>
            {(["year", "artist"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                disabled={busy || state.generating || awaiting}
                onClick={() => void speakNow(kind)}
                title={
                  kind === "artist"
                    ? "Interpret další písničky bude na webu schovaný jako ????, posluchači ho hádají."
                    : "Posluchači hádají, z kterého roku je další písnička."
                }
                className="rounded-full border border-[var(--line-strong)] px-4 py-1.5 text-sm font-semibold text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
              >
                {kind === "artist" ? "Kvíz: kdo zpívá" : "Kvíz: rok"}
              </button>
            ))}
            <span className="text-xs text-[var(--ink-faint)]">
              dnes {state.budget.usedToday.toLocaleString("cs-CZ")} /{" "}
              {state.budget.todayAllowance.toLocaleString("cs-CZ")}
              {" · "}
              {state.budget.credits ? "předplatné" : "měsíc"}{" "}
              {state.budget.usedThisMonth.toLocaleString("cs-CZ")} /{" "}
              {state.budget.monthlyLimit.toLocaleString("cs-CZ")} kreditů
              {!state.budget.canSpeak ? " · dnes už nemluví" : ""}
            </span>
          </div>
          <label className="mt-2 flex items-center gap-2 text-xs text-[var(--ink-muted)]">
            <input
              type="checkbox"
              checked={s.reviewManual !== false}
              onChange={(e) => void save({ reviewManual: e.target.checked })}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            Ruční vstup nejdřív ukázat jako text (namluví se až po schválení, kredity jen za to, co pustíš)
          </label>

          {state.draft ? (
            <DraftReview
              key={state.draft.id}
              draft={state.draft}
              disabled={busy || state.generating || awaiting}
              onApprove={(lines) => void draftAction({ id: state.draft!.id, lines })}
              onRewrite={() => void speakNow(undefined, state.draft!.focus)}
              onDiscard={() => void draftAction({ id: state.draft!.id, discard: true })}
            />
          ) : null}

          {state.budget.credits || state.budget.advice ? (
            <div className="mt-4 rounded-xl bg-[var(--bg-deep)]/60 p-3 text-sm">
              {state.budget.credits ? (
                <>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-semibold text-[var(--ink)]">
                      ElevenLabs kredity
                    </span>
                    <span className="text-xs text-[var(--ink-faint)]">
                      {state.budget.credits.tier
                        ? `${state.budget.credits.tier} · `
                        : ""}
                      {state.budget.credits.resetAt
                        ? `obnova ${new Date(state.budget.credits.resetAt).toLocaleDateString("cs-CZ")}`
                        : ""}
                    </span>
                  </div>
                  <div className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--line)]">
                    <div
                      className="h-full bg-[var(--accent)]"
                      style={{
                        width: `${Math.min(100, (state.budget.credits.remaining / Math.max(1, state.budget.credits.total)) * 100)}%`,
                      }}
                    />
                  </div>
                  <p className="mt-2 text-xs text-[var(--ink-muted)]">
                    Zbývá{" "}
                    <strong className="text-[var(--ink)]">
                      {state.budget.credits.remaining.toLocaleString("cs-CZ")}
                    </strong>{" "}
                    z {state.budget.credits.total.toLocaleString("cs-CZ")}{" "}
                    (celkem)
                  </p>
                </>
              ) : (
                <p className="text-xs text-[var(--ink-faint)]">
                  Skutečné kredity se nenačetly — u ElevenLabs API klíče zapni
                  oprávnění „User: Read“. Zatím se počítá s AI_DJ_MONTHLY_CHARS.
                </p>
              )}
              {state.budget.advice ? (
                <p className="mt-2 text-xs text-[var(--ink-muted)]">
                  Vstup stojí průměrně ~{state.budget.advice.avgCost} kreditů,{" "}
                  {state.budget.advice.listenersOnly
                    ? "reálně se moderuje"
                    : "směny"}{" "}
                  ~{state.budget.advice.shiftHours} h denně
                  {state.budget.advice.listenersOnly
                    ? " (jen když někdo poslouchá)"
                    : ""}{" "}
                  → vyjde ~{state.budget.advice.perDay} vstupů denně. Doporučený
                  rozestup:{" "}
                  <strong className="text-[var(--ink)]">
                    {state.budget.advice.gapMin}–{state.budget.advice.gapMax}{" "}
                    skladeb
                  </strong>
                  {spacing.auto ? (
                    <>
                      {" "}
                      → s rezervou +{spacing.reserve} platí{" "}
                      <strong className="text-[var(--ink)]">
                        {spacingText}
                      </strong>{" "}
                      ✓
                    </>
                  ) : s.everyTracks !== state.budget.advice.gapMin ||
                    s.everyTracksMax !== state.budget.advice.gapMax ? (
                    <>
                      {" "}
                      <button
                        type="button"
                        onClick={() =>
                          void save({
                            everyTracks: state.budget.advice!.gapMin,
                            everyTracksMax: state.budget.advice!.gapMax,
                          })
                        }
                        className="ml-1 rounded-full bg-[var(--accent)] px-2 py-0.5 font-semibold text-[var(--ink)]"
                      >
                        Nastavit
                      </button>
                    </>
                  ) : (
                    " ✓"
                  )}
                </p>
              ) : null}
            </div>
          ) : null}

          {message ? (
            <p
              className={`mt-3 text-sm ${message.ok ? "text-[var(--ink-muted)]" : "text-[var(--danger)]"}`}
            >
              {message.text}
            </p>
          ) : null}
          {state.lastText ? (
            <blockquote className="mt-4 whitespace-pre-line rounded-xl bg-[var(--bg-deep)]/60 p-3 text-sm leading-snug text-[var(--ink-muted)]">
              „{state.lastText}“
            </blockquote>
          ) : null}
          {state.log?.length ? (
            <details className="mt-4">
              <summary className="cursor-pointer text-sm font-semibold text-[var(--ink)]">
                Historie vstupů ({state.log.length})
              </summary>
              <p className="mt-1 text-xs text-[var(--ink-faint)]">
                Palcem ohodnoť vstupy — AI dostane povedené jako vzor a
                nepovedené jako „takhle ne“.
              </p>
              <ul className="mt-2 space-y-2">
                {state.log.map((e) => (
                  <li
                    key={e.id}
                    className="rounded-xl bg-[var(--bg-deep)]/60 p-3 text-sm"
                  >
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-faint)]">
                      <span>
                        {new Date(e.at).toLocaleString("cs-CZ", {
                          day: "numeric",
                          month: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                          timeZone: "Europe/Prague",
                        })}
                      </span>
                      {e.airAt ? (
                        <span>
                          zazní ~
                          {new Date(e.airAt).toLocaleTimeString("cs-CZ", {
                            hour: "2-digit",
                            minute: "2-digit",
                            timeZone: "Europe/Prague",
                          })}
                        </span>
                      ) : null}
                      <span>{e.hosts.join(" & ")}</span>
                      <span>· {FOCUS_LABEL[e.focus] ?? e.focus}</span>
                      {e.cost ? <span>· {e.cost} kreditů</span> : null}
                      <span className="ml-auto flex gap-1">
                        {([1, -1] as const).map((v) => (
                          <button
                            key={v}
                            type="button"
                            aria-label={
                              v === 1 ? "Povedený vstup" : "Nepovedený vstup"
                            }
                            aria-pressed={e.rating === v}
                            onClick={() =>
                              void rate(e.id, e.rating === v ? 0 : v)
                            }
                            className={`rounded-full px-2 py-0.5 transition-colors ${
                              e.rating === v
                                ? "bg-[var(--accent)] text-[var(--ink)]"
                                : "bg-[var(--bg-deep)] hover:bg-[var(--accent-soft)]"
                            }`}
                          >
                            {v === 1 ? "👍" : "👎"}
                          </button>
                        ))}
                      </span>
                    </div>
                    <p className="mt-1 whitespace-pre-line text-[var(--ink-muted)]">
                      {e.text}
                    </p>
                    <audio
                      controls
                      preload="none"
                      src={`/api/radio/requests/voice?id=${e.id}`}
                      className="mt-2 h-8 w-full"
                    />
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {state.lastError && !message ? (
            <p className="mt-2 text-xs text-[var(--danger)]">
              Poslední chyba: {state.lastError}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
