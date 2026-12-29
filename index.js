"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-garden — local garden watering intelligence. Soil-moisture sensors
// and the irrigation valves in the same hub room form a zone. It waters when
// the soil is dry, stops at the wet threshold or the run limit, skips when
// rain or frost is expected, and respects hand changes.

const STATUS_ID = "doimus-garden";
const WEATHER_ID = "weather-core";
const FORECAST_ID = "weather-core-forecast-1";
const DATA_FILE = "doimus-garden.json";
// A report that contradicts a command issued this recently is a stale
// in-flight echo, not a hand switch: ignore it instead of pausing.
const COMMAND_GRACE_MS = 15 * 1000;

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "mode", label: "Mode" },
        { type: "value", key: "moisture", label: "Soil moisture", unit: "%" },
        { type: "value", key: "watering", label: "Watering" },
        { type: "value", key: "frost_risk", label: "Frost risk" },
        { type: "value", key: "details", label: "Zones and weather", format: "long_text" },
      ],
    },
  ],
};

let state = null;
let clockOverride = null;

function nowMs() {
  return clockOverride ? clockOverride() : Date.now();
}

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Garden] ${message}`);
  }
}

function notify(current, body) {
  if (!current || !current.cfg.notify) return;
  if (typeof current.api.notify !== "function") return;
  current.api.notify("Garden", body, { deviceId: STATUS_ID });
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
      zones: raw.zones && typeof raw.zones === "object" ? raw.zones : {},
    };
  } catch {
    return { enabled: true, zones: {} };
  }
}

function saveData(current) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      enabled: current.enabled,
      zones: current.data.zones,
    }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    current.dirty = false;
  } catch (error) {
    log("warn", `could not persist garden data: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function truthyOn(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function localParts(now, timezone) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(now));
    const pick = (type) => parts.find((p) => p.type === type).value;
    const hour = Number(pick("hour")) % 24;
    return {
      date: `${pick("year")}-${pick("month")}-${pick("day")}`,
      minutes: hour * 60 + Number(pick("minute")),
    };
  } catch {
    const d = new Date(now);
    return {
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
      minutes: d.getHours() * 60 + d.getMinutes(),
    };
  }
}

