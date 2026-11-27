import { listTracksWithAudio, trackMatchKey } from "@/lib/library";
import { currentStationId } from "@/lib/stations";
import { isSnapshotEnabled, readQueueSnapshot, snapshotCatalog } from "@/lib/queue-snapshot";
import { isHealthBlocked } from "@/lib/track-health";
import { radioLog } from "@/lib/radio-log";
import { genreOf } from "@/lib/genres";
import { stationMembership } from "@/lib/station-library";
import { stationClock } from "@/lib/station-time";
import { energyCurveWeight, energyTargetAt } from "@/lib/energy";
import type { QueuePickInfo, RadioNowPlaying } from "@/lib/types";

const TRACK_CACHE_TTL_MS = 30_000;

/** Kolik skladeb má engine naplánovaných dopředu. */
export function getQueueTargetSize(): number {
  const raw = Number(process.env.RADIO_QUEUE_SIZE ?? 12);
  if (!Number.isFinite(raw) || raw < 3) return 12;
  return Math.min(Math.floor(raw), 30);
}

/** Kolik skladeb ukazujeme v UI (program / fronta). */
export function getQueueDisplaySize(): number {
  const raw = Number(process.env.RADIO_QUEUE_DISPLAY ?? 5);
  if (!Number.isFinite(raw) || raw < 1) return 5;
  return Math.min(Math.floor(raw), 15);
}

export const QUEUE_TARGET_SIZE = getQueueTargetSize();
export const QUEUE_DISPLAY_SIZE = getQueueDisplaySize();

/** Minimální počet jiných interpretů mezi dvěma skladbami stejného interpreta. */
export function getArtistSpacing(): number {
  const raw = Number(process.env.RADIO_ARTIST_SPACING ?? 3);
  if (!Number.isFinite(raw) || raw < 0) return 3;
  return Math.min(Math.floor(raw), 10);
}

/** Jaký podíl knihovny musí zaznít, než se skladba může zopakovat (0–0.95). */
function getSongSeparationRatio(): number {
  const raw = Number(process.env.RADIO_SONG_SEPARATION ?? 0.6);
  if (!Number.isFinite(raw)) return 0.6;
  return Math.min(Math.max(raw, 0), 0.95);
}

export type CatalogEntry = RadioNowPlaying & {
  artistKey: string;
  albumKey: string;
  /** Hlasitost/energie (LUFS) z analýzy mixu — pro plynulý tok. */
  lufs: number | null;
  /** Tempo (BPM) a jistota detekce — pro řazení „na beat“. */
  bpm: number | null;
  bpmConf: number;
  /** Tónina z analýzy (pro soulad při řazení). */
  key: { pc: number; minor: boolean; conf: number } | null;
  /** Skutečná energie 1–5 spočítaná ze zvuku (mix-analysis → energy.ts); null = neznámá. */
  energy: number | null;
};

/** Statistiky skladby, ze kterých se AutoDJ učí. */
export type RotationStats = Record<string, { plays: number; skips?: number; requests?: number }>;

/** Cache katalogu — platí jen pro stanici, pro kterou se načetl (web obsluhuje víc stanic). */
let cachedCatalog: { entries: Map<string, CatalogEntry>; at: number; station?: string } | null =
  null;

export function invalidateTrackCache(): void {
  cachedCatalog = null;
}

/** Primární interpret (bez feat. / & / x) — pro rozestupy. */
export function normalizeArtist(raw: string): string {
  const base = raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .trim();
  if (!base) return "";
  const cut =
    base.split(/\s+(?:feat\.?|ft\.?|featuring|with|x|vs\.?)\s+/i)[0] ?? base;
  return (cut.split(/[,&/]/)[0] ?? cut).trim();
}

/** Katalog je ze záchranné fronty (knihovna se nenačetla) — zkusit znovu dřív než za 30 s. */
const SNAPSHOT_RETRY_MS = 10_000;
let catalogFromSnapshot = false;
/** UUID skladeb vyřazených kontrolou zdraví při posledním úspěšném načtení — filtr pro snapshot. */
let healthBlockedUuids = new Set<string>();

/** Hraje rotace ze záchranné fronty (downloads/radio-queue-snapshot.json)? */
export function isCatalogFromSnapshot(): boolean {
  return catalogFromSnapshot;
}

/** Počty z posledního načtení knihovny (pro startovní shrnutí v konzoli; počítá se při sestavení katalogu). */
export type CatalogStats = {
  healthChecked: number;
  healthBlocked: number;
  /** Skladby sdílené knihovny, které tahle stanice nehraje (jiný žánr / ruční přiřazení). */
  stationExcluded: number;
};
let catalogStats: CatalogStats = { healthChecked: 0, healthBlocked: 0, stationExcluded: 0 };
export function getCatalogStats(): CatalogStats {
  return catalogStats;
}

