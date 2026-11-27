-- Server jednou za chvili zjisti, co hraje, a posle to hracum (hraci nevolaji web radia).
local last = nil

local function poll()
  PerformHttpRequest(Config.StatusUrl, function(code, body)
    if code ~= 200 or not body then return end
    local ok, data = pcall(json.decode, body)
    local np = ok and data and data.nowPlaying
    if not np or not np.uuid or np.uuid == last then return end
    last = np.uuid
    TriggerClientEvent('missradio:np', -1, np.title, np.artist)
  end, 'GET')
end

CreateThread(function()
  while true do
    poll()
    Wait(Config.PollSeconds * 1000)
  end
end)

-- ═════════ Hlaseni ze hry do radia (pocasi, herni cas, pocet hracu, udalosti) ═════════
-- Posila jen server. Do radia jde: typ pocasi, herni cas, POCET hracu a texty udalosti.
-- Nikdy jmena, ID ani IP hracu. Token se nikdy nevypisuje do konzole.

local TOKEN = type(Config.ApiToken) == 'string' and Config.ApiToken or ''
local REPORT_URL = type(Config.ReportUrl) == 'string' and Config.ReportUrl or ''
local REPORT_ON = TOKEN ~= '' and REPORT_URL ~= ''
local EVERY_MS = math.max(30, tonumber(Config.ReportEverySec) or 60) * 1000
local WEATHER_CFG = Config.Weather or {}
local AUTO = Config.AutoEvents or {}
local CITY = (type(Config.City) == 'string' and Config.City ~= '') and Config.City or 'Los Santos'

local MAX_TEXT = 160        -- znaku na udalost (stejne jako na strane radia)
local MAX_PER_REQUEST = 20  -- udalosti v jednom hlaseni
local MAX_QUEUE = 50        -- cekajici udalosti (starsi se zahodi)
local HTTP_TIMEOUT_MS = 20000
local EVENT_FLUSH_MS = 10000 -- udalosti se poslou nejdriv 10 s po poslednim odeslani
local ERROR_LOG_EVERY_MS = 5 * 60 * 1000

local VALID_WEATHER = {}
for _, n in ipairs({
  'EXTRASUNNY', 'CLEAR', 'NEUTRAL', 'SMOG', 'FOGGY', 'OVERCAST', 'CLOUDS', 'CLEARING',
  'RAIN', 'THUNDER', 'SNOW', 'BLIZZARD', 'SNOWLIGHT', 'XMAS', 'HALLOWEEN',
  'RAIN_HALLOWEEN', 'SNOW_HALLOWEEN',
}) do VALID_WEATHER[n] = true end

local queue = {}          -- { text = '', kind = '' }
local failures = 0
local nextAllowedAt = 0   -- backoff po chybach (GetGameTimer ms)
local inFlightAt = nil    -- kdy odesel posledni pozadavek (nil = zadny nebezi)
local inFlightId = 0
local lastSentAt = -EVERY_MS
local lastErrorLogAt = -ERROR_LOG_EVERY_MS
local seq = 0

local function now() return GetGameTimer() end

-- Chybu vypsat nejvys jednou za 5 minut (at se konzole nezahlti).
local function logError(msg)
  if now() - lastErrorLogAt < ERROR_LOG_EVERY_MS then return end
  lastErrorLogAt = now()
  print(('^3[miss-radio]^7 %s'):format(msg))
end

-- Text udalosti: bez ridicich znaku, [] {} <>, barev (~r~, ^1), jeden radek, max 160 znaku.
local function cleanText(s)
  if type(s) ~= 'string' then return nil end
  s = s:gsub('%c', ' ')
  s = s:gsub('~%a~', ''):gsub('%^%d', '')
  s = s:gsub('[%[%]{}<>]', '')
  s = s:gsub('%s+', ' '):gsub('^%s+', ''):gsub('%s+$', '')
  if s == '' then return nil end
  local ok, len = pcall(utf8.len, s)
  if ok and len then
    if len > MAX_TEXT then s = s:sub(1, utf8.offset(s, MAX_TEXT + 1) - 1) end
  else
    s = s:sub(1, MAX_TEXT) -- neplatne UTF-8: aspon zkratit
  end
  return s
