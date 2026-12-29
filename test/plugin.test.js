"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-garden";
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0) / 1000;

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  plugin.stop();
  plugin.__setNow(null);
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "garden-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    disposed: 0,
    logs: [],
    notifications: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    subscribeDeviceEvents: () => {
      h.subscribed++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
    notify: (title, body, data) => h.notifications.push({ title, body, data }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  h.setNow = (ms) => plugin.__setNow(() => ms);
  return h;
}

function device(id, name, type, room, state, caps) {
  return {
    id,
    name,
    type,
    room,
    plugin_id: "test",
    capabilities: caps || Object.keys(state),
    state,
  };
}

const soil = (moisture = 28, room = "Garden") => device("soil-1", "Garden soil", "sensor", room, { soil_moisture: moisture }, ["soil_moisture"]);
const valve = (open = false, room = "Garden") => device("valve-1", "Garden tap", "valve", room, { on: open }, ["on"]);
const weather = (temp = 24, raining = false) => device("weather-core", "Weather", "sensor", "", { temperature: temp, is_raining: raining }, ["temperature", "is_raining"]);
const forecast = (chance = 10, mm = 0, low = 12) => device("weather-core-forecast-1", "Forecast Day 1", "sensor", "", { rain_chance: chance, rain_day: mm, temperature_min: low }, ["rain_chance", "rain_day", "temperature_min"]);

const BASE = {
  dry_below: 35,
  wet_above: 55,
  water_minutes: 10,
  soak_minutes: 90,
  max_cycles_per_day: 2,
  rain_skip_chance: 60,
  rain_skip_mm: 2,
  frost_c: 1,
  override_minutes: 30,
  interval_seconds: 60,
  timezone: "UTC",
};

function boot(config = BASE, devices = []) {
  freshDataDir();
  plugin.__setNow(() => T0 * 1000);
  const h = harness(config, devices);
  plugin.start(config, h.api);
  return h;
}

describe("virtual card", () => {
  test("registers one intelligence card with declarative rows", () => {
    const h = boot(BASE, []);
    const card = h.card();
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "water");
    assert.deepStrictEqual(card.capabilities, ["on"]);
    assert.deepStrictEqual(
      card.metadata.ui.sections[0].rows.map((r) => [r.type, r.key]),
      [
        ["value", "status_text"],
        ["value", "mode"],
        ["value", "moisture"],
        ["value", "watering"],
        ["value", "frost_risk"],
        ["value", "details"],
      ],
    );
    assert.match(h.status().status_text, /No soil moisture sensors found yet/);
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();
  });
});

describe("watering", () => {
  test("starts watering a dry zone", () => {
    const h = boot(BASE, [soil(28), valve(false), weather(), forecast()]);
    assert.deepStrictEqual(h.commands, [{ id: "valve-1", key: "on", value: true }]);
    assert.strictEqual(h.status().mode, "watering");
    assert.strictEqual(h.status().watering, "Garden");
    assert.match(h.status().status_text, /Watering Garden — soil 28%/);
    const saved = JSON.parse(fs.readFileSync(path.join(process.env.DOIMUS_DATA, "doimus-garden.json"), "utf8"));
    assert.strictEqual(saved.zones.Garden.cycles, 1);
    plugin.stop();
  });

  test("stops when the soil is wet enough", () => {
    const h = boot(BASE, [soil(28), valve(false), weather(), forecast()]);
    h.emit({ deviceId: "soil-1", state: { soil_moisture: 60 } });
    assert.deepStrictEqual(h.commands, [
      { id: "valve-1", key: "on", value: true },
      { id: "valve-1", key: "on", value: false },
    ]);
    assert.match(h.status().status_text, /Watering stopped for Garden — soil 60% is wet enough/);
    plugin.stop();
  });

  test("stops at the maximum run time", () => {
    const h = boot(BASE, [soil(28), valve(false), weather(), forecast()]);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    assert.strictEqual(h.commands.length, 2);
    assert.strictEqual(h.commands[1].value, false);
    assert.match(h.status().status_text, /run time reached/);
    plugin.stop();
  });

  test("skips watering when rain is forecast", () => {
    const h = boot(BASE, [soil(28), valve(false), weather(), forecast(80)]);
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().mode, "rain_skip");
    assert.match(h.status().status_text, /Rain expected — skipping watering/);
    assert.match(h.status().details, /rain skip/);
    plugin.stop();
  });

  test("pauses for frost", () => {
    const h = boot(BASE, [soil(28), valve(false), weather(), forecast(10, 0, 0)]);
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().mode, "frost");
    assert.match(h.status().status_text, /Frost risk — watering paused \(low 0°C\)/);
    plugin.stop();
  });
});