export async function getCatalog(): Promise<Map<string, CatalogEntry>> {
  const now = Date.now();
  if (cachedCatalog && cachedCatalog.station === currentStationId() && now - cachedCatalog.at < TRACK_CACHE_TTL_MS) {
    return cachedCatalog.entries;
  }
  let tracks: Awaited<ReturnType<typeof listTracksWithAudio>> = [];
  let failure: unknown = null;
  try {
    tracks = await listTracksWithAudio({ readyOnly: true });
  } catch (err) {
    failure = err;
  }
  const entries = new Map<string, CatalogEntry>();
  // Stejná skladba ve více verzích (single × album, remaster) hraje v rotaci jen jednou —
  // nejstarší kopie vyhrává, ať se vybraná verze neměnila s každým importem.
  const seenSongs = new Set<string>();
  const stats: CatalogStats = { healthChecked: 0, healthBlocked: 0, stationExcluded: 0 };
  const blocked = new Set<string>();
  // Sdílená knihovna: stanice hraje jen svoje skladby (žánr / ruční přiřazení ze studia).
  // Z katalogu vychází rotace, tempo, přání, knihovna pro posluchače, kvíz i kontext AI DJ.
  const station = currentStationId();
  const membership = failure ? null : await stationMembership(tracks).catch(() => null);
  for (const t of [...tracks].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (membership && !membership.allows(t, station)) {
      stats.stationExcluded++;
      continue;
    }
    // Vážný problém ze kontroly zdraví (zkrácený / poškozený soubor, dlouhé ticho) → do rotace ne.
    // Ruční povolení ze studia (healthOverride: "allow") vyřazení zruší — vratné, soubor zůstává.
    if (t.health) stats.healthChecked++;
    if (isHealthBlocked(t.health, t.healthOverride)) {
      stats.healthBlocked++;
      blocked.add(t.uuid);
      continue;
    }
    const songKey = trackMatchKey(t.title, t.artist);
    if (seenSongs.has(songKey)) continue;
    seenSongs.add(songKey);
    entries.set(t.uuid, {
      uuid: t.uuid,
      title: t.title,
      artist: t.artist,
      album: t.album,
      year: t.year,
      thumbnail: t.thumbnail,
      durationSec: t.playDuration ?? t.duration ?? null,
      artistKey: normalizeArtist(t.artist) || t.uuid,
      albumKey: (t.album ?? "").toLowerCase().trim(),
      lufs: t.mixAnalysis?.lufs ?? null,
      bpm: t.mixAnalysis?.tempo?.bpm ?? null,
      bpmConf: t.mixAnalysis?.tempo?.conf ?? 0,
      key: t.mixAnalysis?.tempo?.key ?? null,
      energy: t.mixAnalysis?.energy ?? null,
    });
  }

  if (!failure) healthBlockedUuids = blocked;
  // Knihovna nejde načíst / je prázdná → poslední známý katalog ze snapshotu (jen existující soubory).
  // Když knihovna něco obsahuje a vše vyřadila kontrola zdraví, snapshot se nepoužije (vrátil by vyřazené skladby).
  if (!entries.size && isSnapshotEnabled() && (failure || tracks.length === 0)) {
    const snap = await snapshotCatalog(await readQueueSnapshot());
    for (const id of healthBlockedUuids) snap.delete(id);
    if (snap.size) {
      if (!catalogFromSnapshot) {
        radioLog.warn(
          `Knihovna ${failure ? "nejde načíst" : "je prázdná"} — rotace jede ze záchranné fronty (${snap.size} skladeb)`,
          failure ? String(failure instanceof Error ? failure.message : failure).slice(0, 160) : undefined,
        );
      }
      catalogFromSnapshot = true;
      cachedCatalog = { entries: snap, at: now - TRACK_CACHE_TTL_MS + SNAPSHOT_RETRY_MS, station: currentStationId() };
      return snap;
    }
  }
  if (failure) throw failure;
  if (catalogFromSnapshot) {
    catalogFromSnapshot = false;
    radioLog.ok(`Knihovna je zpět (${entries.size} skladeb)`, "konec záchranné fronty");
  }
  catalogStats = stats;
  cachedCatalog = { entries, at: now, station: currentStationId() };
  return entries;
}

