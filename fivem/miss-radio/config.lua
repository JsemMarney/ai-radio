Config = {}

-- Adresa streamu (MP3). Pro mensi spotrebu dat zkus pridat ?format=lo (AAC).
Config.StreamUrl = 'https://radio.filmos.vip/api/radio/stream'
-- Verejny stav radia (co prave hraje) - cte ho jen server, ne hraci.
Config.StatusUrl = 'https://radio.filmos.vip/api/radio/status'

Config.DefaultVolume = 0.5      -- 0.0 - 1.0
Config.VolumeStep    = 0.1
Config.AutoPlayInVehicle = true -- radio se zapne po nastoupeni (hrac ho muze vypnout)
Config.OnlyDriverSeat = false   -- true = jen ridic; false = i spolujezdci
Config.Command = 'radio'        -- /radio = zap/vyp, /radio vol 0-100
Config.ToggleKey = 'F10'        -- hrac si zmeni v Nastaveni > Key Bindings > FiveM
Config.NowPlayingNotify = true  -- napis pri zmene pisnicky
Config.PollSeconds = 20         -- jak casto server zjistuje, co hraje

-- ───────── Hlaseni ze hry do radia (pocasi, herni cas, pocet hracu, udalosti) ─────────
-- AI moderatori "FiveM" z toho delaji zpravy z mesta. Posila jen server (ne hraci).
-- Posila se: typ pocasi, herni cas, POCET hracu, texty udalosti. NIKDY jmena, ID ani IP hracu.

-- Kam se hlaseni posila.
Config.ReportUrl = 'https://radio.filmos.vip/api/radio/fivem/report'
-- Token (stejny jako FIVEM_API_TOKEN v .env.local radia). Prazdny = hlaseni vypnute.
-- NIKDY ho nedavej do repozitare ani na Discord. Navod v README.md.
Config.ApiToken = ''
-- Jak casto poslat hlaseni (sekundy, min. 30).
Config.ReportEverySec = 60
-- Nazev serveru a mesta (jen do textu automatickych udalosti a do hlaseni; prazdne = neposilat).
Config.ServerName = ''
Config.City = 'Los Santos'

Config.Weather = {
  -- Odkud vzit pocasi a cas:
  --  'auto'           = zkusi zname weather resource (GlobalState, exporty), jinak nativy u hrace
  --  'native'         = vzdy nativy u jednoho pripojeneho hrace (GetPrevWeatherTypeHashName...)
  --  'qb-weathersync' = exporty qb-weathersync (getWeatherState / getTime), jinak nativy
  --  'vSync'          = vSync nema serverove exporty -> nativy u hrace (vSync je synchronizuje)
  --  'cd_easytime'    = exporty / GlobalState cd_easytime, jinak nativy
  --  'custom'         = vlastni funkce Config.Weather.custom nize
  source = 'auto',
  -- Jak dlouho cekat na odpoved hrace (ms).
  clientTimeoutMs = 3000,
  -- Pro source = 'custom': vrat tabulku { type = 'RAIN', h = 23, m = 50 } (cokoli muze chybet), nebo nil.
  custom = nil,
  -- Priklad:
  -- custom = function()
  --   return { type = GlobalState.mojeWeather, h = GlobalState.mojeHodina, m = GlobalState.mojeMinuta }
  -- end,
}

-- Automaticke udalosti (vypnes je false / prazdnou tabulkou).
Config.AutoEvents = {
  weatherChange = true,             -- zmena pocasi na dest / bourku / snih / mlhu
  playerMilestones = { 20, 40, 60 },-- pocet hracu poprve prekrocil hranici
  serverStart = true,               -- po startu (restartu) serveru
}

-- Prikaz pro adminy: /radiozprava <text> (opravneni ACE command.radiozprava, viz README).
Config.NewsCommand = 'radiozprava'
