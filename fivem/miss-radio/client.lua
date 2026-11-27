local on = false          -- hrac chce radio
local playing = false     -- stream prave bezi
local volume = Config.DefaultVolume
local manualOff = false   -- hrac radio vypnul sam - v tomto aute znovu nezapinat
local lastVeh = 0

local function nui(msg) SendNUIMessage(msg) end

local function note(text)
  BeginTextCommandThefeedPost('STRING')
  AddTextComponentSubstringPlayerName(text)
  EndTextCommandThefeedPostTicker(false, false)
end

local function start()
  if playing then return end
  playing = true
  nui({ type = 'play', url = Config.StreamUrl, volume = volume })
  note('~b~Miss Radio~s~ zapnuto')
end

local function stop(silent)
  if not playing then return end
  playing = false
  nui({ type = 'stop' })
  if not silent then note('~b~Miss Radio~s~ vypnuto') end
end

local function canListen(veh)
  if veh == 0 then return false end
  if Config.OnlyDriverSeat then return GetPedInVehicleSeat(veh, -1) == PlayerPedId() end
  return true
end

local function setVolume(v)
  volume = math.max(0.0, math.min(1.0, v))
  nui({ type = 'volume', volume = volume })
  note(('~b~Miss Radio~s~ hlasitost %d %%'):format(math.floor(volume * 100 + 0.5)))
end

-- Stav auta: zapnout po nastoupeni, vypnout po vystoupeni.
CreateThread(function()
  while true do
    local veh = GetVehiclePedIsIn(PlayerPedId(), false)
    if veh ~= lastVeh then
      lastVeh = veh
      manualOff = false
    end
    if canListen(veh) and GetIsVehicleEngineRunning(veh) then
      if Config.AutoPlayInVehicle and not manualOff then on = true end
    else
      on = false
    end
    if on then start() else stop(true) end
    Wait(1000)
  end
end)

local function toggle()
  local veh = GetVehiclePedIsIn(PlayerPedId(), false)
  if not canListen(veh) then note('Radio hraje jen ve vozidle.') return end
  if playing then
    manualOff = true; on = false; stop(false)
  else
    manualOff = false; on = true; start()
  end
end

RegisterCommand(Config.Command, function(_, args)
  if args[1] == 'vol' and tonumber(args[2]) then
    setVolume(tonumber(args[2]) / 100.0)
  else
    toggle()
  end
end, false)

RegisterCommand('+missradio_toggle', toggle, false)
RegisterCommand('-missradio_toggle', function() end, false)
RegisterKeyMapping('+missradio_toggle', 'Miss Radio zap/vyp', 'keyboard', Config.ToggleKey)
RegisterCommand('+missradio_up', function() setVolume(volume + Config.VolumeStep) end, false)
RegisterCommand('-missradio_up', function() end, false)
RegisterKeyMapping('+missradio_up', 'Miss Radio hlasiteji', 'keyboard', 'PAGEUP')
RegisterCommand('+missradio_down', function() setVolume(volume - Config.VolumeStep) end, false)
RegisterCommand('-missradio_down', function() end, false)
RegisterKeyMapping('+missradio_down', 'Miss Radio tisseji', 'keyboard', 'PAGEDOWN')

-- Vypnout vychozi GTA radio v aute, aby se neprekrývala.
CreateThread(function()
  while true do
    if playing then
      local veh = GetVehiclePedIsIn(PlayerPedId(), false)
      if veh ~= 0 then SetVehRadioStation(veh, 'OFF') end
    end
    Wait(500)
  end
end)

RegisterNetEvent('missradio:np', function(title, artist)
  if not Config.NowPlayingNotify or not playing then return end
  note(('~b~Miss Radio~s~~n~%s - %s'):format(artist or '', title or ''))
end)

AddEventHandler('onResourceStop', function(res)
  if res == GetCurrentResourceName() then nui({ type = 'stop' }) end
end)

-- ───────── Herni pocasi a cas pro hlaseni do radia ─────────
-- Server se obcas zepta JEDNOHO hrace, jake je ve hre pocasi a kolik je hodin (nativy).
-- Posila se jen typ pocasi a cas - nic o hraci.
local WEATHER_NAMES = {
  'EXTRASUNNY', 'CLEAR', 'NEUTRAL', 'SMOG', 'FOGGY', 'OVERCAST', 'CLOUDS', 'CLEARING',
  'RAIN', 'THUNDER', 'SNOW', 'BLIZZARD', 'SNOWLIGHT', 'XMAS', 'HALLOWEEN',
  'RAIN_HALLOWEEN', 'SNOW_HALLOWEEN',
}

-- Hash muze prijit se znamenkem i bez - porovnavat jako cislo 0..2^32-1.
local function normHash(h)
  h = tonumber(h) or 0
  if h < 0 then h = h + 4294967296 end
  return math.floor(h)
end

local WEATHER_BY_HASH = {}
for _, name in ipairs(WEATHER_NAMES) do WEATHER_BY_HASH[normHash(GetHashKey(name))] = name end

local function currentWeatherName()
  -- Behem prechodu (dest -> jasno) bereme to pocasi, ktereho je vic.
  local ok, from, to, pct = pcall(GetWeatherTypeTransition)
  if ok and from then
    local pick = ((tonumber(pct) or 0) >= 0.5) and to or from
    local name = WEATHER_BY_HASH[normHash(pick)]
    if name then return name end
  end
  local prev = WEATHER_BY_HASH[normHash(GetPrevWeatherTypeHashName())]
  local nxt = WEATHER_BY_HASH[normHash(GetNextWeatherTypeHashName())]
  return prev or nxt
end

RegisterNetEvent('missradio:askWorld', function(reqId)
  local weather = currentWeatherName()
  TriggerServerEvent('missradio:worldInfo', reqId, weather, GetClockHours(), GetClockMinutes())
end)