/**
 * Vybere další skladbu do rotace.
 *
 * `recent` = co hrálo / bude hrát těsně před vybíranou pozicí, nejnovější první.
 * Pravidla (jako u rádiové automatizace):
 *  1. skladba se neopakuje, dokud nezazní ~60 % knihovny,
 *  2. stejný interpret ne dřív než po N jiných,
 *  3. ze zbylých kandidátů vážený los — čím déle nehrála a čím méně hrála celkem, tím větší šance
 *     (nové skladby se tak rychle dostanou do vysílání a nic se neohraje víc než zbytek),
 *  4. učí se: často přeskakované skladby dostávají méně šancí, často přané víc,
 *  5. plynulý tok — velký skok v energii (hlasitosti) po sobě je méně pravděpodobný,
 *  6. bloky — 2–4 podobné skladby (žánr / nálada / energie) po sobě, pak změna,
 *  7. energetická křivka dne — ráno klidněji, odpoledne a večer víc (energy.ts).
 */
export function pickRotationTrack(
  catalog: Map<string, CatalogEntry>,
  recent: string[],
  exclude: Set<string> = new Set(),
  /** Kolikrát už skladba hrála — málo hrané dostanou přednost. */
  plays: RotationStats = {},
  /** Kdy skladba odhadem pojede (pro bloky podle denní doby). */
  at: Date = new Date(),
): string | null {
  const ids = [...catalog.keys()].filter((id) => !exclude.has(id));
  if (!ids.length) return null;
  if (ids.length === 1) return ids[0]!;

  const lastSeen = new Map<string, number>();
  recent.forEach((id, idx) => {
    if (!lastSeen.has(id)) lastSeen.set(id, idx);
  });

  const total = catalog.size;
  // Nehraná skladba = jako ta, co hrála nejdávněji (ne dvojnásob) — nové písničky
  // se tak nepouštějí pořád dokola.
  const neverPlayedAge = Math.max(total, recent.length);
  const age = (id: string) => lastSeen.get(id) ?? neverPlayedAge;

  // 1) song separation — postupně povolujeme, když není z čeho vybírat
  const separation = Math.min(
    total - 1,
    Math.floor(total * getSongSeparationRatio()),
  );
  let pool = ids.filter((id) => age(id) >= separation);
  if (!pool.length) {
    const byAge = [...ids].sort((a, b) => age(b) - age(a));
    pool = byAge.slice(0, Math.max(1, Math.ceil(byAge.length / 4)));
  }

  // 2) artist separation — počítají se i hosté (feat.), ne jen hlavní interpret
  const distinctArtists = new Set(
    [...catalog.values()].map((e) => e.artistKey),
  ).size;
  const spacing = Math.min(getArtistSpacing(), Math.max(0, distinctArtists - 1));
  if (spacing > 0) {
    const blockedArtists = new Set<string>();
    for (const id of recent.slice(0, spacing)) {
      const entry = catalog.get(id);
      if (entry) for (const a of allArtists(entry)) blockedArtists.add(a);
    }
    const spaced = pool.filter(
      (id) => !allArtists(catalog.get(id)!).some((a) => blockedArtists.has(a)),
    );
    if (spaced.length) pool = spaced;
  }

  // Průměrný počet přehrání v knihovně — měřítko pro férovost.
  const counts = ids.map((id) => plays[id]?.plays ?? 0);
  const avgPlays = counts.reduce((a, b) => a + b, 0) / Math.max(1, counts.length);

  // 3) vážený los
  const prev = recent.length ? catalog.get(recent[0]!) : undefined;
  const prev2 = recent.length > 1 ? catalog.get(recent[1]!) : undefined;
  const recentArtists = recent
    .slice(0, 60)
    .map((id) => catalog.get(id))
    .filter((e): e is NonNullable<typeof e> => !!e)
    .map((e) => allArtists(e));
  // Blok podobných skladeb, ve kterém právě jsme (počítá se jednou pro všechny kandidáty).
  const block = blocksOn() ? blockState(recent, catalog) : null;
  const weights = pool.map((id) => {
    const entry = catalog.get(id)!;
    const stats = plays[id];
    let w = Math.pow(Math.min(age(id), neverPlayedAge) + 1, 1.5);
    // Ohraná skladba (víc než průměr) ztrácí šanci, nehraná / nová ji získává.
    const p = stats?.plays ?? 0;
    w *= Math.min(2, Math.max(0.35, Math.pow((avgPlays + 1) / (p + 1), 1.5)));
    // Přeskakovaná skladba: každé přeskočení −40 % (max 4×), ať úplně nezmizí.
    w *= Math.pow(0.6, Math.min(stats?.skips ?? 0, 4));
    // Oblíbená přání: +35 % za každé (max 5×).
    w *= 1 + 0.35 * Math.min(stats?.requests ?? 0, 5);
    if (entry.albumKey && entry.albumKey === prev?.albumKey) w *= 0.25;
    // Plynulý tok: skok o víc než 4 LU po sobě je znát (ticho → nářez).
    if (entry.lufs != null && prev?.lufs != null) {
      const jump = Math.abs(entry.lufs - prev.lufs);
      if (jump > 4) w *= Math.max(0.3, 1 - (jump - 4) * 0.12);
    }
    const bw = block ? blockWeight(entry, prev, block) : 1;
    w *= bw;
    // Rozjetý blok si pokračování „objednal“ — postih za stejný styl po sobě je pak mírnější.
    w *= styleWeight(id, entry, recent, catalog, at, bw > 1);
    w *= flowWeight(entry, prev, prev2);
    // Častý interpret v poslední době (např. 10× za den) ztrácí šanci: −35 % za každý další výskyt.
    const mine = allArtists(entry);
    const seen = recentArtists.filter((as) => as.some((a) => mine.includes(a))).length;
    if (seen > 1) w *= Math.pow(0.65, Math.min(seen - 1, 5));
    return w;
  });
  const sum = weights.reduce((a, b) => a + b, 0);
  let roll = Math.random() * sum;
  for (let i = 0; i < pool.length; i++) {
    roll -= weights[i]!;
    if (roll <= 0) return pool[i]!;
  }
  return pool[pool.length - 1]!;
}


