# neteco-bts-power-system

Machine-learning prediction and alert system for base station (BTS) power supply,
using NetEco data.

When mains power fails, a base station runs on its batteries until the rectifier
controller disconnects the non-critical load (LLVD) and then the battery (BLVD),
and the site goes down. This system predicts, during the outage, **how long the
battery will last before LLVD**, and warns the operator in time to send a generator
or a technician.

B.Sc. thesis project, School of Electrical and Computer Engineering, Addis Ababa
University. Dagim Tsegaye and Essay Workineh. It builds on three M.Sc. theses on
BTS power prediction from Ethio telecom NetEco data (battery remaining time,
busbar-voltage forecasting, and a comparison of HMM, LSTM and Random Forest).

**Live demo:** https://qwaziestatic.github.io/neteco-bts-power-system/
The whole system runs in the browser: replayed NetEco-style data, the prediction
model, alerts, and any ESP32 site monitor publishing to the public MQTT broker.

## How it fits together

```mermaid
flowchart LR
  ESP["Site power monitor<br/>ESP32 (Wokwi now, bench next)"] -- MQTT --> BE
  SIM["Device simulator"] -- MQTT --> BE
  NE["NetEco export (CSV)"] -- import / replay --> BE
  subgraph BE["Backend (Node)"]
    P["Pipeline: power state, features,<br/>predicted backup time, alerts"] --> DB[("SQLite")]
  end
  ML["Python: train and compare models"] -- model as JSON --> P
  BE -- live updates --> UI["Web dashboard"]
```

## Results so far (synthetic data)

These results come from **synthetic** NetEco-style data. They show that the
pipeline works end to end. They are not a measure of real site performance.

On 30 outages that reached LLVD in unseen test days, three methods were compared:

| Method | Mean error | LLVD warned 15+ min ahead | False alarms |
|---|---|---|---|
| Battery's own remaining-capacity reading (BMS) | 1.1 h | 27% | 0% |
| Voltage-trend extrapolation | 1.9 h | 100% | 49% |
| **This project: gradient boosting using both estimates** | **6 min** | **100%** (median 60 min ahead) | **0%** |

On a site the model has never seen, its mean error rises to 0.61 h, against
0.76 h for the BMS reading. The model wins on aged batteries but not on healthy
ones, so it learns from each site's own history. Details:
[`ml/reports/model_comparison.json`](ml/reports/model_comparison.json) and the
dashboard's Models page.

Sampling every 5, 10 or 15 minutes gives nearly the same accuracy
([sampling study](ml/reports/sampling_study.json)). The hardware's value is live,
gap-free data rather than finer resolution
([hardware design §1](docs/hardware-design.md)).

## Repository layout

| Path | Contents |
|---|---|
| [`docs/neteco-data-spec.md`](docs/neteco-data-spec.md) | What NetEco data looks like: features, sampling, LLVD/BLVD thresholds, known data issues, with sources |
| [`docs/hardware-design.md`](docs/hardware-design.md) | Site power monitor: why hardware, circuit design, parts list, build plan, safety |
| `ml/synth/` | Synthetic NetEco data generator (6 sites, battery ageing, outages, export gaps) |
| `ml/predict/` | Backup-time model, baselines, evaluation, sampling study |
| `ml/reports/` | Model comparison results (committed) |
| `backend/` | Node service: MQTT broker and client, SQLite, prediction, alerts, replay, CSV import, REST API, live updates |
| `dashboard/` | Web dashboard (served by the backend) |
| `firmware/site-monitor/` | ESP32 firmware and Wokwi circuit |
| `data/`, `models/` | Generated locally, git-ignored; see their READMEs |

## Run it

Needs Python 3.11+ and Node 22.13+.

```bash
# 1. Generate synthetic data and train the model
pip install -r ml/requirements.txt
python ml/synth/generate_neteco.py --days 60 --seed 42 --out data/synthetic
python ml/predict/backup_time.py --data data/synthetic

# 2. Start the backend and dashboard
cd backend
npm install
npm run check-model     # backend features and predictions match Python exactly
npm test
npm start               # dashboard on http://localhost:3000, MQTT on port 1883
```

Then feed it data, in any combination:

- **Replay:** in the dashboard, open *Data sources* and start a replay of the
  synthetic dataset. Start it at 28 Oct 01:00 to watch SYN-02 run down to LLVD.
- **Device simulator:** in a second terminal, run `cd backend && npm run sim`. A
  simulated monitor goes through an outage and a network drop.
- **ESP32 in Wokwi:** see [`firmware/site-monitor/README.md`](firmware/site-monitor/README.md).
- **Web demo:** `npm run build-demo` builds the browser version into `demo/dist/`;
  it is published on the `gh-pages` branch.
- **A real NetEco export:** upload it on *Data sources*, or run
  `node tools/import-csv.js <file.csv>`. Files in `data/raw/` also appear as
  replay datasets.

## Status

- [x] NetEco data specification
- [x] Synthetic NetEco data generator
- [x] Prediction model: backup time to LLVD, compared with two baselines on later days and unseen sites
- [x] Backend: MQTT, CSV import and replay, SQLite, live prediction, alerts
- [x] Web dashboard: site status, voltage and backup-time charts, alerts, model results, thresholds admin
- [x] Site power monitor: firmware, Wokwi circuit, hardware design
- [x] Firmware running in the Wokwi simulator, live on the dashboard
- [x] Web demo with a Progress page (GitHub Pages)
- [ ] Real NetEco data: retrain and re-evaluate
- [ ] Sequence model (LSTM) compared against the current model on real data
- [ ] Bench prototype: 48 V battery string, real discharges, monitor measurements