function clockText(minutes) {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dry = clamp(Math.round(num(cfg.dry_below, 35)), 5, 90);
  const wet = clamp(Math.round(num(cfg.wet_above, 55)), dry + 5, 100);
  return {
    dryBelow: dry,
    wetAbove: wet,
    waterMs: clamp(num(cfg.water_minutes, 10), 1, 120) * 60000,
    soakMs: clamp(num(cfg.soak_minutes, 90), 0, 720) * 60000,
    maxCycles: clamp(Math.round(num(cfg.max_cycles_per_day, 2)), 1, 10),
    rainChance: clamp(Math.round(num(cfg.rain_skip_chance, 60)), 0, 100),
    rainMm: clamp(num(cfg.rain_skip_mm, 2), 0, 100),
    frostC: clamp(num(cfg.frost_c, 1), -10, 10),
    overrideMs: clamp(num(cfg.override_minutes, 30), 0, 480) * 60000,
    notify: cfg.notify !== false,
    intervalMs: clamp(num(cfg.interval_seconds, 60), 15, 3600) * 1000,
    timezone: String(cfg.timezone || "").trim() || defaultTz,
  };
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], state: {}, virtual: false };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) entry.virtual = Boolean(device.metadata.virtual);
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    for (const [key, value] of Object.entries(device.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function isSoilSensor(entry) {
  return Boolean(entry) && !entry.virtual && entry.id !== STATUS_ID &&
    num(entry.state.soil_moisture, null) !== null;
}

function isValve(entry) {
  return Boolean(entry) && !entry.virtual && entry.id !== STATUS_ID &&
    entry.type === "valve" && entry.capabilities.includes("on");
}

function weatherInfo(current) {
  const now = current.mirror.get(WEATHER_ID);
  const forecast = current.mirror.get(FORECAST_ID);
  const temperature = now ? num(now.state.temperature, null) : null;
  const raining = now ? truthyOn(now.state.is_raining) : false;
  const rainChance = forecast ? num(forecast.state.rain_chance, null) : null;
  const rainDay = forecast ? num(forecast.state.rain_day, null) : null;
  const forecastMin = forecast ? num(forecast.state.temperature_min, null) : null;
  const cfg = current.cfg;
  const rainSkip = raining ||
    (rainChance !== null && rainChance >= cfg.rainChance) ||
    (rainDay !== null && rainDay >= cfg.rainMm);
  const frostRisk = (temperature !== null && temperature <= cfg.frostC) ||
    (forecastMin !== null && forecastMin <= cfg.frostC);
  return { temperature, rainChance, rainDay, forecastMin, rainSkip, frostRisk };
}

function zoneData(current, zone, today) {
  const stored = current.data.zones[zone.room] || {};
  if (!stored.cyclesDate || stored.cyclesDate !== today) {
    stored.cyclesDate = today;
    stored.cycles = 0;
    current.dirty = true;
  }
  if (typeof stored.cycles !== "number") stored.cycles = 0;
  current.data.zones[zone.room] = stored;
  return stored;
}

function closeValves(current, active) {
  for (const id of active.valveIds) {
    const valve = current.mirror.get(id);
    if (!valve || !isValve(valve)) continue;
    if (!truthyOn(valve.state.on)) continue;
    current.api.setDeviceValue(id, "on", false);
    valve.state.on = false;
    current.lastIssued.set(id, { value: false, at: Number(current.now()) });
  }
  current.active.delete(active.room);
}

function evaluate(current) {
  if (!current || current.stopped) return;
  const now = Number(current.now());
  const cfg = current.cfg;
  const local = localParts(now, cfg.timezone);
  const weather = weatherInfo(current);

  const zonesByRoom = new Map();
  let unassigned = 0;
  for (const entry of current.mirror.values()) {
    if (!isSoilSensor(entry)) continue;
    if (!entry.room) {
      unassigned++;
      continue;
    }
    if (!zonesByRoom.has(entry.room)) zonesByRoom.set(entry.room, { room: entry.room, moisture: [], valves: [] });
    zonesByRoom.get(entry.room).moisture.push(num(entry.state.soil_moisture, 0));
  }
  for (const entry of current.mirror.values()) {
    if (!isValve(entry) || !entry.room) continue;
    if (!zonesByRoom.has(entry.room)) continue;
    zonesByRoom.get(entry.room).valves.push(entry);
  }
  const zones = [...zonesByRoom.values()].sort((a, b) => a.room.localeCompare(b.room));

  const statuses = [];
  let changedText = "";
  const wateringNames = [];

  for (const zone of zones) {
    const moisture = round1(zone.moisture.reduce((a, b) => a + b, 0) / zone.moisture.length);
    const valves = zone.valves;
    const rec = zoneData(current, zone, local.date);
    const active = current.active.get(zone.room);
    const override = valves.some((valve) => (current.overrides.get(valve.id) || 0) > now);
    const humanOpen = valves.find((valve) => truthyOn(valve.state.on));

    if (!current.enabled) {
      statuses.push({ zone, moisture, state: "paused", text: "planning paused" });
      continue;
    }

    if (active) {
      const elapsed = now - active.startedAt;
      const wetNow = moisture >= cfg.wetAbove;
      const timedOut = elapsed >= cfg.waterMs;
      if (wetNow || timedOut || weather.rainSkip || weather.frostRisk) {
        closeValves(current, active);
        rec.lastEndAt = now;
        current.dirty = true;
        const why = wetNow
          ? `soil ${moisture}% is wet enough`
          : timedOut
            ? `run time reached`
            : weather.frostRisk ? "frost guard" : "rain expected";
        changedText = `Watering stopped for ${zone.room} — ${why}`;
        notify(current, changedText);
        statuses.push({ zone, moisture, state: "finished", text: `stopped (${why})` });
        log("info", `${zone.room}: watering stopped (${why})`);
      } else {
        wateringNames.push(zone.room);
        statuses.push({ zone, moisture, state: "watering", text: `watering until ${clockText(local.minutes + Math.ceil((cfg.waterMs - elapsed) / 60000))}` });
      }
      continue;
    }

    if (humanOpen) {
      statuses.push({ zone, moisture, state: "open", text: "valve already open — not controlled" });
      continue;
    }
    if (override) {
      statuses.push({ zone, moisture, state: "manual", text: "left alone after a hand change" });
      continue;
    }
    const dry = moisture <= cfg.dryBelow;
    if (!dry) {
      statuses.push({ zone, moisture, state: "ok", text: `OK (${moisture}%)` });
      continue;
    }
    if (!valves.length) {
      statuses.push({ zone, moisture, state: "dry_advice", text: `dry (${moisture}%) — no valve in this room` });
      continue;
    }
    if (weather.frostRisk) {
      statuses.push({ zone, moisture, state: "frost", text: "dry — skipped for frost" });
      continue;
    }
    if (weather.rainSkip) {
      statuses.push({ zone, moisture, state: "rain_skip", text: "dry — skipped for rain" });
      continue;
    }
    if (rec.cycles >= cfg.maxCycles) {
      statuses.push({ zone, moisture, state: "limit", text: "dry — daily watering limit reached" });
      continue;
    }
    if (rec.lastEndAt && now - rec.lastEndAt < cfg.soakMs) {
      const left = Math.ceil((cfg.soakMs - (now - rec.lastEndAt)) / 60000);
      statuses.push({ zone, moisture, state: "soak", text: `soaking — next cycle in ${left} min` });
      continue;
    }

    const valveIds = [];
    for (const valve of valves) {
      current.api.setDeviceValue(valve.id, "on", true);
      valve.state.on = true;
      current.lastIssued.set(valve.id, { value: true, at: now });
      valveIds.push(valve.id);
    }
    current.active.set(zone.room, { room: zone.room, startedAt: now, valveIds });
    rec.cycles += 1;
    current.dirty = true;
    wateringNames.push(zone.room);
    changedText = `Watering ${zone.room} — soil ${moisture}%`;
    notify(current, changedText);
    statuses.push({ zone, moisture, state: "started", text: `started (soil ${moisture}%)` });
    log("info", `${zone.room}: watering started (soil ${moisture}%, cycle ${rec.cycles}/${cfg.maxCycles})`);
  }

  const avg = zones.length
    ? round1(zones.reduce((total, zone) => total + zone.moisture.reduce((a, b) => a + b, 0) / zone.moisture.length, 0) / zones.length)
    : null;
  const any = (stateName) => statuses.some((s) => s.state === stateName);

  let mode = "ok";
  if (!current.enabled) mode = "paused";
  else if (!zones.length) mode = "no_zones";
  else if (wateringNames.length) mode = "watering";
  else if (any("frost")) mode = "frost";
  else if (any("rain_skip")) mode = "rain_skip";
  else if (any("soak")) mode = "soak";
  else if (any("limit")) mode = "limit";
  else if (any("dry_advice")) mode = "dry_advice";
  else if (any("open")) mode = "open";
  else if (any("manual")) mode = "manual";

  let statusText = "No soil moisture sensors with a room yet";
  if (!current.enabled) statusText = "Garden watering paused";
  else if (!zones.length) {
    statusText = unassigned > 0
      ? `${unassigned} soil sensor${unassigned === 1 ? "" : "s"} without a room — put the sensor and valve in the same room`
      : "No soil moisture sensors found yet";
  } else if (changedText) statusText = changedText;
  else if (wateringNames.length) statusText = `Watering ${wateringNames.join(", ")} — soil ${avg}%`;
  else if (mode === "frost") statusText = `Frost risk — watering paused${weather.forecastMin !== null ? ` (low ${round1(weather.forecastMin)}°C)` : ""}`;
  else if (mode === "rain_skip") statusText = "Rain expected — skipping watering";
  else if (mode === "soak") statusText = "Garden soil still dry — soaking";
  else if (mode === "limit") statusText = "Daily watering limit reached";
  else if (mode === "dry_advice") statusText = "Garden is dry — no valve in the room";
  else if (mode === "open") statusText = "Garden valve already open — not controlled";
  else if (mode === "manual") statusText = "Paused — valve changed by hand";
  else if (zones.length) statusText = `Garden soil OK — average ${avg}%`;

  const lines = [];
  for (const status of statuses) {
    lines.push(`${status.zone.room}: soil ${status.moisture}% — ${status.text}`);
  }
  if (unassigned > 0) lines.push(`${unassigned} soil sensor${unassigned === 1 ? "" : "s"} without a room`);
  const weatherBits = [];
  if (weather.temperature !== null) weatherBits.push(`${round1(weather.temperature)}°C`);
  if (weather.rainChance !== null) weatherBits.push(`${Math.round(weather.rainChance)}% rain`);
  if (weather.rainDay !== null) weatherBits.push(`${round1(weather.rainDay)} mm`);
  if (weather.forecastMin !== null) weatherBits.push(`low ${round1(weather.forecastMin)}°C`);
  if (weatherBits.length) lines.push(`Weather: ${weatherBits.join(", ")}${weather.rainSkip ? " — rain skip" : ""}${weather.frostRisk ? " — frost guard" : ""}`);
  if (!lines.length) lines.push("No soil moisture sensors or weather readings yet.");
  const details = lines.join("\n");

  const frostLabel = weather.frostRisk
    ? weather.forecastMin !== null ? `low ${round1(weather.forecastMin)}°C` : `outside ${round1(weather.temperature)}°C`
    : "";
  const subtitle = !current.enabled
    ? "Paused — garden watering is off"
    : zones.length ? statusText : "Waiting for a soil moisture sensor with a room";

  const patch = {
    on: current.enabled,
    status_text: statusText,
    mode,
    moisture: avg === null ? "" : avg,
    watering: wateringNames.join(", "),
    frost_risk: frostLabel,
    zones_count: zones.length,
    details,
  };
  current.api.updateDeviceState(STATUS_ID, patch);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
  if (current.dirty) saveData(current);
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Garden",
    type: "sensor",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "water",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function initialState() {
  return {
    on: true,
    status_text: "No soil moisture sensors found yet",
    mode: "no_zones",
    moisture: "",
    watering: "",
    frost_risk: "",
    zones_count: 0,
    details: "No soil moisture sensors or weather readings yet.",
  };
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  const data = loadData();
  state = {
    api,
    cfg,
    data,
    mirror: new Map(),
    overrides: new Map(),
    lastIssued: new Map(),
    active: new Map(),
    enabled: data.enabled !== false,
    dirty: false,
    subtitle: null,
    timer: null,
    disposers: [],
    stopped: false,
    now: nowMs,
  };

  const patch = { ...initialState(), on: state.enabled };
  state.api.registerDevice(statusDevice(
    patch,
    state.enabled ? "Waiting for a soil moisture sensor with a room" : "Paused — garden watering is off",
  ));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      if (!Boolean(value)) {
        for (const active of [...current.active.values()]) closeValves(current, active);
      }
      current.enabled = Boolean(value);
      current.dirty = true;
      evaluate(current);
      log("info", current.enabled ? "Garden watering enabled from the app" : "Garden watering paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction((action) => {
      const current = state;
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) return { ok: false, message: "Garden is paused — switch it on first." };
      const sensors = [...current.mirror.values()].filter(isSoilSensor);
      const rooms = new Set(sensors.filter((s) => s.room).map((s) => s.room));
      if (!rooms.size) {
        return {
          ok: false,
          message: sensors.length
            ? "Soil sensors have no room — assign the sensor and valve to the same room in the app."
            : "No soil moisture sensors found yet.",
        };
      }
      const weather = weatherInfo(current);
      const valves = [...current.mirror.values()].filter(isValve).length;
      const notes = [];
      if (weather.rainSkip) notes.push("rain skip active");
      if (weather.frostRisk) notes.push("frost guard active");
      return {
        ok: true,
        message: `${rooms.size} zone(s), ${valves} valve(s)${notes.length ? ` — ${notes.join(", ")}` : ""}.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      evaluate(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped || !event || !event.deviceId) return;
      const id = String(event.deviceId);
      const before = current.mirror.get(id);
      const previousOn = before && before.state ? before.state.on : undefined;
      const entry = noteMirror(current, event);
      if (!entry) return;
      if (isValve(entry) && event.state && "on" in event.state) {
        const incoming = truthyOn(event.state.on);
        const prior = previousOn === undefined ? undefined : truthyOn(previousOn);
        const issued = current.lastIssued.get(id);
        const now = Number(current.now());
        const echo = issued && issued.value === incoming;
        const inFlight = issued && now >= issued.at && now - issued.at < COMMAND_GRACE_MS;
        if (prior !== undefined && incoming !== prior && !echo) {
          if (inFlight) {
            entry.state.on = previousOn;
          } else {
            current.overrides.set(id, now + current.cfg.overrideMs);
            for (const [room, active] of [...current.active]) {
              if (active.valveIds.includes(id)) current.active.delete(room);
            }
            log("info", `${entry.name || entry.id}: switched by hand — leaving it alone`);
          }
        }
      }
      const relevant = id === WEATHER_ID || id === FORECAST_ID ||
        isSoilSensor(entry) || isValve(entry) || entry.state.soil_moisture !== undefined;
      if (relevant) evaluate(current);
    }),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => evaluate(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  if (current.dirty) saveData(current);
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

function __tick() {
  evaluate(state);
}
function __setNow(fn) {
  clockOverride = fn || null;
}

module.exports = { start, setConfig, stop, __tick, __setNow };
