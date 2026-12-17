# Site power monitor: hardware design

The site power monitor is a small device installed beside a base station's DC power
system. It measures the same quantities NetEco reports, sends them live over MQTT,
keeps them when the network is down, and raises a local alarm when the battery is
about to reach LLVD. Firmware and a simulated circuit are in
[`firmware/site-monitor`](../firmware/site-monitor).

**The monitor never switches site power.** LLVD and BLVD stay with the rectifier
controller. The monitor only reads their state.

## 1. Why hardware, if NetEco already has the data?

On 4 Nov, Dr. Dereje asked whether the hardware would just provide "an 18th
input", and said "continuous vs discrete" needs a scientific explanation. Both
questions are answered here, with numbers where we have them.

### 1.1 It is not an extra input

The monitor uses the same field names as the NetEco export
([data spec](neteco-data-spec.md)), on purpose. The model and backend then treat
both sources the same way. What the hardware changes is **how the data arrives**,
not which features exist.

| | NetEco export | Site monitor |
|---|---|---|
| When data is available | When someone exports it; about one month of history per export ([SA] §0.5.2) | Live, as each reading is taken |
| Use for live warnings | No: a warning is only useful during the outage | Yes: the backend predicts on every reading |
| Gaps | Export gaps and blank fields are known ([data spec: known data-quality issues](neteco-data-spec.md#known-data-quality-issues)) | Readings are buffered on the device while the link is down and sent when it returns |
| Depends on | NetEco access through the operator | Its own sensors and link |
| When the site's backhaul is down | No data reaches NetEco | Local alarm (relay and LCD; SMS in the field build) and buffered data |

### 1.2 "Continuous vs discrete": what the sampling interval changes

All digital monitoring is discrete: values are sampled at intervals. The
scientific question is whether the interval is short **compared with how fast the
battery state changes**. A discharge to LLVD takes hours: a median of 2.3–5.7 h
across the six synthetic sites, and a 5–8 h configured holding time in the theses.
At 5-minute sampling, a 3-hour discharge gives 36 readings.

We tested this directly ([`ml/predict/sampling_study.py`](../ml/predict/sampling_study.py)).
The study kept every Nth reading of the export, retrained the model at each
interval, and scored all versions on the same unseen days:

| Interval | Mean error | Within 30 min | LLVD warned 15+ min ahead | Median warning lead |
|---|---|---|---|---|
| 5 min | 0.10 h | 99% | 100% | 60 min |
| 10 min | 0.11 h | 98% | 100% | 55 min |
| 15 min | 0.11 h | 98% | 100% | 55 min |
| 30 min | 0.13 h | 97% | 90% | 52 min |

*Synthetic data. These results show the method, not real site performance.*

**What this shows:** NetEco's 5-minute interval is already fine enough to
*predict* LLVD, and accuracy only starts to fall at 30 minutes. So we do not claim
that the hardware is needed for finer resolution. Its value is in §1.1: the data
arrives live, without gaps, and without depending on NetEco access.

**Where a shorter interval does help:** detecting the *moment* mains fails. With
5-minute data, an outage is seen up to 5 minutes late. Outages shorter than the
interval may not appear at all. Whether they appear depends on whether NetEco
reports instantaneous or averaged values, which we will check against a real export.
The monitor samples every 10 s and reports a mains failure as soon as it happens.

**Limit:** the synthetic data is generated at 5-minute steps, so intervals below 5
minutes cannot be tested with it. The bench prototype (§4) will produce 10-second
data and answer that part.

## 2. Block diagram

```mermaid
flowchart LR
  subgraph site["BTS DC power system (-48 V, positive earthed)"]
    REC["Rectifiers + controller<br/>(LLVD / BLVD contactors)"]
    BAT["Battery string<br/>VRLA or LFP"]
    LOAD["Radio + transmission load"]
    SH1["Battery shunt"]
    SH2["Load shunt / Hall sensor"]
  end
  subgraph mon["Site power monitor"]
    subgraph busside["Bus side (referenced to the -48 V rail)"]
      INA1["INA228 #1<br/>bus voltage + battery current"]
      INA2["INA228 #2<br/>load current"]
      PSU1["60 V-rated buck<br/>bus-side 5 V"]
    end
    ISO["I2C isolator"]
    DCDC["Isolated DC-DC<br/>36-75 V to 5 V"]
    MCU["ESP32<br/>sampling, buffer, MQTT"]
    IO["Opto-isolated inputs<br/>AC fail, LLVD, BLVD contacts"]
    ENV["DHT22 room T/RH<br/>DS18B20 battery T"]
    RTC["DS3231 RTC"]
    STORE["Flash / microSD<br/>store-and-forward"]
    GSM["Cellular modem<br/>MQTT fallback + SMS"]
    ALM["Alarm relay + LEDs + LCD"]
    UPS["Li-ion cell<br/>keeps monitor alive after BLVD"]
  end
  BAT --- SH1 --- INA1
  LOAD --- SH2 --- INA2
  REC -- dry contacts --> IO
  INA1 & INA2 --- ISO --- MCU
  PSU1 --> INA1 & INA2
  site -- 48 V --> DCDC --> MCU
  UPS --> MCU
  ENV & RTC & STORE & IO --> MCU
  MCU --> ALM
  MCU -- Wi-Fi / Ethernet --> BACK["Backend<br/>(MQTT, prediction, alerts)"]
  MCU -. when backhaul is down .-> GSM -.-> BACK
```

## 3. Circuit design

### 3.1 Voltage and current sensing

Telecom −48 V systems have the positive rail earthed, so the "busbar voltage" is
the 0 V (earth) rail measured against the −48 V rail. A microcontroller ADC cannot
measure it directly, and its ground must not be tied to both rails.

**Chosen approach: INA228 power monitors on the bus side, isolated from the ESP32.**

- The **INA228** (Texas Instruments) measures bus voltage from 0 V to 85 V with a
  20-bit ADC (195 µV per step). It measures shunt voltage at ±163.84 mV or
  ±40.96 mV full scale, accepts common-mode voltages from −0.3 V to +85 V, and
  accumulates charge in hardware. It talks I²C and runs from a 2.7–5.5 V supply
  (TI datasheet SLYS021).
- With the bus-side ground on the −48 V rail, the earthed rail sits at about +54 V
  relative to it. That is inside the 85 V range, so float, boost charge and
  discharge voltages can all be read directly.
- **Battery current:** a standard telecom battery shunt (for example 100 A / 75 mV)
  in the battery string. 75 mV fits the ±163.84 mV range, and the current is
  bidirectional: + charging, − discharging, as in NetEco.
- **Load current:** a second INA228 on the load shunt. At a live site, use a
  split-core Hall-effect DC current sensor instead, so the load circuit is never
  opened.
- **Isolation:** the bus-side chips talk to the ESP32 through an I²C isolator. The
  ESP32 side is powered by an isolated 36–75 V input DC-DC converter. This keeps
  the ESP32, its USB port and antenna away from the battery rails, and avoids
  ground loops.
- **Protection on every bus tap:** a fuse at the busbar end of each sense lead, a
  TVS diode rated for the 48 V bus, and series resistance into the sense inputs.

**Why not a resistor divider into the ESP32 ADC?** It works for the simulation
and a first bench test. A 200 kΩ / 10 kΩ divider maps 60 V to 2.86 V. But the
ESP32's built-in ADC is noisy and nonlinear, and a 1% error is about 0.5 V at 54 V.
The site's thresholds are only 1.7–2 V apart (BBUV 48.2 V, LLVD 46.5 V, BLVD
44.5 V), so that error is too large for the final design.

### 3.2 Digital inputs from the rectifier controller

The controller already has dry-contact alarm outputs for AC failure, LLVD and BLVD.
The monitor reads them through optocoupler inputs. This avoids any connection to
mains wiring, and reports the contactor state the controller actually set, rather
than inferring it from voltage.

### 3.3 Environment

- **Room temperature and humidity:** DHT22.
- **Battery temperature:** a DS18B20 probe on a battery terminal. NetEco's battery
  temperature can be missing for a whole site ([data spec: known data-quality issues](neteco-data-spec.md#known-data-quality-issues)),
  and battery temperature affects capacity.

### 3.4 Keeping data and time when things fail

- **Store and forward:** readings go to a ring buffer when the link is down. The
  simulation keeps 600 readings in RAM. The field build uses flash or a microSD
  card: at one 80-byte reading every 10 s, that is about 0.7 MB per day.
- **Time:** NTP when online, plus a DS3231 real-time clock, so buffered readings
  keep correct timestamps even if the monitor restarts with no network.
- **Power:** from the 48 V bus through the isolated DC-DC, plus a single Li-ion
  cell. The monitor then keeps reporting after BLVD, exactly when the site goes dark.
- **Second path:** a cellular modem carries MQTT when the site's own backhaul is
  down, and sends an SMS for critical alerts. The site's own radio is not a
  dependable path: it is the thing that goes down at BLVD.

### 3.5 Alarm outputs

Three LEDs show the state (normal, on battery, critical). An LCD shows voltage,
current and the local backup estimate. A relay gives a dry contact that can drive a
siren or the site's alarm panel; it closes when the device's own estimate falls
below one hour, or at LLVD or BLVD. This works with no network at all.

## 4. Build plan

| Stage | What | Status |
|---|---|---|
| 1. Simulation | ESP32 in Wokwi. Potentiometers stand in for voltage and current, switches for mains and network link. Publishes to the backend over MQTT. | Firmware and circuit in [`firmware/site-monitor`](../firmware/site-monitor) |
| 2. Bench prototype | A 48 V bench power system: 4 × 12 V VRLA batteries in series, a 48 V supply as the "rectifier", a relay to cut it (mains failure), a resistive load, and a relay as the LLVD contactor. The monitor measures real discharges. | Planned: this produces our own discharge data, which addresses the data bottleneck |
| 3. Field trial | One monitor at a real site, with permission and supervision from the operator, beside NetEco. Its data is compared reading by reading with NetEco's. | Subject to access |

### Parts list (bench prototype)

| Part | Qty | Purpose |
|---|---|---|
| ESP32 development board | 1 | Controller, Wi-Fi, MQTT |
| INA228 breakout board | 2 | Bus voltage, battery current, load current |
| Current shunt, 75 mV full scale (sized to the bench current) | 2 | Battery and load current |
| I²C isolator | 1 | Separates bus side and ESP32 side |
| Isolated DC-DC converter, 36–75 V in, 5 V out | 1 | Powers the ESP32 side from the bus |
| Buck regulator rated above 60 V input | 1 | Powers the bus side |
| Optocoupler inputs | 3 | AC-fail, LLVD, BLVD contacts |
| DHT22 and DS18B20 | 1 each | Room T/RH, battery temperature |
| DS3231 RTC module | 1 | Timestamps without network |
| microSD module | 1 | Store-and-forward buffer |
| Cellular modem module with SIM | 1 | Fallback link and SMS |
| Relay module, LEDs, 16×2 I²C LCD | 1 set | Local alarm and display |
| Fuses and holders, TVS diodes, terminal blocks | set | Protection |
| *Bench power system:* 12 V VRLA batteries | 4 | 48 V battery string |
| *Bench power system:* 48 V DC supply, relay, power resistors | 1 set | Rectifier, mains cut, load |

No prices are listed: they depend on local suppliers and need a quote.

## 5. Safety

- A 48 V battery string can deliver very high short-circuit current. Every tap is
  fused at the battery end, and the bench battery string has its own main fuse.
- The monitor never switches site power.
- Field work happens only with the operator's permission and a technician present.
- Firmware is updated with the monitor disconnected from the bus, or over Wi-Fi,
  never over USB while it is wired to the batteries.
- Public MQTT brokers are for the simulation only. A field build uses a private
  broker with authentication and TLS.

## References

- [SA] Sofia Ahmed, M.Sc. thesis, AAU, 2023. [AH] Abel Hirpo, M.Sc. thesis, AAU,
  2023. [BF] Biruktayt Fentabil, M.Sc. thesis, AAU, 2025. Section numbers are given
  in [neteco-data-spec.md](neteco-data-spec.md).
- Texas Instruments, *INA228 85-V, 20-Bit, Ultra-Precise Power/Energy/Charge
  Monitor With I2C Interface*, datasheet SLYS021: https://www.ti.com/product/INA228