end

local function cleanKind(k)
  if type(k) ~= 'string' then return nil end
  local out = k:lower():gsub('[^%w_%-]', '')
  out = out:sub(1, 32)
  if out == '' then return nil end
  return out
end

-- Zaradi udalost do fronty (odejde s nejblizsim hlasenim). Vraci true, kdyz se prijala.
local function queueEvent(text, kind)
  if not REPORT_ON then return false end
  text = cleanText(text)
  if not text then return false end
  for _, e in ipairs(queue) do
    if e.text == text then return true end -- stejna uz ceka
  end
  queue[#queue + 1] = { text = text, kind = cleanKind(kind) }
  while #queue > MAX_QUEUE do table.remove(queue, 1) end
  return true
end

-- ───────── pocasi a cas ─────────

local function validClock(h, m)
  h, m = tonumber(h), tonumber(m)
  if h and m and h >= 0 and h <= 23 and m >= 0 and m <= 59 then
    return math.floor(h), math.floor(m)
  end
  return nil, nil
end

local function validWeather(w)
  if type(w) ~= 'string' then return nil end
  w = w:upper()
  return VALID_WEATHER[w] and w or nil
end

local function started(res) return GetResourceState(res) == 'started' end

-- Vysledek exportu muze mit ruzny tvar (text / tabulka / dve cisla) - vezmeme, co jde.
local function readWeatherValue(v)
  if type(v) == 'table' then return validWeather(v.weather or v.type or v.current or v.name) end
  return validWeather(v)
end

local function readClockValue(a, b)
  if type(a) == 'table' then return validClock(a.hour or a.h or a.hours, a.minute or a.m or a.minutes or a.min) end
  return validClock(a, b)
end

local function tryExport(res, names)
  if not started(res) then return nil end
  for _, fn in ipairs(names) do
    local ok, a, b = pcall(function()
      local e = exports[res]
      return e[fn](e) -- jako exports[res]:fn()
    end)
    if ok and a ~= nil then return a, b end
  end
  return nil
end

-- Pocasi/cas z weather resource (bez hrace). Chybejici casti doplni nativy u hrace.
local function fromResources(src)
  local out = {}
  if src == 'custom' then
    if type(WEATHER_CFG.custom) == 'function' then
      local ok, r = pcall(WEATHER_CFG.custom)
      if ok and type(r) == 'table' then
        out.type = validWeather(r.type)
        out.h, out.m = validClock(r.h, r.m)
      end
    end
    return out
  end
  if src == 'auto' or src == 'qb-weathersync' then
    out.type = out.type or readWeatherValue(tryExport('qb-weathersync', { 'getWeatherState' }))
    if not out.h then out.h, out.m = readClockValue(tryExport('qb-weathersync', { 'getTime' })) end
  end
  if src == 'auto' or src == 'cd_easytime' then
    out.type = out.type or readWeatherValue(tryExport('cd_easytime', { 'GetWeather', 'getWeather' }))
    if not out.h then out.h, out.m = readClockValue(tryExport('cd_easytime', { 'GetTime', 'getTime' })) end
  end
  if src == 'auto' then
    -- Nektere weather resource (napr. Renewed-Weathersync) drzi stav v GlobalState.
    local ok, gw = pcall(function() return GlobalState.weather end)
    if ok and gw ~= nil then out.type = out.type or readWeatherValue(gw) end
  end
  -- vSync nema serverove exporty: hracum pocasi synchronizuje, takze staci nativy.
  return out
end

-- Zeptat se JEDNOHO pripojeneho hrace (nativy GetPrevWeatherTypeHashName / GetClockHours...).
local pendingAsk = nil

local function askClient()
  local players = GetPlayers()
  if #players == 0 then return nil end
  local target = tonumber(players[math.random(#players)])
  if not target then return nil end
  seq = seq + 1
  local id = seq
  local p = promise.new()
  pendingAsk = { id = id, player = target, p = p }
  TriggerClientEvent('missradio:askWorld', target, id)
  SetTimeout(math.max(500, tonumber(WEATHER_CFG.clientTimeoutMs) or 3000), function()
    if pendingAsk and pendingAsk.id == id then
      pendingAsk = nil
      p:resolve(nil)
    end
  end)
  return Citizen.Await(p)
end

RegisterNetEvent('missradio:worldInfo', function(id, weather, h, m)
  local src = tonumber(source)
  local a = pendingAsk
  -- Odpoved jen od hrace, ktereho jsme se ptali, a jen na posledni otazku.
  if not a or a.id ~= id or a.player ~= src then return end
  pendingAsk = nil
  local out = { type = validWeather(weather) }
  out.h, out.m = validClock(h, m)
  a.p:resolve(out)
end)

local function gatherWorld()
  local src = type(WEATHER_CFG.source) == 'string' and WEATHER_CFG.source or 'auto'
  local out = (src == 'native' or src == 'vSync') and {} or fromResources(src)
  if not out.type or not out.h then
    local c = askClient()
    if c then
      out.type = out.type or c.type
      if not out.h then out.h, out.m = c.h, c.m end
    end
  end
  return out
end

local function playersInfo()
  local online = tonumber(GetNumPlayerIndices()) or 0
  local max = tonumber(GetConvar('sv_maxclients', '0')) or 0
  local p = { online = math.max(0, math.floor(online)) }
  if max >= 1 then p.max = math.floor(max) end
  return p
end

-- ───────── automaticke udalosti ─────────

local WEATHER_EVENT = {
  RAIN = 'Nad městem %s se spustil déšť.',
  THUNDER = 'Nad %s se žene bouřka.',
  SNOW = 'V %s začalo sněžit.',
  SNOWLIGHT = 'V %s začalo sněžit.',
  XMAS = 'V %s začalo sněžit.',
  BLIZZARD = '%s zasypává chumelenice.',
  FOGGY = '%s zahalila hustá mlha.',
}

local lastWeather = nil
local lastOnline = nil
local reached = {}

local function autoEvents(world, online)
  if AUTO.weatherChange and world.type and world.type ~= lastWeather then
    local tpl = WEATHER_EVENT[world.type]
    if lastWeather ~= nil and tpl then queueEvent(tpl:format(CITY), 'weather') end
    lastWeather = world.type
  end
  if type(AUTO.playerMilestones) == 'table' then
    for _, t in ipairs(AUTO.playerMilestones) do
      t = tonumber(t)
      if t and t > 0 then
        if online >= t and not reached[t] then
          reached[t] = true
          -- Po startu jen zapamatovat (bez udalosti), hlasit az skutecne prekroceni.
          if lastOnline ~= nil and lastOnline < t then
            queueEvent(('Ve městě je živo — venku je teď přes %d lidí.'):format(t), 'players')
          end
        elseif online < t - 5 then
          reached[t] = nil
        end
      end
    end
  end
  lastOnline = online
end

-- ───────── odeslani ─────────

local function backoffMs()
  return math.min(15 * 60, 30 * 2 ^ math.max(0, failures - 1)) * 1000
end

local function onFailure(code)
  failures = failures + 1
  nextAllowedAt = now() + backoffMs()
  local why = ({
    [401] = 'radio odmitlo token (Config.ApiToken nesedi s FIVEM_API_TOKEN)',
    [429] = 'radio hlasi moc pozadavku, zpomaluji',
    [503] = 'na radiu neni nastaveny FIVEM_API_TOKEN',
  })[code] or ('hlaseni do radia selhalo (kod %s)'):format(tostring(code))
  logError(('%s - dalsi pokus za %d s'):format(why, math.floor(backoffMs() / 1000)))
end

-- Odesle hlaseni. withWorld = i pocasi, cas a hraci (jinak jen cekajici udalosti).
local function sendReport(withWorld)
  if inFlightAt then
    if now() - inFlightAt < HTTP_TIMEOUT_MS then return false end
    inFlightAt = nil -- odpoved neprisla vcas
    onFailure('timeout')
  end
  if now() < nextAllowedAt then return false end

  local payload = { v = 1 }
  if type(Config.ServerName) == 'string' and Config.ServerName ~= '' then
    payload.serverName = cleanText(Config.ServerName)
  end
  if withWorld then
    local world = gatherWorld()
    local players = playersInfo()
    if world.type then payload.weather = { type = world.type } end
    if world.h and world.m then payload.clock = { h = world.h, m = world.m } end
    payload.players = players
    autoEvents(world, players.online)
  end
  local batch = {}
  for i = 1, math.min(#queue, MAX_PER_REQUEST) do batch[i] = queue[i] end
  if #batch > 0 then payload.events = batch end
  if not withWorld and #batch == 0 then return true end

  inFlightId = inFlightId + 1
  local myId = inFlightId
  inFlightAt = now()
  lastSentAt = now()
  PerformHttpRequest(REPORT_URL, function(code)
    if myId ~= inFlightId or not inFlightAt then return end -- pozdni odpoved po timeoutu
    inFlightAt = nil
    code = tonumber(code) or 0
    if code == 200 or code == 400 or code == 413 then
      -- 200 = prijato; 400/413 = spatna data -> zahodit, at se neposilaji porad dokola.
      local sent = {}
      for _, e in ipairs(batch) do sent[e] = true end
      local rest = {}
      for _, e in ipairs(queue) do
        if not sent[e] then rest[#rest + 1] = e end
      end
      queue = rest
      if code == 200 then
        failures = 0
        nextAllowedAt = 0
      else
        logError(('radio odmitlo data hlaseni (kod %d) - zkontroluj verzi resource'):format(code))
      end
    else
      onFailure(code)
    end
  end, 'POST', json.encode(payload), {
    ['Content-Type'] = 'application/json',
    ['Authorization'] = 'Bearer ' .. TOKEN,
  })
  return true
end

CreateThread(function()
  if not REPORT_ON then
    print('^3[miss-radio]^7 hlaseni do radia je vypnute (Config.ApiToken je prazdny) - prehravani funguje dal')
    return
  end
  if AUTO.serverStart then
    queueEvent(('V %s začíná nový den, město se znovu rozjíždí.'):format(CITY), 'server')
  end
  Wait(5000) -- at se server po startu rozkouka
  local lastFull = -EVERY_MS
  while true do
    local t = now()
    if t - lastFull >= EVERY_MS then
      if sendReport(true) then lastFull = t end
    elseif #queue > 0 and t - lastSentAt >= EVENT_FLUSH_MS then
      sendReport(false)
    end
    Wait(5000)
  end
end)

-- Udalost z jineho resource (jen ze serveru - klienti ji vyvolat nemohou):
--   TriggerEvent('missradio:event', 'Na Vinewoodu vybuchlo auto', 'police')
AddEventHandler('missradio:event', function(text, kind)
  queueEvent(text, kind)
end)

-- Totez jako export: exports['miss-radio']:Event('Zavod na Sandy Shores', 'race')
exports('Event', function(text, kind)
  return queueEvent(text, kind)
end)

-- /radiozprava <text> - jen s opravnenim ACE command.radiozprava (viz README).
RegisterCommand(type(Config.NewsCommand) == 'string' and Config.NewsCommand or 'radiozprava', function(src, args)
  local text = table.concat(args or {}, ' ')
  local msg
  if not REPORT_ON then
    msg = 'Hlaseni do radia je vypnute (Config.ApiToken je prazdny).'
  elseif queueEvent(text, 'admin') then
    msg = 'Zprava pro radio zarazena, odejde s nejblizsim hlasenim.'
  else
    msg = 'Napis text zpravy: /radiozprava <text>'
  end
  if src == 0 then
    print('[miss-radio] ' .. msg)
  else
    TriggerClientEvent('chat:addMessage', src, { args = { 'Miss Radio', msg } })
  end
end, true)