/** Dost jisté tempo (jinak se tempo při řazení nepoužije). */
const BPM_MIN_CONF = 1.3;
const usable = (e: CatalogEntry | undefined): e is CatalogEntry & { bpm: number } =>
  !!e && e.bpm != null && e.bpmConf >= BPM_MIN_CONF;

/**
 * Plynulý tok skladeb: tempo se mění po krocích (dá se mixovat na beat), tři skladby ve stejném
 * tempu po sobě nejdou (jinak se rádio „zasekne“), a střídají se i desetiletí.
 * RADIO_FLOW=0 vypne.
 */
function flowWeight(e: CatalogEntry, prev: CatalogEntry | undefined, prev2: CatalogEntry | undefined): number {
  if (process.env.RADIO_FLOW === "0" || !prev) return 1;
  let w = 1;
  if (usable(e) && usable(prev)) {
    // Půl/dvojnásobek tempa je to samé (pomalá skladba se často změří dvakrát rychleji).
    const diff = (a: number, b: number) => Math.abs(a - b) / Math.max(a, b);
    const d = Math.min(diff(e.bpm, prev.bpm), diff(e.bpm * 2, prev.bpm), diff(e.bpm, prev.bpm * 2));
    w *= d <= 0.03 ? 2.5 : d <= 0.08 ? 2 : d <= 0.15 ? 1.2 : d <= 0.25 ? 0.5 : 0.15;
    // tři po sobě ve stejném tempu → ať se tempo pohne
    if (usable(prev2) && d <= 0.03 && Math.abs(prev.bpm - prev2.bpm) / Math.max(prev.bpm, prev2.bpm) <= 0.03) w *= 0.5;
  }
  // Soulad tónin: sousední a příbuzné jedou dobře za sebou, tvrdý nesoulad méně často.
  const ka = e.key;
  const kb = prev.key;
  if (ka && kb && ka.conf >= 0.7 && kb.conf >= 0.7) {
    const pos = (k: { pc: number; minor: boolean }) => (((k.minor ? (k.pc + 3) % 12 : k.pc) * 7) % 12);
    const d0 = Math.abs(pos(ka) - pos(kb));
    const d = Math.min(d0, 12 - d0);
    w *= d <= 1 ? 1.25 : d === 2 ? 1 : d === 3 ? 0.75 : 0.6;
  }
  // střídání dob: stejné desetiletí třikrát po sobě je méně časté
  const dec = (x: CatalogEntry | undefined) => (x?.year ? Math.floor(Number(x.year) / 10) : null);
  const de = dec(e);
  if (de != null && de === dec(prev) && de === dec(prev2)) w *= 0.6;
  return w;
}

// ───────────────────────── Nastavení toku energie a stylu ─────────────────────────
// Vše jsou měkké váhy (násobí šanci), nic se nevylučuje tvrdě. Env přepínače (výchozí zapnuto):
//   RADIO_FLOW=0            vypne celý tok (tempo, tóniny, desetiletí, okna, vlny, styl)
//   RADIO_ENERGY_CURVE=0    vypne energetickou křivku dne (energy.ts) → místo ní platí okna níže;
//                           24 čísel = vlastní křivka po hodinách; RADIO_ENERGY_CURVE_STRENGTH 0–0,9 (0,7)
//   RADIO_ENERGY_BLOCKS=0   vypne jen okna podle denní doby a dne v týdnu (platí jen bez křivky)
//   RADIO_ENERGY_WAVES=0    vypne jen vlny (rozjezd → vrchol → oddech)
//   RADIO_STYLE_REPEAT=0    vypne jen postih za stejnou jazykově-žánrovou skupinu po sobě
//   RADIO_AUDIO_ENERGY=0    energie jen z odhadu žánru (ne ze zvuku)
//   RADIO_BLOCKS=0          vypne bloky podobných skladeb (2–4 po sobě, pak změna)

