# doimus-garden

A local Doimus **intelligence** for garden watering. A soil-moisture sensor and
an irrigation valve assigned to the same hub room form a **zone**; Garden
waters when the soil is dry, stops when it is wet enough or the run time is up,
skips on forecast rain or frost, and keeps soak cycles and a daily limit.

## What it does

- **Room-paired zones.** Averages the `soil_moisture` sensors in each room and
  controls the `valve` devices in that same room. A zoned garden is just two
  rooms ("Front garden", "Back garden").
- **Dry-watering with hysteresis.** Starts when the average is at or below
  **Water when soil moisture is at or below** (35%), stops at or above **Stop
  watering at or above** (55%), or after **Maximum watering time** (10 min).
- **Rain skip.** Skips watering when it is already raining, the daily rain
  chance is at or above **Skip when rain chance is at or above** (60%), or the
  forecast rain is at or above **Skip when rain forecast is at or above** (2 mm).
- **Frost guard.** Pauses watering when the current or forecast low is at or
  below **Frost guard** (1 °C).
- **Soak cycles and a daily cap.** After a cycle, the zone waits **Soak time**
  (90 min) before watering again, and never exceeds **Maximum cycles per zone
  per day** (2). Rain or frost ends an active cycle early.
- **Manual changes win.** A valve switched by hand pauses that zone for the
  override period; a valve already open by hand is reported and not controlled.
- **One plain-language card.** `on`, `status_text`, `mode`, `moisture`,
  `watering`, `frost_risk`, `zones_count` and `details` are available to
  automations too.

## Setup

1. Install the plugin with `devices:read`, `devices:write`, `devices:virtual`
   and `notifications`.
2. In the app, assign your **soil moisture sensor and irrigation valve to the
   same room** (e.g. "Garden" or "Front garden").
3. Enable the hub's **Weather** service for rain and frost skip.
4. Open **Intelligence → Garden** and leave the card switch on.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Water when soil moisture is at or below | 35% | Dry threshold. |
| Stop watering at or above | 55% | Wet threshold (hysteresis). |
| Maximum watering time | 10 min | Hard stop per cycle. |
| Soak time between cycles | 90 min | Wait before the next cycle in the same zone. |
| Maximum cycles per zone per day | 2 | Daily cap. |
| Skip when rain chance is at or above | 60% | Forecast chance threshold. |
| Skip when rain forecast is at or above | 2 mm | Forecast amount threshold. |
| Frost guard at or below | 1 °C | Current or forecast low threshold. |
| Send notifications | on | Push when watering starts and stops. |
| Respect hand changes | 30 min | Pause after a manual valve change. |
| Check interval / timezone | 60 s / hub | Advanced options. |

## Limits

- Valves are `valve` devices that declare `on` (open = on, closed = off) and
  must share a room with at least one soil-moisture sensor.
- Without a `soil_moisture` reading a zone does nothing; the card reports how
  many sensors have no room.
- Active cycles live in memory: a plugin restart in the middle of a cycle does
  not remember that it opened the valve (the valve stays as it was). Daily
  counts and the last-cycle timestamp are stored in
  `$DOIMUS_DATA/doimus-garden.json` (mode 0600).
- Rain skip uses today's daily forecast, not a local rain gauge; set the chance
  threshold to 100 to skip only on measured rain.

## Development

```bash
npm test
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md).
