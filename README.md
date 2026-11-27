# AI Radio

Vlastní internetové rádio: Spotify → stažené MP3 → živý HTTP stream s crossfade přechody.

## Požadavky

- Node.js 20+
- `yt-dlp` — `pip install yt-dlp`
- **ffmpeg** (povinné pro MP3 a crossfade) — `scoop install ffmpeg` / `brew install ffmpeg`
- Spotify API klíče: [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard)

## Setup

```bash
npm install
cp .env.example .env.local
```

Vyplň `.env.local` — minimálně Spotify klíče, `STUDIO_PASSWORD` a branding.

## Spuštění

```bash
npm run dev
```

- **Posluchači:** [http://127.0.0.1:8787/player](http://127.0.0.1:8787/player)
- **Studio (import):** [http://127.0.0.1:8787/studio](http://127.0.0.1:8787/studio)
- **Stream URL:** `http://127.0.0.1:8787/api/radio/stream` (VLC, telefon…)

## Jak to funguje

1. Ve **studiu** importuješ Spotify track nebo playlist (max 50 skladeb).
2. yt-dlp stáhne audio, ffmpeg uloží jako `track.mp3` do `downloads/{uuid}/`.
3. Broadcaster **pořád běží** jako rádio: každá skladba má vlastní dekodér, mixer
   je skládá v PCM (crossfade, jingle, skip s fadem) a jeden trvalý MP3 enkodér
   posílá souvislý stream všem posluchačům — žádné mezery mezi skladbami.
4. **Rotace:** skladba se nezopakuje, dokud nezazní ~60 % knihovny, stejný
   interpret ne dřív než po 3 jiných, zbytek je vážený los (déle nehraná = větší šance).
5. **Chytrý mix:** každá skladba se jednou změří (hlasitost LUFS + kde začíná a
   jak končí). Hlasitost se dorovná na cíl stanice, přechod se přizpůsobí: skladba,
   která sama doznívá, se prolne dřív, tvrdý konec se nechá dohrát, tiché intro
   nastoupí pod konec předchozí.
6. Nový posluchač dostane pár sekund z bufferu (burst), takže hraje okamžitě.
   Vedle MP3 běží i úsporný AAC stream (`?format=aac`) — přehrávač ho volí na
   mobilu nebo podle přepínače kvality.
7. Když není co hrát, místo ticha jde záložní jingle (`public/jingle.mp3`).
8. Posluchači se připojí na `/player` nebo přímo na stream URL.

## Stránky

| URL | Přístup | Účel |
|-----|---------|------|
| `/player` | Veřejný | Poslech, QR kód, nedávno hrálo |
| `/studio` | Heslo (`STUDIO_PASSWORD`) | Vysílání, fronta (drag & drop), knihovna, statistiky, import, re-master |
| `/api/radio/stream` | Veřejný | Živý audio stream |

## Env proměnné

| Proměnná | Popis |
|----------|-------|
| `SPOTIFY_CLIENT_ID` / `SECRET` | Spotify API |
| `STUDIO_PASSWORD` | Heslo pro studio a admin API |
| `STATION_NAME` | Název stanice |
| `STATION_LOGO_URL` | Cesta k logu (např. `/brand/logo.svg`) |
| `STATION_COLOR_*` | Barvy UI |
| `RADIO_CROSSFADE_SEC` | Délka crossfade v sekundách (default 4) |
| `RADIO_CROSSFADE_CURVE` | `equalpower` (doporučeno), `linear`, `exp`, `log`, `qsin` |
| `RADIO_TRANSITION` | `crossfade` nebo `cut` |
| `RADIO_STREAM_BITRATE` | Bitrate streamu v kbps (default 192) |
| `RADIO_BURST_SEC` | Kolik sekund dostane nový posluchač hned (default 2.5) |
| `RADIO_SONG_SEPARATION` | Podíl knihovny, který musí zaznít před opakováním (default 0.6) |
| `RADIO_ARTIST_SPACING` | Min. počet jiných interpretů mezi stejným (default 3) |
| `RADIO_TARGET_LUFS` | Cílová hlasitost stanice (default -16) |
| `RADIO_AAC` | `0` vypne druhý (AAC) stream |
| `RADIO_AAC_BITRATE` | Bitrate AAC streamu v kbps (default 96) |
| `RADIO_FALLBACK_PATH` | Co hrát místo ticha (default `public/jingle.mp3`) |
| `RADIO_WATCHDOG` | `0` vypne hlídač vysílání (viz [Hlídač vysílání](#hlídač-vysílání-a-záchranná-fronta)) |
| `RADIO_QUEUE_SNAPSHOT` | `0` vypne záchrannou frontu na disku |
| `RADIO_TRACK_HEALTH` / `RADIO_HEALTH_BLOCK` | `0` vypne kontrolu zdraví po importu / blokování vážně vadných skladeb v rotaci |
| `SESSION_SECRET` | Klíč pro podpis přihlášení do studia (dlouhý náhodný řetězec) |
| `TRUST_PROXY` | `1` jen za vlastní reverse proxy (nginx/Caddy) — pak se věří `X-Forwarded-For` |
| `RADIO_MIC_WS_URL` | Adresa WebSocketu pro mikrofon ve studiu (default `ws://<host>:8788/mic`, za proxy např. `wss://radio.cz/mic`) |
| `RADIO_REQUESTS_MODERATION` | `0` = přání jdou rovnou do fronty bez schválení (default: schvaluje moderátor) |
| `RADIO_REQUESTS_PER_IP` | Kolik přání může jedna IP poslat za 10 min (default 2) |
| `ICECAST_SOURCE_PASSWORD` / `ICECAST_ADMIN_PASSWORD` | Hesla Icecastu (min. 12 znaků, ne `hackme`) |

## Přání posluchačů

Posluchač vybere skladbu, může připsat **od koho** a **vzkaz** (max 200 znaků,
bez odkazů, sprostá slova se vyhvězdičkují). Přání se objeví ve studiu v panelu
**Přání posluchačů** — moderátor ho schválí (jde do fronty) nebo zamítne.
Neschválená přání propadnou po 30 minutách. Posluchač vidí stav svého přání
přímo v přehrávači. Když přání zazní, vzkaz se ukáže velký ve studiu
(„Přečti do éteru“) i posluchačům pod názvem skladby.

## Mikrofon (živý vstup)

Ve studiu je panel **Mikrofon** → „Do éteru". Hlas jde přes WebSocket do
broadcasteru a mixuje se do streamu. Když mluvíš, hudba se sama ztlumí
(nastavitelné −8 / −14 / −20 dB / úplně) a po ~1 s ticha se vrátí.
Používej sluchátka; posluchači tě slyší se zpožděním pár sekund.

Za reverse proxy přesměruj `/mic` (WebSocket upgrade) na port broadcasteru
a nastav `RADIO_MIC_WS_URL`.

## Zabezpečení

- **Heslo do studia** (`STUDIO_PASSWORD`) musí mít aspoň 12 znaků. V produkci je
  studio se slabým nebo výchozím heslem zamčené.
- Přihlášení platí 7 dní, odhlášení token okamžitě zneplatní. Změna hesla odhlásí všechny.
- Přihlašování je omezené (5 pokusů / 15 min na IP za proxy, 20 pokusů / 15 min celkem).
- Měnící požadavky z cizích webů se odmítají (kontrola `Origin`), stránky mají CSP
  a další bezpečnostní hlavičky.
- `config/icecast.xml` se generuje ze šablony `config/icecast.example.xml` a hesel
  v `.env.local` — **necommituj ho**. Icecast se slabými hesly nenastartuje.

## Veřejné nasazení

1. **VPS / Railway / Fly.io** s Node 20+, ffmpeg a yt-dlp v PATH.
2. **Persistent disk** pro složku `downloads/`.
3. **HTTPS** (Let's Encrypt) — nutné pro autoplay v prohlížečích.
4. Nastav env proměnné na serveru (necommituj `.env.local`). Za reverse proxy přidej `TRUST_PROXY=1`.
5. Sdílej `https://tvoje-domena.cz/player` a stream `https://tvoje-domena.cz/api/radio/stream`.

### Produkcí

```bash
npm run build
npm run start
```

`npm run start` spouští broadcaster(y) přes `scripts/supervise.ts` — když spadne nebo ho ukončí
hlídač, nahodí se znovu (1 s, při opakovaném rychlém pádu až 30 s). Na Pterodactylu to dělá
`deploy/pterodactyl/index.js`. Oba používají stejný `deploy/pterodactyl/station-runner.js`
(víc stanic, izolace, rozestup startů — viz níže). `npm run dev` restartuje broadcaster stanice
po 2 s (`scripts/dev-stations.mjs`).

## Víc stanic (beta)

`config/stations.json` se dvěma a více stanicemi zapne víc rádií v jedné instanci (bez souboru /
s jednou stanicí běží jedna stanice přesně jako dřív). Výchozí stanice (`default: true`, `miss`)
má dnešní cesty (`downloads/`), env i URL. Stanice sdílí jednu knihovnu (`library: "shared"`,
složka `downloads/`, žádné kopie souborů); každá z ní hraje jen svůj žánr (`genres`: `barz` rap /
hip-hop, `miss` vše ostatní včetně skladeb bez žánru). Žánr: info.json `genres` → AI žánr
(`downloads/genres.json`) → žánr interpreta z ostatních jeho skladeb. Ruční přiřazení ve studiu
(Knihovna → „Stanice: Miss / BARZ“, i hromadně) se uloží do info.json jako `stations` a má přednost.
Stav (fronta, statistiky, přání, push…) má každá stanice zvlášť (`barz`: `stations/barz/data`),
broadcaster `barz` běží na vlastním portu (8789). Stará podoba `libraryDir` (vlastní knihovna) funguje dál.

- `npm run dev` / `start.bat` spustí web + broadcaster pro každou stanici (`scripts/dev-stations.mjs`,
  log `[radio:<id>]`); jen jedna: `STATION_ID=barz npx tsx scripts/broadcaster.ts`.
- Pterodactyl: `index.js` spouští broadcaster pro každou stanici, web je jeden.
- Stanici vybírá `?station=<id>` > hlavička `x-station` > cookie `station` > výchozí
  (`GET /api/stations`, `POST /api/station {id}`, přepínač v hlavičce přehrávače a studia).
- Per stanice: knihovna, fronta/stav, statistiky, přání, vzkazy, hlasovky, push, plán, aktivity,
  AI moderátor (`ai-dj.json`, výchozí moderátoři a styl z `dj` ve stations.json), zálohy jobů, audit.
  Sdílené: tajemství, přihlášení do studia, login limity, FiveM stav, cache obalů, yt-dlp, slovník.
- Icecast má jen výchozí stanice. Testy: `npm run test:stations`.

### Konfigurace `config/stations.json`

Pole stanic; pořadí = pořadí v přepínači. Pole jedné stanice:

| Pole | Význam |
| --- | --- |
| `id` | `a-z0-9-`, max 24 znaků (do URL `?station=`, env `…_<ID>`) |
| `default` | `true` = výchozí stanice (jen jedna; jinak první) — dnešní cesty, env a URL |
| `name`, `shortName`, `tagline`, `description`, `genre` | texty v hlavičce, PWA, meta a přepínači |
| `logoUrl`, `wordmarkUrl` | cesty v `public/` (např. `/brand/<id>/logo.svg`); chybí soubor → logo výchozí stanice |
| `colors` | `accent`, `accentSoft`, `accent2`, `bg`, `bgMid`, `bgPanel`, `bgElevated` (hex) |
| `library` | `"shared"` (výchozí) = sdílená knihovna `downloads/`; jinak `libraryDir` = vlastní knihovna |
| `dataDir` | stav stanice (výchozí `stations/<id>/data`) — nesmí se krýt s jinou stanicí |
| `genres` | `{ include?: [...], exclude?: [...], includeUntagged?: bool }` — žánrový filtr nad sdílenou knihovnou |
| `streamPort` | port broadcasteru (jen 127.0.0.1); env `RADIO_STREAM_PORT_<ID>` má přednost |
| `dj` | volitelně moderátoři (`hosts`), styl, žánrová pravidla, `imaging`, `shows` |

Neplatná stanice (id, cesta s `..`, kolize portu / složky) se přeskočí s chybou v logu; zbude-li
jedna, běží režim jedné stanice.

### Přidání třetí stanice krok za krokem

1. Do `config/stations.json` přidej objekt, např. `{ "id": "chill", "name": "Chill FM", "library": "shared",
   "genres": { "include": ["chill", "lo-fi", "ambient"], "includeUntagged": false }, "streamPort": 8790,
   "colors": { "accent": "#22c55e" } }`.
2. Uprav filtr ostatních stanic, ať se žánry nekryjí (např. `miss` → `exclude` doplnit o `chill`, `lo-fi`…).
   Skladby bez žánru hraje jen stanice s `includeUntagged: true`.
3. Logo / ikony do `public/brand/chill/` (`logo.svg`, volitelně `icon-192.png`, `icon-512.png`,
   `maskable-512.png`, `apple-touch-icon.png`).
4. Volitelně v `.env.local`: `RADIO_STREAM_PORT_CHILL`, `BROKER_SECRET_CHILL`, `RADIO_MIC_WS_URL_CHILL`.
5. Restart (`npm run dev` / `npm run start` / Pterodactyl) — supervize stanici spustí sama.
   Ověření: `/player?station=chill`, `GET /api/radio/status?station=chill`, ve studiu Statistiky → Stanice
   (počet skladeb „v rotaci / v knihovně“; „Skladby bez stanice“ ukáže, co nehraje nikde).
6. Release (`npm run release`) je ve výchozím stavu BEZ tajemství (jen `.env.example`; `-- --with-env` přibalí `deploy/pterodactyl/.env.local`) a bere `config/stations.json` s sebou; `stations/*/data` na serveru zůstává.

### Sdílená knihovna a nepřekrývání

Jedna složka `downloads/`, každá stanice si z ní bere svůj žánr (pořadí: ruční přiřazení ve studiu →
info.json `genres` → AI žánr → žánr interpreta). Společnou práci nad knihovnou (sken tempa / energie /
zdraví, AI žánry) dělá jen jeden broadcaster (pronájem `downloads/.lease-*.json`, `file-lock.ts`);
zápisy do `info.json` jsou pod zámkem. Když ruční přiřazení dá skladbu na víc stanic, rotace ji na jiné
stanici nezařadí, dokud hraje (nebo je připravená jako další) jinde, a ještě cooldown ≈ délka skladby
(`downloads/.airplay-<id>.json`, `src/lib/station-airplay.ts`; přání a „hrát hned“ se neblokují,
a když by zbyly méně než 3 kandidáti, pojistka se nepoužije). `RADIO_STATION_NO_OVERLAP=0` vypne.

### Nasazení a provoz víc stanic

- **Pterodactyl** (`deploy/pterodactyl/index.js`) i **VPS** (`npm run start` → `scripts/supervise.ts`)
  sdílí `station-runner.js` (jde v release ZIPu vedle `index.js`): jeden proces na stanici
  (`STATION_ID`, log `[radio:<id>]`), web jeden na přiděleném portu, mikrofon přes `/mic?…&station=<id>`.
- **Izolace**: pád / restart broadcasteru jedné stanice nesahá na ostatní ani na web; restart s backoffem
  1 → 2 → 4 … 30 s (po minutě běhu zpět na 1 s); zaseknutá stanice (6× bez `/health`) se restartuje sama.
- **Rozestup startů** (`RADIO_STATION_STAGGER_SEC`, výchozí 25 s): další stanice startuje po rozestupu
  a po načtení enginu předchozí (`/health` → `booting:false`), nejdéle 3× rozestup. `0` = všechny naráz.
- **Upozornění** (Discord) nesou název stanice (`📻 **BARZ** — …`), cooldown zvlášť pro každou stanici;
  pády a hlášení hlídače se zapisují i do `<dataDir>/alerts-log.json` (studio → Statistiky → Stanice).
  Externí hlídání `scripts/uptime-check.mjs` kontroluje každou stanici zvlášť (`RADIO_STATIONS=miss,barz`,
  jinak seznam z `GET /api/stations`).
- **Posluchač**: přepínač ukazuje u stanice tečku vysílá / nevysílá, „právě hraje“ a počet posluchačů
  (`GET /api/stations?live=1`, cache ~8 s, timeout 1,5 s na broadcaster, nejvýš 1× za 15 s při otevřené
  nabídce). Přepnutí během poslechu pokračuje v přehrávání nové stanice; když prohlížeč start bez
  kliknutí nedovolí (Safari / iOS), ukáže se tlačítko „Poslouchat živě“.

### Kapacita (2 vCPU, 12 GB RAM — Oracle free)

CPU je úzké hrdlo: každá stanice = mixér + ffmpeg dekodéry + enkodér MP3 trvale; AAC kvality jen když je
někdo poslouchá (`RADIO_LAZY_ENCODERS`, výchozí zapnuto, platí pro všechny stanice). Dvě stanice se vejdou;
třetí jen se šetřením: nižší `RADIO_STREAM_BITRATE`, vypnout `RADIO_AAC_LOW=0` / `RADIO_AAC_HI=0`, sken tempa
(`RADIO_TEMPO_SCAN=0`) dělat na PC (`npm run analyze`). RAM ~250–400 MB na broadcaster + web ~300 MB.

### ENV pro víc stanic

| Proměnná | Význam |
| --- | --- |
| `STATIONS_FILE` | jiná cesta k seznamu stanic (výchozí `config/stations.json`) |
| `STATION_ID` | který broadcaster je tento proces (nastavuje supervize sama) |
| `RADIO_STREAM_PORT` | port výchozí stanice (8788) |
| `RADIO_STREAM_PORT_<ID>` | port další stanice (jinak `streamPort`) |
| `RADIO_BROKER_URL_<ID>` | adresa broadcasteru stanice pro web (jinak `http://127.0.0.1:<port>`) |
| `BROKER_SECRET_<ID>` | vlastní tajemství broadcasteru (jinak sdílené `BROKER_SECRET`) |
| `RADIO_MIC_WS_URL_<ID>` | WebSocket mikrofonu stanice za proxy |
| `RADIO_STATION_STAGGER_SEC` | rozestup startů stanic v s (výchozí 25, `0` = naráz) |
| `RADIO_STATION_NO_OVERLAP` | `0` = vypnout pojistku proti stejné skladbě na dvou stanicích |
| `RADIO_LAZY_ENCODERS` | `0` = AAC enkodéry trvale (výchozí líně, všechny stanice) |

## Hlídač vysílání a záchranná fronta

**Hlídač** (`src/lib/watchdog.ts`) běží uvnitř broadcasteru a každých 5 s kontroluje skutečný tok:
posouvá se mixer, posílají enkodéry data (MP3/AAC), je ve výstupu zvuk, hraje program (ne jen
záložní jingle). Když ne: nejdřív oživení (restart enkodéru / časovače mixeru, nové načtení
katalogu, přeskočení zaseknuté skladby, nová příprava další), a když to do 60 s nepomůže, pošle
upozornění na Discord, uloží stav a ukončí proces kódem 75 — supervize ho nahodí a rádio naváže
uprostřed skladby. Nejvýš 3 restarty za hodinu (`downloads/radio-watchdog.json`), pak jen
upozornění a běží dál. Zablokovanou event-loop hlídá samostatné vlákno (po 60 s proces zabije).
Zastavené rádio, žádní posluchači ani tichá pasáž skladby restart nespustí.

| Proměnná | Výchozí | |
|---|---|---|
| `RADIO_WATCHDOG_STALL_SEC` | 25 | mixer / enkodér bez dat |
| `RADIO_WATCHDOG_SILENCE_SEC` | 30 | ticho ve výstupu bez důvodu |
| `RADIO_WATCHDOG_NO_PROGRAM_SEC` | 180 | jen záložní jingle |
| `RADIO_WATCHDOG_ESCALATE_SEC` | 60 | oživování před restartem |
| `RADIO_WATCHDOG_MAX_RESTARTS` | 3 | restartů za hodinu |
| `RADIO_WATCHDOG_LOOP_SEC` | 60 | zablokovaná event-loop (`RADIO_WATCHDOG_LOOP=0` vypne) |
| `RADIO_WATCHDOG_GRACE_SEC` | 45 | po startu nehlídat |

**Záchranná fronta** (`downloads/radio-queue-snapshot.json`): engine po změně fronty / startu
skladby (nejvýš jednou za 30 s) atomicky uloží poslední známý katalog a pořadí. Když se knihovna
nenačte (chyba disku, prázdný výpis), rotace jede dál ze snapshotu — jen skladby, jejichž soubory
existují — a vrátí se, jakmile knihovna zase jde. Záložní jingle až když nejde nic.
`radio-state.json` dál drží uuid fronty / přání / historie a statistiky; snapshot k nim přidává
metadata katalogu, bez kterých by se z uuid nic přehrát nedalo.

**Kontrola zdraví skladeb** (`src/lib/track-health.ts`) po importu a remasteru: klipování,
true-peak, ticho uprostřed (pod −50 dB, od 3 s upozornění, od 8 s vážné), zkrácený / poškozený
soubor (délka proti Spotify a masteru, chyby dekodéru) a hlasitost mimo −21…−11 LUFS. Výsledek
je v `info.json` (`health`). Vážné problémy rotace ani přání nepouští, studio je ukazuje jako
„⚠ problém“ (knihovna, Statistiky → Problémy). Starým skladbám: `npm run analyze -- all`.

## Záloha

**Automaticky na serveru:** broadcaster má vestavěný plánovač (`src/lib/backup-scheduler.ts`), protože Pterodactyl nemá cron. Jednou denně po 04:00 pražského času vytvoří `backups/miss-radio-backup-<datum>-<čas>.tar.gz` (v `/home/container/backups/`) a nechá posledních 7. Po restartu rádia se záloha neopakuje, pokud dnešní už existuje. Chyba přijde jako upozornění na Discord, úspěch je jen řádek `[backup]` v konzoli. Env: `RADIO_BACKUP=0` (vypnout), `RADIO_BACKUP_HOUR` (0–23, výchozí 4), `RADIO_BACKUP_KEEP` (výchozí 7).

**Stažení z panelu:** Pterodactyl → *Files* → složka `backups/` → u souboru `…tar.gz` tři tečky → *Download* (rozbalit jde 7-Zipem, `tar -xzf` nebo `node scripts/restore.mjs`). Zálohu občas stáhni mimo server — záloha na stejném disku nechrání před ztrátou serveru.

**Ručně (lokálně):**

```bash
node scripts/backup.mjs --list         # jen vypíše, co by šlo do zálohy
node scripts/backup.mjs                # backups/miss-radio-backup-<datum>-<čas>.tar.gz
node scripts/backup.mjs --with-audio   # včetně audia (mp3/m4a/wav/opus/webm), velké
node scripts/backup.mjs --keep 7       # kolik záloh držet (výchozí 7)
```

**Obnova / zkouška:**

```bash
node scripts/restore.mjs backups/miss-radio-backup-….tar.gz --verify              # rozbalí do dočasné složky, zkontroluje JSON, vypíše počty a rozdíl proti downloads/
node scripts/restore.mjs backups/….tar.gz --to ./obnova                           # rozbalí do vlastní složky
node scripts/restore.mjs backups/….tar.gz --to downloads                          # suchý běh na živá data (nic nezapíše)
node scripts/restore.mjs backups/….tar.gz --to downloads --yes                    # skutečná obnova do živé downloads/ (rádio nejdřív zastav)
```

`--verify` vrátí exit 1 při poškozeném archivu, nevalidním JSON nebo prázdné záloze. Do živé `downloads/` se zapisuje jen s `--to downloads --yes` a jen z bezvadného archivu. Umí i starší `.zip` zálohy.

Záloha obsahuje JSON metadata a konfiguraci z `downloads/` (`info.json` skladeb, `ai-dj.json`, `genres.json`, `radio-state.json`, plán, statistiky, přání, zprávy, joby…) a `config/icecast.example.xml`, bez audia (audio jde znovu stáhnout z `info.json`). **Tajemství v záloze nejsou:** `.env`/`.env.local` (klíče, hesla, webhook — na serveru leží v `/home/container/.env.local`, uschovej si je zvlášť, např. v správci hesel), `cookies.txt` (YouTube), `config/icecast.xml`, `downloads/push.json` (soukromý VAPID klíč), skryté soubory (session, login limity, lock) ani `_replaced/`. Složka `backups/` je v `.gitignore`. Archiv píše vlastní Node kód (žádný `zip`/`tar` na serveru není potřeba).

Externí hlídání výpadku: viz `deploy/UPTIME.md`.

## API

**Veřejné:**
- `GET /api/radio/stream` — živý stream
- `GET /api/radio/status` — právě hraje, recently played
- `GET /api/radio/feed?format=rss|m3u|json` — poslední skladby (RSS výchozí)
- `GET /api/station/config` — branding

**Chráněné (studio heslo):**
- `POST /api/import` — import Spotify
- `GET /api/library` — knihovna
- `DELETE /api/library/:uuid` — smazat skladbu
- `POST /api/radio/skip` — další skladba
- `POST /api/radio/play` — `{ uuid }` přehrát teď
- `POST /api/studio/login` / `logout`
