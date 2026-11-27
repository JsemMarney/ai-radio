"use client";

import { useCallback, useId, useRef, useState } from "react";
import { useVisiblePoll } from "@/lib/use-visible-poll";
import type { AiDjState, AiHost, FivemSettings, HostGender, HostRelation, HostWorld } from "@/lib/ai-dj";
import { HOST_LIMITS, defaultVocative, hostSpoken, hostWorld } from "@/lib/host-profile";
import { HostsWeekTimetable } from "@/components/studio/HostsWeekTimetable";
import type { FivemSnapshot } from "@/lib/fivem-state";

/** Pondělí první, jak je zvykem v Česku (hodnoty: 0 = neděle … 6 = sobota). */
const DAYS: [number, string][] = [
  [1, "Po"],
  [2, "Út"],
  [3, "St"],
  [4, "Čt"],
  [5, "Pá"],
  [6, "So"],
  [0, "Ne"],
];

const HOST_COLORS = ["#ff3d6e", "#ffb347", "#5cc8ff", "#8be28b", "#c69cff", "#ff8fb1"];

/** Návrhy vztahů (lze napsat cokoli vlastního). */
const RELATION_IDEAS = ["kámoš", "parťák ze studia", "rivalové ze srandy", "nejlepší kamarád", "mentor", "nováček", "sourozenec"];

/** Profil je u všech směn jednoho moderátora stejný. */
const PROFILE_KEYS = ["nickname", "vocative", "spoken", "gender", "age", "bio", "traits", "quirks", "relations", "world"] as const;
type Profile = Pick<AiHost, (typeof PROFILE_KEYS)[number]>;

const EMPTY_FIVEM: FivemSettings = { city: "", serverName: "", context: "" };

const FIELD_BASE =
  "block w-full border-b border-[var(--line-strong)] bg-transparent py-1 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]";
const FIELD = `mt-1 ${FIELD_BASE}`;
const BOX =
  "mt-1 w-full rounded-lg border border-[var(--line)] bg-[var(--bg-deep)] p-2 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]";
const SELECT_BASE =
  "block w-full rounded-full border border-[var(--line-strong)] bg-[var(--bg-deep)] px-3 py-1 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]";
const SELECT = `mt-1 ${SELECT_BASE}`;

function newHost(world: HostWorld = "radio"): AiHost {
  return {
    id: typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now()),
    name: "",
    voiceId: "",
    from: "06:00",
    to: "12:00",
    days: [0, 1, 2, 3, 4, 5, 6],
    enabled: true,
    world,
  };
}

function profileOf(h: AiHost): Profile {
  const out: Profile = {};
  for (const k of PROFILE_KEYS) if (h[k] !== undefined) (out as Record<string, unknown>)[k] = h[k];
  return out;
}