/**
 * Okna cílové energie podle hodiny stanice a dne (0 = neděle … 6 = sobota). Vyhrává první shoda.
 * `k` = násobek šance za každý bod energie mimo okno (0,35 = přísné, 0,6 = jemný tlak).
 * `days` prázdné = každý den. Hodiny 0–4 se počítají k předchozímu dni (hodina 24–28), ať
 * páteční/sobotní párty nekončí o půlnoci; `from`/`to` jsou proto v rozsahu 5–29.
 */
const ENERGY_RULES: { days?: number[]; from: number; to: number; win: [number, number]; k: number }[] = [
  // pátek a sobota večer a v noci: párty (do 2:00)
  { days: [5, 6], from: 18, to: 26, win: [3.5, 5], k: 0.5 },
  // zbytek noci a brzy ráno: klid
  { from: 22, to: 29, win: [1, 3], k: 0.35 },
  { from: 5, to: 6, win: [1, 3], k: 0.35 },
  // ráno: nahoru (všední dny rozjezd do práce, o víkendu volněji)
  { days: [1, 2, 3, 4, 5], from: 6, to: 10, win: [4, 5], k: 0.35 },
  { days: [0, 6], from: 6, to: 10, win: [2, 3.5], k: 0.6 },
  // pátek a sobota přes den: svižnější, ale ne nářez
  { days: [5, 6], from: 10, to: 18, win: [3, 4.5], k: 0.6 },
  // neděle: celý den klidnější
  { days: [0], from: 10, to: 22, win: [2, 3.5], k: 0.6 },
  // po–čt: dopoledne a odpoledne klidnější, večer ještě o kus
  { days: [1, 2, 3, 4], from: 10, to: 18, win: [2.5, 4], k: 0.6 },
  { days: [1, 2, 3, 4], from: 18, to: 22, win: [2, 3.7], k: 0.6 },
];

/** Vlny: cílový krok mezi sousedy, šířka okolí cíle, nejmenší váha a práh „změny“ (body energie). */
const WAVE_STEP = 0.9;
const WAVE_SIGMA = 0.75;
const WAVE_FLOOR = 0.1;
const WAVE_MIN_STEP = 0.4;

/** Postihy za stejnou jazykově-žánrovou skupinu po sobě: [2 po sobě, 3 po sobě]. */
const REPEAT_CZ: [number, number] = [0.4, 0.15]; // český rap/pop/rock, šlágr — i od různých interpretů
const REPEAT_FOREIGN: [number, number] = [0.7, 0.4]; // cizojazyčné žánry mírněji

const flowOff = () => process.env.RADIO_FLOW === "0";

/** Okno cílové energie (a „přísnost“) podle denní doby a dne. null = bez omezení. */
export function energyWindow(at: Date): { win: [number, number]; k: number } | null {
  if (flowOff() || process.env.RADIO_ENERGY_BLOCKS === "0") return null;
  const c = stationClock(at);
  // noc po večeru patří k předchozímu dni (so 01:00 = pátek večer, hodina 25)
  const early = c.hour < 5;
  const day = early ? (c.weekday + 6) % 7 : c.weekday;
  const h = early ? c.hour + 24 : c.hour;
  for (const r of ENERGY_RULES) {
    if (r.days && !r.days.includes(day)) continue;
    if (h >= r.from && h < r.to) return { win: r.win, k: r.k };
  }
  return null;
}

/** Energie skladby: ze zvuku (hlavní zdroj), jinak odhad žánru, jinak null (neutrální váha). */
export function energyOf(e: CatalogEntry | undefined, id?: string): number | null {
  if (!e) return null;
  if (process.env.RADIO_AUDIO_ENERGY !== "0" && e.energy != null && Number.isFinite(e.energy)) return e.energy;
  const g = genreOf(id ?? e.uuid);
  return g ? g.energy : null;
}

/** Jazykově-žánrová skupina: „český rap“ / „šlágr“ → cz:…, ostatní žánr sám. null = neznámý žánr. */
export function styleGroup(id: string): { group: string; cz: boolean } | null {
  const g = genreOf(id);
  if (!g) return null;
  const name = g.genre.toLowerCase().trim();
  if (name.startsWith("český") || name.startsWith("česky") || name === "šlágr") {
    return { group: `cz:${name.replace(/^česk\S*\s*/, "") || name}`, cz: true };
  }
  return { group: name, cz: false };
}

/**
 * Vlna energie: v blocích 3–4 skladeb rozjezd → vrchol → oddech. Z posledních energií (nejnovější
 * první) se určí, kde ve vlně jsme, a z toho cílová energie další skladby.
 * Vrací null, když energii poslední skladby neznáme.
 */
