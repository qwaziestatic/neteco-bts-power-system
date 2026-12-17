# neteco-bts-power-system

ML-based prediction and alert system for BTS power supply using NetEco data.

B.Sc. thesis project, School of Electrical and Computer Engineering, Addis Ababa
University. It builds on three M.Sc. theses on BTS power prediction from
Ethio telecom NetEco data (battery remaining time, power-failure prediction, and a
comparison of HMM, LSTM and Random Forest).

## Repository layout

| Path | Contents |
|---|---|
| `docs/neteco-data-spec.md` | What NetEco data looks like: features, sampling, LLVD/BLVD thresholds, known data issues, with sources |
| `ml/synth/` | Synthetic NetEco data generator, for development before real data is available |
| `data/` | Local data only (git-ignored); see `data/README.md` |

## Status

- [x] NetEco data specification
- [x] Synthetic NetEco data generator
- [ ] Site power monitor: ESP32 firmware and circuit (simulated first)
- [ ] Backend: MQTT and CSV ingestion, database
- [ ] Web dashboard: live site status, LLVD/BLVD warnings, replay mode
- [ ] Prediction models: time-to-LLVD baseline, then LSTM