function toMin(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

const VOICE_RE = /^[A-Za-z0-9]{8,64}$/;

type FivemStatus = { tokenConfigured: boolean; tokenTooShort: boolean; snapshot: FivemSnapshot };

/** „před 3 min“ z času v ms. */
function ago(at: number | null | undefined, now: number): string {
  if (!at) return "nikdy";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `před ${s} s`;
  if (s < 3600) return `před ${Math.round(s / 60)} min`;
  return `před ${Math.round(s / 3600)} h`;
}

/** Studio → FiveM: poslední hlášení ze hry (jen čtení), ruční události a návod k tokenu. */
function FivemGamePanel() {
  const [status, setStatus] = useState<FivemStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  /** Čas posledního načtení — „před X min“ se počítá od něj (ne Date.now() při vykreslení). */
  const [now, setNow] = useState(0);
  const ids = useId();

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/radio/ai-dj/fivem", { cache: "no-store" });
      if (!res.ok) throw new Error();
      setStatus((await res.json()) as FivemStatus);
      setNow(Date.now());
      setError(null);
    } catch {
      setError("Stav ze hry se nepovedlo načíst.");
    }
  }, []);

  useVisiblePoll(load, 30_000);

  async function send() {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return;
    setSending(true);
    setMessage(null);
    try {
      const res = await fetch("/api/radio/ai-dj/fivem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events: lines }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<FivemStatus> & { ok?: boolean; added?: number; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error ?? "Uložení se nepovedlo.");
      setNow(Date.now());
      if (data.snapshot) setStatus({ tokenConfigured: !!data.tokenConfigured, tokenTooShort: !!data.tokenTooShort, snapshot: data.snapshot });
      setText("");
      const skipped = lines.length - (data.added ?? 0);
      setMessage({
        ok: true,
        text: `Přidáno ${data.added ?? 0}${skipped > 0 ? ` (${skipped} stejných z posledních 10 min přeskočeno)` : ""}.`,
      });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Uložení se nepovedlo." });
    } finally {
      setSending(false);
    }
  }

  const s = status?.snapshot;
  const stale = (fresh: boolean | undefined) => (fresh ? "" : " (neaktuální)");
  const pending = s?.newEvents.length ?? 0;

  return (
    <div className="mt-6 space-y-4 border-t border-[var(--line)] pt-4">
      <div>
        <h3 className="label">Poslední hlášení ze hry</h3>
        {error ? (
          <p role="status" className="mt-2 text-sm text-[var(--danger)]">
            {error}
          </p>
        ) : !status ? (
          <p className="mt-2 text-sm text-[var(--ink-muted)]">Načítám…</p>
        ) : (
          <dl className="mt-2 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2" aria-live="polite">
            <div className="flex gap-2">
              <dt className="text-[var(--ink-faint)]">Token nastavený:</dt>
              <dd className="font-semibold text-[var(--ink)]">
                {status.tokenConfigured ? "ANO" : "NE"}
                {status.tokenTooShort ? " (moc krátký, min. 16 znaků)" : ""}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-[var(--ink-faint)]">Naposledy přišlo:</dt>
              <dd className="text-[var(--ink)]">{ago(s?.lastReportAt, now)}</dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-[var(--ink-faint)]">Počasí:</dt>
              <dd className="text-[var(--ink)]">
                {s?.weather
                  ? `${s.weather.label}${s.weather.temperatureC !== null ? `, ${s.weather.temperatureC} °C` : ""} (${s.weather.type})${stale(s.weather.fresh)}`
                  : "—"}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-[var(--ink-faint)]">Herní čas:</dt>
              <dd className="text-[var(--ink)]">
                {s?.clock ? `${s.clock.h}:${String(s.clock.m).padStart(2, "0")}${stale(s.clock.fresh)}` : "—"}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-[var(--ink-faint)]">Hráči:</dt>
              <dd className="text-[var(--ink)]">
                {s?.players
                  ? `${s.players.online}${s.players.max ? ` / ${s.players.max}` : ""}${stale(s.players.fresh)}`
                  : "—"}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-[var(--ink-faint)]">Nezazněné události:</dt>
              <dd className="text-[var(--ink)]">{pending}</dd>
            </div>
          </dl>
        )}
        {s?.recentEvents.length ? (
          <ul className="mt-3 space-y-1 text-xs text-[var(--ink-muted)]" aria-label="Poslední události z města">
            {s.recentEvents.map((e) => (
              <li key={e.id}>
                <span className="text-[var(--ink-faint)]">{ago(e.at, now)} · {e.source === "manual" ? "ručně" : "ze hry"} · {e.said ? "zaznělo" : "čeká"}</span>{" "}
                — {e.text}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div>
        <label htmlFor={`${ids}-events`} className="block text-xs text-[var(--ink-muted)]">
          Ruční události (jedna na řádek)
        </label>
        <textarea
          id={`${ids}-events`}
          value={text}
          rows={3}
          onChange={(e) => {
            setText(e.target.value);
            setMessage(null);
          }}
          aria-describedby={`${ids}-events-help`}
          placeholder={"Např.: Na Vinewoodu bylo přepadení banky\nV sobotu večer závod na Sandy Shores"}
          className={BOX}
        />
        <p id={`${ids}-events-help`} className="mt-1 text-[10px] text-[var(--ink-faint)]">
          Nejvýš 20 řádků naráz, každý do 160 znaků. Moderátoři je převyprávějí jako zprávy z města (do 6 hodin).
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={sending || !text.trim()}
            onClick={() => void send()}
            className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--accent-soft)] disabled:opacity-40"
          >
            {sending ? "Ukládám…" : "Přidat události"}
          </button>
          {message ? (
            <span role="status" className={`text-sm ${message.ok ? "text-[var(--ink-muted)]" : "text-[var(--danger)]"}`}>
              {message.text}
            </span>
          ) : null}
        </div>
      </div>

      <details className="text-xs text-[var(--ink-muted)]">
        <summary className="cursor-pointer text-[var(--ink)]">Jak nastavit token pro hlášení ze hry</summary>
        <ol className="mt-2 list-decimal space-y-1 pl-5">
          <li>Vygeneruj dlouhý náhodný řetězec (aspoň 32 znaků), např. <code>openssl rand -hex 32</code>.</li>
          <li>
            Na serveru rádia ho dej do <code>.env.local</code> jako <code>FIVEM_API_TOKEN=…</code> a restartuj web.
          </li>
          <li>
            Stejný řetězec dej do <code>fivem/miss-radio/config.lua</code> jako <code>Config.ApiToken</code> a restartuj
            resource.
          </li>
          <li>Token nikdy necommituj do repozitáře a neposílej ho do chatu. Prázdný token = hlášení vypnuté.</li>
          <li>Do minuty by tu mělo být „Naposledy přišlo: před … s“. Ze hry chodí jen počty, nikdy jména ani IP hráčů.</li>
        </ol>
      </details>
    </div>
  );
}

/** Studio → Moderátoři: AI moderátoři se směnami, vlastními hlasy ElevenLabs a profilem. */
export function AiHostsPanel() {
  const [state, setState] = useState<AiDjState | null>(null);
  const [hosts, setHosts] = useState<AiHost[]>([]);
  const [fivem, setFivem] = useState<FivemSettings>(EMPTY_FIVEM);
  const [tab, setTab] = useState<HostWorld>("radio");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  /** Směna → moderátor (karta). Pevné, ať se karta při přepisování jména nerozpadne. */
  const [groupOf, setGroupOf] = useState<Record<string, string>>({});
  const tabsId = useId();

  const load = useCallback(async (resetForm: boolean) => {
    try {
      const res = await fetch("/api/radio/ai-dj", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as AiDjState;
      setState(data);
      if (resetForm) {
        setHosts(data.settings.hosts ?? []);
        setFivem({ ...EMPTY_FIVEM, ...data.settings.fivem });
      }
    } catch {
      // offline
    }
  }, []);

  // První načtení plní formulář; další jen stav („kdo má teď směnu“) — rozepsaný formulář se nepřepisuje.
  const firstLoad = useRef(true);
  useVisiblePoll(() => {
    const initial = firstLoad.current;
    firstLoad.current = false;
    return load(initial);
  }, 30_000);

  function touched() {
    setDirty(true);
    setMessage(null);
  }

  function patch(id: string, change: Partial<AiHost>) {
    setHosts((list) => list.map((h) => (h.id === id ? { ...h, ...change } : h)));
    touched();
  }

  /** Smaže směny; vztahy, které na ně ukazovaly, přesměruje na jinou směnu téhož moderátora. */
  function removeShifts(ids: Set<string>) {
    setHosts((list) => {
      const remaining = list.filter((x) => !ids.has(x.id));
      const moved = new Map<string, string | null>();
      for (const gone of list.filter((x) => ids.has(x.id))) {
        const twin = remaining.find((x) => x.name === gone.name && hostWorld(x) === hostWorld(gone));
        moved.set(gone.id, twin?.id ?? null);
      }
      return remaining.map((x) => {
        if (!x.relations?.some((r) => moved.has(r.hostId))) return x;
        const relations = x.relations
          .map((r) => (moved.has(r.hostId) ? { ...r, hostId: moved.get(r.hostId) ?? "" } : r))
          .filter((r) => r.hostId);
        return { ...x, relations };
      });
    });
    touched();
  }

  async function save() {
    const bad = hosts.find(
      (h) =>
        h.enabled &&
        (!h.name.trim() ||
          (hostWorld(h) === "radio" && !VOICE_RE.test(h.voiceId.trim())) ||
          (h.voiceId.trim() && !VOICE_RE.test(h.voiceId.trim()))),
    );
    if (bad) {
      setMessage({
        ok: false,
        text:
          hostWorld(bad) === "radio"
            ? `Moderátor „${bad.name || "bez jména"}“ potřebuje jméno a platné ElevenLabs voice ID.`
            : `FiveM moderátor „${bad.name || "bez jména"}“ potřebuje jméno (a voice ID, pokud je vyplněné, musí být platné).`,
      });
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/radio/ai-dj", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hosts: hosts.map((h) => ({
            ...h,
            voiceId: h.voiceId.trim(),
            name: h.name.trim(),
            quirks: (h.quirks ?? []).map((q) => q.trim()).filter(Boolean),
            relations: (h.relations ?? []).filter((r) => r.hostId && r.relation.trim()),
          })),
          fivem,
        }),
      });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as AiDjState;
      setState(data);
      setHosts(data.settings.hosts ?? []);
      setFivem({ ...EMPTY_FIVEM, ...data.settings.fivem });
      setDirty(false);
      setMessage({ ok: true, text: "Uloženo — platí hned." });
    } catch {
      setMessage({ ok: false, text: "Uložení se nepovedlo (běží broadcaster?)." });
    } finally {
      setSaving(false);
    }
  }

  if (!state) return <p className="text-sm text-[var(--ink-muted)]">Načítám…</p>;

  const active = state.activeHosts ?? [];
  // Stejné jméno = stejná barva (jeden moderátor může mít víc směn).
  const names = [...new Set(hosts.map((h) => h.name.trim()).filter(Boolean))];
  // Jeden moderátor = jedna karta, v ní všechny jeho směny (v datech je každá směna zvlášť).
  const keyOf = (h: AiHost) =>
    groupOf[h.id] ?? `${hostWorld(h)}:${h.name.trim().toLowerCase() || `id:${h.id}`}`;
  const groups: AiHost[][] = [];
  const byKey = new Map<string, AiHost[]>();
  for (const h of hosts) {
    const key = keyOf(h);
    let g = byKey.get(key);
    if (!g) {
      g = [];
      byKey.set(key, g);
      groups.push(g);
    }
    g.push(h);
  }
  /** Id kterékoli směny → id první směny jejího moderátora (hodnota ve výběru vztahu). */
  const canonical = (id: string) => groups.find((g) => g.some((x) => x.id === id))?.[0]?.id ?? id;
  const colorOf = (name: string) => {
    const i = names.indexOf(name.trim());
    return HOST_COLORS[(i < 0 ? 0 : i) % HOST_COLORS.length]!;
  };
  const shown = groups.filter((g) => hostWorld(g[0]!) === tab);
  const tabHosts = hosts.filter((h) => hostWorld(h) === tab);
  const fivemCount = groups.filter((g) => hostWorld(g[0]!) === "fivem").length;

  const tabBtn = (w: HostWorld, label: string) => (
    <button
      type="button"
      role="tab"
      id={`${tabsId}-${w}`}
      aria-selected={tab === w}
      aria-controls={`${tabsId}-panel`}
      onClick={() => setTab(w)}
      className={`rounded-full px-4 py-1.5 text-sm font-semibold transition-colors ${
        tab === w ? "bg-[var(--accent)] text-[var(--ink)]" : "bg-[var(--line)] text-[var(--ink-muted)] hover:text-[var(--ink)]"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-6">
      <div role="tablist" aria-label="Svět moderátorů" className="flex flex-wrap gap-2">
        {tabBtn("radio", "Rádio")}
        {tabBtn("fivem", `FiveM moderátoři${fivemCount ? ` (${fivemCount})` : ""}`)}
      </div>

      <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${tab}`} className="space-y-6">
        {tab === "radio" ? (
          <section className="rounded-2xl border border-[var(--line)] bg-[var(--bg-panel)]/60 p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <h2 className="label">AI moderátoři</h2>
              <p className="text-sm text-[var(--ink-muted)]">
                {!state.settings.enabled ? (
                  "AI moderátor je vypnutý (zapni ho na záložce Vysílání)."
                ) : active.length ? (
                  <>
                    Teď moderuje{active.length > 1 ? "jí" : ""}{" "}
                    <span className="font-semibold text-[var(--ink)]">{active.join(" & ")}</span>
                    {active.length > 1 ? " — spolu, rozhovorem" : ""}
                  </>
                ) : (
                  "Teď nikdo nemá směnu — hraje AutoDJ."
                )}
              </p>
            </div>
            <p className="mt-2 text-xs text-[var(--ink-faint)]">
              Každý moderátor má svůj hlas (ElevenLabs voice ID) a směnu. Když mají směnu dva naráz, mluví spolu jako
              rozhovor (stojí asi dvojnásobek kreditů). Když mají směnu tři a víc, losují se dva. V profilu můžeš
              vyplnit přezdívku, oslovení, povahu, hlášky a vztahy — AI je pak používá střídmě; prázdný profil = jako dřív.
              {tabHosts.length === 0
                ? state.envVoice
                  ? " Bez moderátorů se mluví hlasem z .env (ELEVENLABS_VOICE_ID) pořád."
                  : " Přidej aspoň jednoho moderátora, jinak AI mlčí."
                : " Mimo směny AI mlčí a hraje AutoDJ."}
            </p>

            <HostsWeekTimetable hosts={tabHosts} colorOf={colorOf} />
          </section>
        ) : (
          <section className="rounded-2xl border border-[var(--line)] bg-[var(--bg-panel)]/60 p-5">
            <h2 className="label">FiveM moderátoři — rádio ve hře</h2>
            <p className="mt-2 text-xs text-[var(--ink-faint)]">
              Příprava na rádio uvnitř FiveM serveru. Tito moderátoři na současném rádiu nikdy nemluví (nemají
              tu směny, předávky ani hlasy). Mluví jen o světě serveru: žádné skutečné zprávy, sport, počasí ani čas.
            </p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="block text-xs text-[var(--ink-muted)]">
                Město ve hře
                <input
                  value={fivem.city}
                  maxLength={HOST_LIMITS.fivemCity}
                  onChange={(e) => {
                    setFivem((f) => ({ ...f, city: e.target.value }));
                    touched();
                  }}
                  placeholder="např. Los Santos"
                  className={FIELD}
                />
              </label>
              <label className="block text-xs text-[var(--ink-muted)]">
                Název serveru
                <input
                  value={fivem.serverName}
                  maxLength={HOST_LIMITS.fivemServer}
                  onChange={(e) => {
                    setFivem((f) => ({ ...f, serverName: e.target.value }));
                    touched();
                  }}
                  placeholder="název RP serveru"
                  className={FIELD}
                />
              </label>
            </div>
            <label className="mt-4 block text-xs text-[var(--ink-muted)]">
              Kontext serveru (lore, o čem se mluví, co nikdy neříkat)
              <textarea
                value={fivem.context}
                maxLength={HOST_LIMITS.fivemContext}
                rows={6}
                onChange={(e) => {
                  setFivem((f) => ({ ...f, context: e.target.value }));
                  touched();
                }}
                placeholder={"Např.: Město žije nočními závody v přístavu. Policie = LSPD. Nikdy nezmiňuj skutečné značky ani reálné osoby."}
                className={BOX}
              />
              <span className="mt-1 block text-right text-[10px] text-[var(--ink-faint)]">
                {fivem.context.length} / {HOST_LIMITS.fivemContext}
              </span>
            </label>
            <FivemGamePanel />
            {tabHosts.length ? <HostsWeekTimetable hosts={tabHosts} colorOf={colorOf} /> : null}
          </section>
        )}

        <div className="grid gap-4 xl:grid-cols-2">
          {shown.map((g) => {
            const first = g[0]!;
            const ids = new Set(g.map((x) => x.id));
            const groupKey = keyOf(first);
            const pin = (extra: string[] = []) =>
              setGroupOf((m) => {
                const next = { ...m };
                for (const id of [...ids, ...extra]) next[id] = groupKey;
                return next;
              });
            const patchAll = (change: Partial<AiHost>) => {
              if (change.name !== undefined || change.world !== undefined) pin();
              setHosts((list) => list.map((x) => (ids.has(x.id) ? { ...x, ...change } : x)));
              touched();
            };
            const enabled = g.some((x) => x.enabled);
            const weekly = Math.round(
              g.reduce((sum, x) => {
                if (!x.enabled) return sum;
                const len = x.from === x.to ? 1440 : (toMin(x.to) - toMin(x.from) + 1440) % 1440;
                return sum + len * x.days.length;
              }, 0) / 60,
            );
            const colleagues = groups
              .filter((o) => o !== g && hostWorld(o[0]!) === hostWorld(first) && o[0]!.name.trim())
              .map((o) => ({ id: o[0]!.id, name: o[0]!.name.trim() }));
            return (
              <section
                key={first.id}
                className={`rounded-2xl border border-[var(--line)] bg-[var(--bg-panel)]/60 p-4 ${enabled ? "" : "opacity-60"}`}
              >
                <div className="flex items-center gap-3">
                  <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: colorOf(first.name) }} aria-hidden />
                  <input
                    value={first.name}
                    onChange={(e) => patchAll({ name: e.target.value.slice(0, 40) })}
                    placeholder="Jméno moderátora"
                    aria-label="Jméno moderátora"
                    className="min-w-0 flex-1 border-b border-[var(--line-strong)] bg-transparent py-1 text-base font-semibold text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                  />
                  <span className="shrink-0 text-xs text-[var(--ink-faint)]">{weekly} h týdně</span>
                  {tab === "radio" && active.includes(first.name) && state.settings.enabled ? (
                    <span className="rounded-full bg-[var(--accent)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider">
                      teď
                    </span>
                  ) : null}
                </div>

                <label className="mt-3 block text-xs text-[var(--ink-muted)]">
                  ElevenLabs voice ID{tab === "fivem" ? " (zatím nepovinné)" : ""}
                  <input
                    value={first.voiceId}
                    onChange={(e) => patchAll({ voiceId: e.target.value.trim() })}
                    placeholder="např. 21m00Tcm4TlvDq8ikWAM"
                    spellCheck={false}
                    className="mt-1 block w-full border-b border-[var(--line-strong)] bg-transparent py-1 font-[family-name:var(--font-mono)] text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                  />
                </label>

                <ProfileEditor
                  host={first}
                  colleagues={colleagues}
                  canonical={canonical}
                  onChange={patchAll}
                />

                <p className="mt-4 text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">Směny</p>
                <ul className="mt-2 space-y-2">
                  {g.map((h) => (
                    <li
                      key={h.id}
                      id={`host-${h.id}`}
                      className="rounded-xl border border-[var(--line)] bg-[var(--bg-deep)]/40 p-3"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
                        <input
                          type="time"
                          value={h.from}
                          onChange={(e) => patch(h.id, { from: e.target.value })}
                          aria-label="Od"
                          className="border-b border-[var(--line-strong)] bg-transparent py-1 text-sm text-[var(--ink)] outline-none [color-scheme:dark]"
                        />
                        –
                        <input
                          type="time"
                          value={h.to}
                          onChange={(e) => patch(h.id, { to: e.target.value })}
                          aria-label="Do"
                          className="border-b border-[var(--line-strong)] bg-transparent py-1 text-sm text-[var(--ink)] outline-none [color-scheme:dark]"
                        />
                        {h.from === h.to ? <span className="text-[var(--ink-faint)]">(celý den)</span> : null}
                        {toMin(h.from) > toMin(h.to) ? <span className="text-[var(--ink-faint)]">(přes půlnoc)</span> : null}
                        <span className="flex-1" />
                        {g.length > 1 ? (
                          <button
                            type="button"
                            onClick={() => removeShifts(new Set([h.id]))}
                            className="text-[var(--ink-faint)] hover:text-[var(--danger)]"
                            aria-label="Smazat směnu"
                            title="Smazat směnu"
                          >
                            ✕
                          </button>
                        ) : null}
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1">
                        {DAYS.map(([d, label]) => {
                          const on = h.days.includes(d);
                          return (
                            <button
                              key={d}
                              type="button"
                              onClick={() => patch(h.id, { days: on ? h.days.filter((x) => x !== d) : [...h.days, d] })}
                              className={`h-7 w-8 rounded-full text-[11px] font-semibold transition-colors ${
                                on ? "bg-[var(--accent)] text-[var(--ink)]" : "bg-[var(--line)] text-[var(--ink-muted)]"
                              }`}
                              aria-pressed={on}
                            >
                              {label}
                            </button>
                          );
                        })}
                        <span className="ml-1 flex gap-1 text-[10px] text-[var(--ink-faint)]">
                          {(
                            [
                              ["Po–Pá", [1, 2, 3, 4, 5]],
                              ["So–Ne", [0, 6]],
                              ["Denně", [0, 1, 2, 3, 4, 5, 6]],
                            ] as [string, number[]][]
                          ).map(([label, days]) => (
                            <button
                              key={label}
                              type="button"
                              onClick={() => patch(h.id, { days })}
                              className="rounded-full border border-[var(--line)] px-2 py-1 hover:border-[var(--accent)] hover:text-[var(--ink)]"
                            >
                              {label}
                            </button>
                          ))}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  onClick={() => {
                    const last = g[g.length - 1]!;
                    const added = newHost(hostWorld(first));
                    pin([added.id]);
                    setHosts((list) => [
                      ...list,
                      {
                        ...added,
                        ...profileOf(first),
                        name: first.name,
                        voiceId: first.voiceId,
                        enabled: first.enabled,
                        from: last.to,
                        to: last.to === "22:00" ? "23:00" : "22:00",
                        days: [...last.days],
                      },
                    ]);
                    touched();
                  }}
                  className="mt-2 w-full rounded-xl border border-dashed border-[var(--line-strong)] py-2 text-xs font-semibold text-[var(--ink-muted)] transition-colors hover:border-[var(--accent)] hover:text-[var(--ink)]"
                >
                  + Přidat směnu (jiný čas nebo jiné dny)
                </button>

                <div className="mt-4 flex items-center justify-between">
                  <label className="flex items-center gap-2 text-sm text-[var(--ink)]">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => patchAll({ enabled: e.target.checked })}
                      className="h-4 w-4 accent-[var(--accent)]"
                    />
                    Aktivní
                  </label>
                  <button
                    type="button"
                    onClick={() => removeShifts(ids)}
                    className="text-xs text-[var(--danger)] hover:underline"
                  >
                    Odebrat moderátora
                  </button>
                </div>
              </section>
            );
          })}

          <button
            type="button"
            onClick={() => {
              setHosts((list) => [...list, newHost(tab)]);
              touched();
            }}
            className="min-h-40 rounded-2xl border border-dashed border-[var(--line-strong)] text-sm font-semibold text-[var(--ink-muted)] transition-colors hover:border-[var(--accent)] hover:text-[var(--ink)]"
          >
            {tab === "radio" ? "+ Přidat moderátora" : "+ Přidat FiveM moderátora"}
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={!dirty || saving}
          onClick={() => void save()}
          className="rounded-full bg-[var(--accent)] px-5 py-2 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--accent-soft)] disabled:opacity-40"
        >
          {saving ? "Ukládám…" : "Uložit moderátory"}
        </button>
        {dirty ? <span className="text-xs text-[var(--ink-faint)]">Neuložené změny</span> : null}
        {message ? (
          <span
            role="status"
            className={`text-sm ${message.ok ? "text-[var(--ink-muted)]" : "text-[var(--danger)]"}`}
          >
            {message.text}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** Sbalitelný profil moderátora (přezdívka, oslovení, rod, věk, povaha, hlášky, vztahy, svět). */
function ProfileEditor({
  host,
  colleagues,
  canonical,
  onChange,
}: {
  host: AiHost;
  colleagues: { id: string; name: string }[];
  canonical: (id: string) => string;
  onChange: (change: Partial<AiHost>) => void;
}) {
  const call = host.nickname?.trim() || host.name.trim();
  const autoVocative = call ? defaultVocative(call, host.gender) : "";
  const quirks = host.quirks ?? [];
  const relations = host.relations ?? [];
  const filled = [
    host.nickname,
    host.vocative,
    host.gender && host.gender !== "x" ? host.gender : "",
    host.age,
    host.bio,
    host.traits,
    quirks.length,
    relations.length,
  ].filter(Boolean).length;
  const setRelation = (i: number, change: Partial<HostRelation>) =>
    onChange({ relations: relations.map((r, j) => (j === i ? { ...r, ...change } : r)) });

  return (
    <details className="mt-4 rounded-xl border border-[var(--line)] bg-[var(--bg-deep)]/30 p-3">
      <summary className="cursor-pointer text-sm font-semibold text-[var(--ink)]">
        Profil moderátora
        <span className="ml-2 text-xs font-normal text-[var(--ink-faint)]">
          {filled ? `vyplněno ${filled} z 8` : "prázdný — mluví jako dřív"}
          {autoVocative ? ` · oslovení „${host.vocative?.trim() || autoVocative}“` : ""}
        </span>
      </summary>

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="block text-xs text-[var(--ink-muted)]">
          Přezdívka (jak mu/jí říkají)
          <input
            value={host.nickname ?? ""}
            maxLength={HOST_LIMITS.nickname}
            onChange={(e) => onChange({ nickname: e.target.value })}
            placeholder={host.name || "např. Zdenda"}
            className={FIELD}
          />
        </label>
        <label className="block text-xs text-[var(--ink-muted)]">
          Výslovnost jména (pro hlas)
          <input
            value={host.spoken ?? ""}
            maxLength={HOST_LIMITS.spoken}
            onChange={(e) => onChange({ spoken: e.target.value })}
            placeholder={hostSpoken({ name: host.name }) ? `automaticky: ${hostSpoken({ name: host.name })}` : "např. Džon (jak se jméno čte)"}
            aria-describedby={`spk-${host.id}`}
            className={FIELD}
          />
          <span id={`spk-${host.id}`} className="mt-1 block text-[10px] text-[var(--ink-faint)]">
            Jen pro namluvení: v textu zůstane „{host.name || "jméno"}“, hlas přečte napsané. Oslovení se vyskloňuje samo (Džon → Džone).
          </span>
        </label>
        <label className="block text-xs text-[var(--ink-muted)]">
          Oslovení (5. pád)
          <input
            value={host.vocative ?? ""}
            maxLength={HOST_LIMITS.vocative}
            onChange={(e) => onChange({ vocative: e.target.value })}
            placeholder={autoVocative ? `automaticky: ${autoVocative}` : "např. Zdendo"}
            aria-describedby={`voc-${host.id}`}
            className={FIELD}
          />
          <span id={`voc-${host.id}`} className="mt-1 block text-[10px] text-[var(--ink-faint)]">
            Prázdné = odvodí se samo{autoVocative ? ` („${autoVocative}“)` : ""}. Přepiš, když nesedí.
          </span>
        </label>
        <label className="block text-xs text-[var(--ink-muted)]">
          Rod (kvůli „byl/byla“)
          <select
            value={host.gender ?? ""}
            onChange={(e) => onChange({ gender: (e.target.value || undefined) as HostGender | undefined })}
            className={SELECT}
          >
            <option value="">neuvedeno</option>
            <option value="m">muž</option>
            <option value="f">žena</option>
            <option value="x">neuvádět</option>
          </select>
        </label>
        <label className="block text-xs text-[var(--ink-muted)]">
          Věk
          <input
            type="number"
            min={1}
            max={120}
            inputMode="numeric"
            value={host.age ?? ""}
            onChange={(e) => {
              const n = Number(e.target.value);
              onChange({ age: e.target.value && Number.isInteger(n) && n >= 1 && n <= 120 ? n : undefined });
            }}
            className={FIELD}
          />
        </label>
      </div>

      <label className="mt-3 block text-xs text-[var(--ink-muted)]">
        Povaha (pár slov)
        <input
          value={host.traits ?? ""}
          maxLength={HOST_LIMITS.traits}
          onChange={(e) => onChange({ traits: e.target.value })}
          placeholder="např. vtipný, trochu sarkastický, rozumný"
          className={FIELD}
        />
      </label>

      <label className="mt-3 block text-xs text-[var(--ink-muted)]">
        Popis
        <textarea
          value={host.bio ?? ""}
          maxLength={HOST_LIMITS.bio}
          rows={3}
          onChange={(e) => onChange({ bio: e.target.value })}
          placeholder="Krátce, jaký je — AI z toho bere jen tón, fakta nevymýšlí."
          className={BOX}
        />
        <span className="block text-right text-[10px] text-[var(--ink-faint)]">
          {(host.bio ?? "").length} / {HOST_LIMITS.bio}
        </span>
      </label>

      <fieldset className="mt-3">
        <legend className="text-xs text-[var(--ink-muted)]">
          Hlášky a vtípky (max {HOST_LIMITS.quirks}, AI je použije jen občas)
        </legend>
        <ul className="mt-1 space-y-1">
          {quirks.map((q, i) => (
            <li key={i} className="flex items-center gap-2">
              <input
                value={q}
                maxLength={HOST_LIMITS.quirk}
                onChange={(e) => onChange({ quirks: quirks.map((x, j) => (j === i ? e.target.value : x)) })}
                aria-label={`Hláška ${i + 1}`}
                className={FIELD_BASE}
              />
              <button
                type="button"
                onClick={() => onChange({ quirks: quirks.filter((_, j) => j !== i) })}
                className="text-[var(--ink-faint)] hover:text-[var(--danger)]"
                aria-label={`Smazat hlášku ${i + 1}`}
                title="Smazat hlášku"
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
        {quirks.length < HOST_LIMITS.quirks ? (
          <button
            type="button"
            onClick={() => onChange({ quirks: [...quirks, ""] })}
            className="mt-1 text-xs font-semibold text-[var(--ink-muted)] hover:text-[var(--ink)]"
          >
            + Přidat hlášku
          </button>
        ) : null}
      </fieldset>

      <fieldset className="mt-3">
        <legend className="text-xs text-[var(--ink-muted)]">Vztahy ke kolegům</legend>
        {colleagues.length === 0 ? (
          <p className="mt-1 text-[11px] text-[var(--ink-faint)]">Zatím tu není žádný jiný moderátor ze stejného světa.</p>
        ) : null}
        <datalist id={`rel-ideas-${host.id}`}>
          {RELATION_IDEAS.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
        <ul className="mt-1 space-y-2">
          {relations.map((r, i) => (
            <li key={i} className="rounded-lg border border-[var(--line)] p-2">
              <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <select
                  value={canonical(r.hostId)}
                  onChange={(e) => setRelation(i, { hostId: e.target.value })}
                  aria-label="Kolega"
                  className={SELECT_BASE}
                >
                  {!colleagues.some((c) => c.id === canonical(r.hostId)) ? <option value="">— vyber —</option> : null}
                  {colleagues.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <input
                  value={r.relation}
                  maxLength={HOST_LIMITS.relation}
                  list={`rel-ideas-${host.id}`}
                  onChange={(e) => setRelation(i, { relation: e.target.value })}
                  placeholder="kámoš, rivalové ze srandy…"
                  aria-label="Vztah"
                  className={FIELD_BASE}
                />
                <button
                  type="button"
                  onClick={() => onChange({ relations: relations.filter((_, j) => j !== i) })}
                  className="text-[var(--ink-faint)] hover:text-[var(--danger)]"
                  aria-label="Smazat vztah"
                  title="Smazat vztah"
                >
                  ✕
                </button>
              </div>
              <input
                value={r.note ?? ""}
                maxLength={HOST_LIMITS.relationNote}
                onChange={(e) => setRelation(i, { note: e.target.value || undefined })}
                placeholder="poznámka (nepovinné), např. pořád se hádají o fotbal"
                aria-label="Poznámka ke vztahu"
                className={FIELD}
              />
              <label className="mt-2 flex items-center gap-2 text-xs text-[var(--ink-muted)]">
                <input
                  type="checkbox"
                  checked={r.mutual === true}
                  onChange={(e) => setRelation(i, { mutual: e.target.checked || undefined })}
                  className="h-4 w-4 accent-[var(--accent)]"
                />
                Platí oboustranně
              </label>
            </li>
          ))}
        </ul>
        {colleagues.length && relations.length < HOST_LIMITS.relations ? (
          <button
            type="button"
            onClick={() => onChange({ relations: [...relations, { hostId: colleagues[0]!.id, relation: "" }] })}
            className="mt-1 text-xs font-semibold text-[var(--ink-muted)] hover:text-[var(--ink)]"
          >
            + Přidat vztah
          </button>
        ) : null}
      </fieldset>

      <label className="mt-3 block text-xs text-[var(--ink-muted)]">
        Svět
        <select
          value={hostWorld(host)}
          onChange={(e) => onChange({ world: e.target.value as HostWorld, relations: [] })}
          aria-describedby={`world-${host.id}`}
          className={SELECT}
        >
          <option value="radio">Rádio (současné vysílání)</option>
          <option value="fivem">FiveM (rádio ve hře)</option>
        </select>
        <span id={`world-${host.id}`} className="mt-1 block text-[10px] text-[var(--ink-faint)]">
          FiveM moderátor na současném rádiu nikdy nemluví. Při změně světa se smažou jeho vztahy.
        </span>
      </label>
    </details>
  );
}