export function waveTarget(lastEnergies: (number | null)[], center: number): number | null {
  const e1 = lastEnergies[0];
  if (e1 == null) return null;
  // kolik po sobě jdoucích kroků nahoru / dolů končí poslední skladbou
  let up = 0;
  let down = 0;
  for (let i = 0; i + 1 < lastEnergies.length; i++) {
    const a = lastEnergies[i];
    const b = lastEnergies[i + 1];
    if (a == null || b == null) break;
    const d = a - b;
    if (d >= WAVE_MIN_STEP && down === 0) up++;
    else if (d <= -WAVE_MIN_STEP && up === 0) down++;
    else break;
  }
  let dir: number;
  if (up >= 2) dir = -1; // vrchol za námi → oddech
  else if (up === 1) dir = 1; // rozjezd pokračuje k vrcholu
  else if (down >= 1) dir = 1; // po oddechu zase nahoru
  else dir = e1 < center ? 1 : -1; // beze změny: směrem ke středu
  // vrchol a oddech se drží v rozumné vzdálenosti od středu
  const t = e1 + dir * WAVE_STEP;
  return Math.min(5, Math.max(1, Math.min(center + 1.4, Math.max(center - 1.4, t))));
}

const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

/**
 * Styl podle žánrů a energie: okna podle denní doby, vlny energie, žádné opakování stejné
 * jazykově-žánrové skupiny. Bez dat (energie / žánr neznámé) je váha neutrální.
 */
function styleWeight(
  id: string,
  entry: CatalogEntry,
  recent: string[],
  catalog: Map<string, CatalogEntry>,
  at: Date,
  /** Kandidát pokračuje rozjetý blok — postih za stejný styl je mírnější. */
  inBlock = false,
): number {
  if (flowOff()) return 1;
  let w = 1;
  const e = energyOf(entry, id);

  // 1) energetická křivka dne (měkká, výchozí) — bez ní okna podle hodiny a dne
  const curve = energyTargetAt(at);
  const win = curve == null ? energyWindow(at) : null;
  if (curve != null) {
    w *= energyCurveWeight(e, curve);
  } else if (win && e != null) {
    const off = e < win.win[0] ? win.win[0] - e : e > win.win[1] ? e - win.win[1] : 0;
    w *= Math.max(0.04, Math.pow(win.k, off));
  }

  // 2) vlny energie (místo pouhého vyhýbání skoku)
  if (e != null && recent.length) {
    const last = recent.slice(0, 5).map((r) => energyOf(catalog.get(r), r));
    const p1 = last[0];
    if (p1 != null) {
      if (process.env.RADIO_ENERGY_WAVES !== "0") {
        const known = last.filter((x): x is number => x != null);
        const center = curve ?? (win ? (win.win[0] + win.win[1]) / 2 : mean(known) || 3);
        const target = waveTarget(last, center);
        if (target != null) {
          const z = (e - target) / WAVE_SIGMA;
          w *= WAVE_FLOOR + (1 - WAVE_FLOOR) * Math.exp(-0.5 * z * z);
        }
      } else {
        // bez vln aspoň staré vyhýbání velkému skoku
        const jump = Math.abs(e - p1);
        w *= jump <= 1 ? 1 : jump <= 2 ? 0.5 : jump <= 3 ? 0.15 : 0.05;
      }
      // dvě klidné za sebou méně často
      if (e <= 2 && p1 <= 2) w *= 0.3;
    }
  }

  // 3) stejná jazykově-žánrová skupina po sobě
  if (process.env.RADIO_STYLE_REPEAT !== "0") {
    const g = styleGroup(id);
    const s1 = recent[0] ? styleGroup(recent[0]) : null;
    if (g && s1 && g.group === s1.group) {
      const s2 = recent[1] ? styleGroup(recent[1]) : null;
      const pen = g.cz ? REPEAT_CZ : REPEAT_FOREIGN;
      const p = s2 && s2.group === g.group ? pen[1] : pen[0];
      w *= inBlock ? Math.sqrt(p) : p;
    }
  }
  return w;
}

/** Cache allArtists — výběr skladby to volá stokrát na kandidáta (regex + NFD). */
const artistsCache = new WeakMap<CatalogEntry, { artist: string; key: string; list: string[] }>();

/** Všichni interpreti skladby (hlavní i hosté) normalizovaně. */
function allArtists(entry: CatalogEntry): string[] {
  const hit = artistsCache.get(entry);
  if (hit && hit.artist === entry.artist && hit.key === entry.artistKey) return hit.list;
  const names = entry.artist
    .split(/\s*(?:,|&|\/|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\bx\b|\bvs\.?)\s*/i)
    .map((a) => normalizeArtist(a))
    .filter(Boolean);
  const list = [...new Set([entry.artistKey, ...names])];
  artistsCache.set(entry, { artist: entry.artist, key: entry.artistKey, list });
  return list;
}

