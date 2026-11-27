# Miss Radio pro FiveM

Bez zavislosti (nepotrebuje xsound ani pma-voice). Stream hraje skryte NUI okno.

## Instalace

1. Slozku `miss-radio` nahraj do `resources/`.
2. Do `server.cfg` pridej `ensure miss-radio`.
3. V `config.lua` je adresa streamu (`https://radio.filmos.vip/api/radio/stream`).

Ovladani: po nastoupeni (motor bezi) se radio zapne samo. `F10` nebo `/radio` zap/vyp,
`PageUp` / `PageDown` hlasitost, `/radio vol 40` nastavi hlasitost na 40 %.
Klavesy si hrac zmeni v Nastaveni > Key Bindings > FiveM.

Kazdy hrac se pripojuje na stream sam ze sve IP (limit 4 spojeni na IP). Hraci se pocitaji
mezi posluchace, takze AI moderator mluvi i kdyz hraje jen FiveM.

## Hlaseni ze hry do radia (zpravy z Los Santos)

Server resource kazdou minutu posle radiu, co se deje ve meste: herni pocasi, herni cas,
pocet hracu a udalosti. AI moderatori „FiveM“ z toho delaji zpravy z mesta, pocasi a komentare.
Bez tokenu je hlaseni vypnute a vse ostatni (prehravani, hlaseni skladeb) funguje jako driv.

### Token (jednou)

1. Vygeneruj dlouhy nahodny retezec (aspon 32 znaku), napr.:
   - Linux/macOS: `openssl rand -hex 32`
   - PowerShell: `$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | % { $_.ToString('x2') })`
2. Na serveru radia ho dej do `.env.local` jako `FIVEM_API_TOKEN=<token>` a restartuj web radia.
3. Stejny retezec dej sem do `config.lua` jako `Config.ApiToken = '<token>'` a `restart miss-radio`.
4. **Token NIKDY nedavej do repozitare, na Discord ani do screenshotu.** Kdyz unikne, vygeneruj novy
   a zmen ho na obou mistech. Prazdny `Config.ApiToken` = hlaseni vypnute.
5. Ve studiu radia (Moderatori → FiveM moderatori → „Posledni hlaseni ze hry“) by se do minuty melo
   objevit „Naposledy prislo: pred … s“.

### Test bez hry (curl)

Za `<TOKEN>` dosad svuj token (do historie shellu ho radsi nepis — nebo historii smaz):

```sh
curl -i -X POST https://radio.filmos.vip/api/radio/fivem/report \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"v":1,"weather":{"type":"RAIN"},"clock":{"h":23,"m":50},"players":{"online":42,"max":64},"events":[{"text":"Prepadeni banky na Vinewoodu","kind":"police"}]}'
```

Odpoved `{"ok":true}`. Chyby: `401` spatny token, `503` na radiu neni `FIVEM_API_TOKEN`
(nebo je kratsi nez 16 znaku), `429` moc pozadavku (max 30 za minutu), `413` telo nad 16 KB,
`400` spatna data (v odpovedi je duvod).

### Co se posila (a co ne)

Posila se jen: typ pocasi (`RAIN`, `CLEAR`…), herni cas (hodiny a minuty), **pocet** hracu
a `sv_maxclients`, texty udalosti a volitelne `Config.ServerName`.
**Nikdy** se neposilaji jmena, ID, identifikatory ani IP hracu. Token se nevypisuje do konzole.

Format (JSON, max 16 KB, max 20 udalosti, kazdy text max 160 znaku):

```json
{ "v": 1, "serverName": "...", "weather": { "type": "RAIN", "label": "...", "temperatureC": 12 },
  "clock": { "h": 23, "m": 50 }, "players": { "online": 42, "max": 64 },
  "events": [ { "text": "...", "kind": "police" } ] }
```

Radio texty jeste jednou cisti (bez `[] {} <>` a ridicich znaku), stejne udalosti do 10 minut
zahodi a udalosti starsi nez 6 hodin maze. Pocasi a cas starsi nez 15 minut bere jako neaktualni.

### Pocasi a cas (`Config.Weather.source`)

- `auto` (vychozi) — zkusi exporty `qb-weathersync` (`getWeatherState`, `getTime`), `cd_easytime`
  a `GlobalState.weather`; co chybi, zjisti nativy u jednoho pripojeneho hrace.
- `native` / `vSync` — vzdy nativy u jednoho hrace (`GetPrevWeatherTypeHashName`,
  `GetNextWeatherTypeHashName`, `GetClockHours`, `GetClockMinutes`). vSync je hracum synchronizuje.
- `qb-weathersync`, `cd_easytime` — jen ten resource, jinak nativy.
- `custom` — vlastni funkce `Config.Weather.custom` (vrati `{ type = 'RAIN', h = 23, m = 50 }`).

Kdyz neni pripojeny zadny hrac a weather resource nic nevrati, posle se jen pocet hracu.

### Udalosti z jinych resource

```lua
-- ze serveroveho skriptu jineho resource:
TriggerEvent('missradio:event', 'Prepadeni banky na Vinewoodu', 'police')
-- nebo:
exports['miss-radio']:Event('Zavod na Sandy Shores', 'race')
```

Udalost lze vyvolat jen ze serveru (klienti ji poslat nemohou). Pis ji jako zpravu z mesta,
bez jmen skutecnych lidi a bez osobnich udaju hracu.

### Prikaz `/radiozprava <text>` (jen pro opravnene)

Do `server.cfg`:

```
add_ace group.admin command.radiozprava allow
```

### Automaticke udalosti (`Config.AutoEvents`)

- `weatherChange` — zacne prset, bourka, snih, chumelenice nebo mlha.
- `playerMilestones = { 20, 40, 60 }` — pocet hracu poprve prekrocil hranici (prazdna tabulka = vypnuto).
- `serverStart` — po startu / restartu (ve hre: „mesto se znovu rozjizdi“).

### Chyby a zatizeni

Hlaseni jde nejvys jednou za `Config.ReportEverySec` (min. 30 s), udalosti nejdriv 10 s po
poslednim odeslani. Kdyz radio neodpovida (20 s) nebo vraci chybu, resource ceka cim dal dele
(30 s, 60 s … max 15 min). Chyba se do konzole vypise nejvys jednou za 5 minut.
