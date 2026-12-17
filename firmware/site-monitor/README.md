# Site power monitor firmware (ESP32)

Reads the DC power system, publishes one reading every 2 s (10 s at a real site)
over MQTT, buffers readings while the network is down, and drives a local alarm.
The design is described in [docs/hardware-design.md](../../docs/hardware-design.md).

| File | Purpose |
|---|---|
| `sketch.ino` | Firmware (Arduino framework) |
| `diagram.json` | Wokwi circuit: ESP32, 2 potentiometers, DHT22, 2 switches, 3 LEDs, relay, I²C LCD |
| `libraries.txt` | Libraries Wokwi installs: PubSubClient, DHT sensor library for ESPx, LiquidCrystal I2C |

## Run it in the Wokwi simulator (free, in the browser)

1. Open https://wokwi.com, create a new **ESP32** project.
2. Replace the project's `sketch.ino` and `diagram.json` with the files here, and
   add `libraries.txt` (Wokwi's file menu: *New file*).
3. In `sketch.ino`, change `SITE_ID` to something unique, e.g. `AAU-DAGIM-01`.
   The default broker is public: anyone can read or publish on it.
4. Start the backend on your computer, subscribed to the same public broker:

   ```bash
   cd backend
   MQTT_URL=mqtt://broker.hivemq.com npm start
   ```

   On Windows PowerShell: `$env:MQTT_URL="mqtt://broker.hivemq.com"; npm start`
5. Press play in Wokwi. The site appears on the dashboard
   (http://localhost:3000) within a few seconds.

## What to try

| Do this in Wokwi | What happens |
|---|---|
| Click the **Mains** switch (both switches start in the "on" position) | Mains failure: yellow LED, battery current goes negative, dashboard shows "On battery" with a predicted backup time |
| Turn **Busbar voltage** down below 46.5 V with mains off | LLVD: red LED, relay closes, LLVD alert |
| Click the **Link** switch, wait about 30 s, click it again | Readings are buffered (count shown on the LCD), then sent; the dashboard's LINK_DOWN alert closes with "N readings recovered" |
| Turn **Load current** up | The local backup estimate on the LCD drops |

The potentiometers stand in for sensors: busbar voltage maps 0–3.3 V to 40–56 V,
and load current maps it to 0–60 A. In the real build, an INA228 measures both
(see the design doc).

## Message format

Topic `aau-bts/<SITE_ID>/telemetry`, JSON with the NetEco field names:

```json
{"ts":1793155050,"seq":7,"buffered":false,"dc_output_voltage_v":47.77,"battery_voltage_v":47.77,
 "battery_current_a":-29.20,"total_dc_load_current_a":29.20,"total_dc_load_power_kw":1.395,
 "battery_remaining_capacity_pct":55.0,"room_temperature_c":26.4,"indoor_humidity_pct":41.0,
 "battery_discharge_times":3,"mains_on":false,"llvd_open":false,"blvd_open":false}
```

A failed sensor read is sent as `null`. On connect, the device publishes its
battery type and thresholds (retained) on `aau-bts/<SITE_ID>/meta`.

## Without Wokwi

`backend/tools/device-sim.js` publishes the same messages from a simulated battery,
including an outage and a network drop:

```bash
cd backend && npm run sim
```

## Status

- The JSON payload code was compiled and checked on a PC (valid JSON, including
  `null` for a failed sensor).
- The full sketch has not yet been compiled for the ESP32 or run in Wokwi. Do that
  first, and fix pin or library names if Wokwi reports any.