// ───────────────────────── Bloky podobných skladeb ─────────────────────────
// 2–4 podobné skladby po sobě (stejná žánrová rodina a nálada / pásmo energie), pak změna.
// Stav bloku se nedrží nikde v paměti — počítá se z historie (`recent`), takže výběr i náhled
// ve studiu jsou bez vedlejších účinků a přežijí restart. RADIO_BLOCKS=0 vypne.

/** Žánrové rodiny pro bloky (podrobný žánr z genres.ts → rodina). */
const GENRE_FAMILY: Record<string, string> = {
  pop: "pop", "český pop": "pop", disco: "pop", funk: "pop", latino: "pop", reggae: "pop",
  rock: "rock", "český rock": "rock", metal: "rock", punk: "rock",
  "hip hop": "rap", "český rap": "rap", "r&b": "rap",
  techno: "dance", house: "dance", trance: "dance", eurodance: "dance", edm: "dance", "drum and bass": "dance",
  balada: "calm", chill: "calm", jazz: "calm", blues: "calm", klasika: "calm", folk: "calm", country: "calm",
  šlágr: "šlágr",
};

/** Česky pro studio. */
const FAMILY_LABEL: Record<string, string> = {
  pop: "pop", rock: "rock", rap: "rap / hip hop", dance: "taneční", calm: "klidné", šlágr: "šlágr",
};

/** Šance pokračovat v nenaplněném bloku × / skončit dřív ×; po naplnění: další podobná × / změna ×. */
const BLOCK_KEEP = 6;
const BLOCK_EARLY_BREAK = 0.5;
const BLOCK_OVER = 0.2;
const BLOCK_CHANGE = 1.6;
/** Rozdíl energie, který ještě patří do jednoho bloku (se žánrem / bez žánru jen podle energie a tempa). */
const BLOCK_ENERGY_SPAN_GENRE = 1.5;
const BLOCK_ENERGY_SPAN = 0.8;
/** Rozdíl tempa (podíl, i půl/dvojnásobek), který ještě patří do bloku bez žánru. */
const BLOCK_BPM_SPAN = 0.12;
/** Délka bloku 2–4 (los podle první skladby bloku — stejný výsledek při každém výpočtu). */
const BLOCK_MIN = 2;
const BLOCK_MAX = 4;
/** Jak daleko do historie se blok hledá. */
const BLOCK_SCAN = 8;

export function blocksOn(): boolean {
  return !flowOff() && process.env.RADIO_BLOCKS !== "0";
}

function familyOf(id: string): string | null {
  const g = genreOf(id);
  if (!g) return null;
  return GENRE_FAMILY[g.genre.toLowerCase().trim()] ?? g.genre.toLowerCase().trim();
}

/**
 * Patří dvě skladby do jednoho bloku? true / false, null = nevíme (chybí žánr i energie).
 * Se žánrem: stejná rodina a blízká energie. Bez žánru: blízká energie a (když je známé) tempo.
 */
export function blockSimilar(a: CatalogEntry | undefined, b: CatalogEntry | undefined): boolean | null {
  if (!a || !b) return null;
  const fa = familyOf(a.uuid);
  const fb = familyOf(b.uuid);
  const ea = energyOf(a);
  const eb = energyOf(b);
  if (fa && fb) {
    if (fa !== fb) return false;
    return ea == null || eb == null || Math.abs(ea - eb) <= BLOCK_ENERGY_SPAN_GENRE;
  }
  if (ea == null || eb == null) return null;
  if (Math.abs(ea - eb) > BLOCK_ENERGY_SPAN) return false;
  if (usable(a) && usable(b)) {
    const diff = (x: number, y: number) => Math.abs(x - y) / Math.max(x, y);
    const d = Math.min(diff(a.bpm, b.bpm), diff(a.bpm * 2, b.bpm), diff(a.bpm, b.bpm * 2));
    return d <= BLOCK_BPM_SPAN;
  }
  return true;
}

/** Deterministický „los“ délky bloku z uuid první skladby (FNV-1a). */
function blockTarget(anchor: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < anchor.length; i++) {
    h ^= anchor.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return BLOCK_MIN + ((h >>> 0) % (BLOCK_MAX - BLOCK_MIN + 1));
}

export type BlockState = {
  /** Kolik skladeb bloku už hrálo (0 = historie prázdná). */
  len: number;
  /** Cílová délka bloku 2–4. */
  target: number;
  /** Rodina / popis bloku pro studio. */
  label: string | null;
};