describe("soak cycles and daily limit", () => {
  test("respects the soak delay before a second cycle", () => {
    const config = { ...BASE, soak_minutes: 30 };
    const h = boot(config, [soil(28), valve(false), weather(), forecast()]);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    assert.match(h.status().status_text, /Watering stopped for Garden — run time reached/);
    plugin.__tick();
    assert.strictEqual(h.status().mode, "soak");
    assert.match(h.status().details, /soaking — next cycle in 30 min/);
    plugin.__setNow(() => (T0 + 11 * 60 + 31 * 60) * 1000);
    plugin.__tick();
    assert.strictEqual(h.commands.filter((c) => c.value === true).length, 2);
    plugin.stop();
  });

  test("stops at the daily cycle limit", () => {
    const config = { ...BASE, max_cycles_per_day: 1, soak_minutes: 0 };
    const h = boot(config, [soil(28), valve(false), weather(), forecast()]);
    plugin.__setNow(() => (T0 + 11 * 60) * 1000);
    plugin.__tick();
    plugin.__tick();
    assert.strictEqual(h.commands.filter((c) => c.value === true).length, 1);
    assert.strictEqual(h.status().mode, "limit");
    assert.match(h.status().status_text, /Daily watering limit reached/);
    plugin.stop();
  });
});

describe("manual changes and missing valves", () => {
  test("leaves a valve opened by hand alone", () => {
    const h = boot(BASE, [soil(28), valve(true), weather(), forecast()]);
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().mode, "open");
    assert.match(h.status().details, /valve already open — not controlled/);
    plugin.stop();
  });

  test("respects a valve closed by hand for the override period", () => {
    const h = boot(BASE, [soil(28), valve(false), weather(), forecast()]);
    assert.strictEqual(h.commands.length, 1);
    plugin.__setNow(() => (T0 + 60) * 1000);
    h.emit({ deviceId: "valve-1", state: { on: false } });
    plugin.__tick();
    assert.strictEqual(h.commands.length, 1);
    assert.strictEqual(h.status().mode, "manual");
    plugin.__setNow(() => (T0 + 60 + 31 * 60) * 1000);
    plugin.__tick();
    assert.strictEqual(h.commands.length, 2);
    plugin.stop();
  });

  test("a stale valve echo does not pause watering or re-notify", () => {
    const h = boot(BASE, [soil(28), valve(false), weather(), forecast()]);
    assert.strictEqual(h.commands.length, 1);
    assert.strictEqual(h.notifications.length, 1);
    plugin.__setNow(() => (T0 + 5) * 1000);
    h.emit({ deviceId: "valve-1", state: { on: false } });
    plugin.__tick();
    assert.strictEqual(h.commands.length, 1);
    assert.strictEqual(h.notifications.length, 1);
    assert.strictEqual(h.status().mode, "watering");
    plugin.stop();
  });

  test("advises when a dry room has no valve", () => {
    const h = boot(BASE, [soil(28), weather(), forecast()]);
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().mode, "dry_advice");
    assert.match(h.status().status_text, /Garden is dry — no valve in the room/);
    plugin.stop();
  });

  test("counts soil sensors without a room", () => {
    const h = boot(BASE, [soil(28, ""), valve(false)]);
    assert.match(h.status().status_text, /1 soil sensor without a room/);
    plugin.stop();
  });
});

describe("actions and persistence", () => {
  test("testConfig reports zones and valves", () => {
    const h = boot(BASE, [soil(28), valve(false), weather(), forecast()]);
    const result = h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /1 zone\(s\), 1 valve\(s\)/);
    plugin.stop();
  });

  test("persists the master switch and pauses watering when off", () => {
    const h = boot(BASE, [soil(28), valve(false), weather(), forecast()]);
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.commands.filter((c) => c.value === true).length, 1);
    plugin.stop();
    const h2 = harness(BASE, [soil(28), valve(false), weather(), forecast()]);
    plugin.__setNow(() => T0 * 1000);
    plugin.start(BASE, h2.api);
    assert.strictEqual(h2.status().on, false);
    assert.deepStrictEqual(h2.commands, []);
    plugin.stop();
  });
});
