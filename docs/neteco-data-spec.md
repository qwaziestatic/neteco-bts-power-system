# NetEco data specification

What a NetEco power-and-environment export from an Ethio telecom BTS site looks
like, as described in the three theses this project builds on. Everything the
system ingests, stores and predicts is designed against this spec, so a real
NetEco export can replace the synthetic data without changing the pipeline.

Sources:

- **[AH]** Abel Hirpo, *Mobile Network Backup Power Supply Battery Remaining Useful
  Time Prediction Using Machine Learning Algorithms*, M.Sc. thesis, AAU, 2023.
- **[SA]** Sofia Ahmed, *Machine Learning for Power Failure Prediction in Base
  Transceiver Stations: A Multivariate Approach*, M.Sc. thesis, AAU, 2023.
- **[BF]** Biruktayt Fentabil, *Comparative Analysis of Machine Learning Models for
  Prediction of BTS Power System Failure*, M.Sc. thesis, AAU, 2025.

(Elsa Abreha's 2025 thesis covers data-centre PUE from a different monitoring
system, so it is out of scope here.)

## Sampling and retention

| Property | Value | Source |
|---|---|---|
| Sampling interval | 5 minutes | [AH] §3.1.3, [SA] §0.5.1, [BF] §4.2 |
| History available from NetEco | about one month per export | [SA] §0.5.2 |
| Example dataset sizes | 44,052 rows, Mar–Jul 2023 ([SA]); 46,943 rows, Aug 2024–Jan 2025 ([BF]) | |

## Features

The 14 features in [SA] Table 0.4.1 (the 13 in [BF] §4.2 are the same set without
battery temperature):

| Column in this repo | Thesis name | Unit |
|---|---|---|
| `phase_l1_voltage_v`, `phase_l2_voltage_v`, `phase_l3_voltage_v` | Phase voltages (L1, L2, L3) | V AC |
| `room_temperature_c` | Room / indoor temperature | °C |
| `indoor_humidity_pct` | Indoor humidity | % |
| `battery_voltage_v` | Battery voltage | V DC |
| `battery_current_a` | Battery current (+ charging, − discharging, as in [AH] eq. 2.7) | A |
| `battery_remaining_capacity_pct` | Battery remaining capacity | % |
| `battery_temperature_c` | Battery temperature | °C |
| `battery_discharge_times` | Battery charge-discharge rate / total discharge times | count |
| `dc_output_voltage_v` | DC output voltage (busbar voltage) | V DC |
| `total_dc_output_current_a` | Total DC output current (rectifier output) | A |
| `total_dc_load_current_a` | Total DC load current | A |
| `total_dc_load_power_kw` | Total DC load power | kW |

## Voltage thresholds

The −48 V DC system floats at up to 54.5 V when rectifiers are on ([SA] §0.2.2).
On a mains failure the busbar follows the battery voltage down through these
levels:

| Level | Value | Effect | Source |
|---|---|---|---|
| BBUV (busbar under-voltage) | < 48.2 V | Early warning | [SA] §0.2.4, [BF] §2.4.2 |
| LLVD | 46.5 V ([SA]) / 46.2 V ([BF]) | Non-critical loads disconnected | [SA] §0.2.2, [BF] §2.4.2 |
| BLVD | 44.5 V ([SA]) / 45.2 V ([BF]) | All loads off except monitoring: site down | [SA] §0.2.2, [BF] §2.4.2 |

The two theses use different values, so thresholds are **per-site settings**, not
constants.

## Batteries and backup time

- 48 V strings: 24 × 2 V lead-acid (VRLA) cells, or 15 × 3.2 V LiFePO4 cells ([BF] §2.2.2).
- Discharge lasts from minutes to about 8 hours, depending on load and battery age ([SA] §0.2.2).
- Configured holding capacity is typically 5–8 hours ([AH] §4.1).
- A depleted battery recharges in about 8–24 hours ([SA] §0.2.2).
- Mains failure causes roughly 67–71% of network outages ([AH] §1.1, §1.5).

## Known data-quality issues

- **Phase voltages are blank during mains failure**; [SA] imputes them as 0 (§0.4.4).
- **Battery temperature can be entirely missing** at a site with a faulty sensor; [SA] drops the column (§0.4.4).
- **Exports have gaps and limited history** (about one month per export). This is the
  evaluators' "data is not continuous" point.

## Prediction targets used so far

| Thesis | Target | Models |
|---|---|---|
| [AH] | Battery remaining useful time (hours) | LR, RF, SVR |
| [SA] | Future busbar (DC output) voltage; failure = LLVD/BLVD reached | CNN, LSTM, CNN-LSTM |
| [BF] | Hidden state: Normal / Degraded / Failure | HMM, LSTM, RF |

[BF] reports that its test data contained no actual failures (§5.2.1), so a
dataset with real LLVD/BLVD events, and an evaluation on unseen time periods, is
one gap this project can address.