/** Blok na začátku historie (`recent` = nejnovější první). Čistá funkce. */
export function blockState(recent: string[], catalog: Map<string, CatalogEntry>): BlockState {
  // stejná skladba dvakrát po sobě (kontext „připravená + hraje + historie“) se počítá jednou
  const list = recent.filter((id, i) => i === 0 || id !== recent[i - 1]).slice(0, BLOCK_SCAN);
  if (!list.length) return { len: 0, target: BLOCK_MIN, label: null };
  let len = 1;
  while (len < list.length && blockSimilar(catalog.get(list[len - 1]!), catalog.get(list[len]!)) === true) len++;
  const head = catalog.get(list[0]!);
  return { len, target: blockTarget(list[len - 1]!), label: head ? blockLabel(head) : null };
}

function blockLabel(e: CatalogEntry): string | null {
  const f = familyOf(e.uuid);
  if (f) return FAMILY_LABEL[f] ?? f;
  const en = energyOf(e);
  return en == null ? null : `energie ~${en.toFixed(1).replace(".", ",")}`;
}

/** Váha kandidáta podle bloku: nenaplněný blok táhne podobné, naplněný změnu. Neznámé = 1. */
function blockWeight(entry: CatalogEntry, prev: CatalogEntry | undefined, block: BlockState): number {
  if (!block.len || !prev) return 1;
  const sim = blockSimilar(entry, prev);
  if (sim == null) return 1;
  if (block.len < block.target) return sim ? BLOCK_KEEP : BLOCK_EARLY_BREAK;
  return sim ? BLOCK_OVER : BLOCK_CHANGE;
}

/**
 * Proč skladba stojí ve frontě na svém místě — pro přehled ve studiu. Čistá funkce
 * (nic nelosuje, nic nemění). `recent` = co hraje / bude hrát těsně před ní, nejnovější první.
 */
export function explainRotationPick(
  catalog: Map<string, CatalogEntry>,
  id: string,
  recent: string[],
  at: Date = new Date(),
): QueuePickInfo | null {
  const entry = catalog.get(id);
  if (!entry) return null;
  const energy = energyOf(entry, id);
  const curve = flowOff() ? null : energyTargetAt(at);
  const win = curve == null && !flowOff() ? energyWindow(at) : null;
  const energyTarget = curve ?? (win ? (win.win[0] + win.win[1]) / 2 : null);

  // interpret: kolik jiných skladeb hrálo od jeho posledního výskytu (null = v posledních 60 ne)
  const mine = allArtists(entry);
  let artistGap: number | null = null;
  const list = recent.filter((r, i) => i === 0 || r !== recent[i - 1]);
  for (let i = 0; i < Math.min(list.length, 60); i++) {
    const e = catalog.get(list[i]!);
    if (e && allArtists(e).some((a) => mine.includes(a))) {
      artistGap = i;
      break;
    }
  }

  let block: QueuePickInfo["block"] = null;
  if (blocksOn()) {
    const s = blockState([id, ...recent], catalog);
    const known = blockSimilar(entry, catalog.get(list[0] ?? "")) != null || s.len > 1;
    if (s.label && known) block = { pos: s.len, len: Math.max(s.len, s.target), label: s.label };
  }

  const reasons: string[] = [];
  const num = (x: number) => x.toFixed(1).replace(".", ",");
  if (block) reasons.push(block.pos === 1 ? `nový blok · ${block.label}` : `blok ${block.pos}/${block.len} · ${block.label}`);
  if (energy != null) reasons.push(`energie ${num(energy)}${energyTarget != null ? ` (cíl ${num(energyTarget)})` : ""}`);
  if (usable(entry)) reasons.push(`${Math.round(entry.bpm)} BPM`);
  reasons.push(artistGap == null ? "interpret dlouho nehrál" : `${artistGap} skl. od interpreta`);
  return {
    energy,
    energyTarget,
    bpm: usable(entry) ? entry.bpm : null,
    artistGap,
    block,
    reasons,
  };
}

/** Doplní frontu na cílovou délku. `context` = co hraje/hrálo, nejnovější první. */
export function fillRotationQueue(
  queue: string[],
  catalog: Map<string, CatalogEntry>,
  context: string[],
  target = QUEUE_TARGET_SIZE,
  exclude: Set<string> = new Set(),
  plays: RotationStats = {},
): string[] {
  const out = queue.filter((id) => catalog.has(id) && !exclude.has(id));
  const limit = Math.min(target, Math.max(0, catalog.size - exclude.size));
  while (out.length < limit) {
    const recent = [...[...out].reverse(), ...context];
    // Odhad, kdy skladba pojede (~3,5 min na skladbu) — pro energii podle denní doby.
    const at = new Date(Date.now() + (out.length + 1) * 210_000);
    const pick = pickRotationTrack(
      catalog,
      recent,
      new Set([...out, ...exclude]),
      plays,
      at,
    );
    if (!pick) break;
    out.push(pick);
  }
  return out;
}
