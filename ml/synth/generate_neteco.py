"""Generate synthetic NetEco-style BTS power data.

The data follows docs/neteco-data-spec.md: 5-minute samples, the same 14
features as a real NetEco export, LLVD/BLVD behaviour at configurable
thresholds, and the same data-quality issues (blank phase voltages during
mains failure, a dead battery-temperature sensor, export gaps).

It is SYNTHETIC. It exists so the ingestion, storage, dashboard and models can
be built and tested before real NetEco exports are available. Never report
results on this data as findings about Ethio telecom sites.

Outputs (in --out):
  neteco_export.csv  what a NetEco export would look like (gaps, blanks)
  ground_truth.csv   the complete series plus hidden state columns (gt_*)
  events.csv         one row per mains outage, with LLVD/BLVD times
  sites.json         the site profiles used

Usage:
  python ml/synth/generate_neteco.py --days 60 --seed 42 --out data/synthetic
"""

from __future__ import annotations

import argparse
import json
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import pandas as pd

STEP_MIN = 5
STEP_H = STEP_MIN / 60.0

# Battery voltage under typical load versus state of charge, 48 V system.
# Shapes only: VRLA falls steadily, LiFePO4 stays flat then drops sharply.
OCV_CURVES = {
    "VRLA": (
        [0.00, 0.05, 0.10, 0.18, 0.25, 0.35, 0.50, 0.70, 0.90, 1.00],
        [42.0, 44.4, 45.3, 46.3, 46.9, 47.6, 48.6, 49.5, 50.4, 51.0],
    ),
    "LFP": (
        [0.00, 0.02, 0.05, 0.10, 0.20, 0.50, 0.90, 1.00],
        [42.0, 45.0, 47.5, 49.6, 51.0, 51.8, 52.4, 53.0],
    ),
}

FLOAT_V = 53.5          # busbar while rectifiers run and battery is full
CHARGE_V = 54.2         # busbar while recharging (upper bound 54.5 V, [SA])
BBUV_V = 48.2
CRITICAL_LOAD_SHARE = 0.6   # share of load still connected after LLVD
MONITORING_LOAD_A = 0.2     # left after BLVD: monitoring only
V_PER_A = 0.02              # terminal voltage rise per amp of load removed
AGEING_SAG_V_PER_A = 0.03   # extra sag per amp for a fully worn battery (scaled by 1 - SOH)
CURVE_OFFSET_SD_V = 0.15    # bank-to-bank spread of the discharge curve
CAPACITY_JITTER = 0.05      # usable capacity varies +/-5% between outages


@dataclass
class Site:
    site_id: str
    chemistry: str
    capacity_ah: float
    soh: float                  # state of health: usable share of rated capacity
    load_a: float               # mean DC load current
    has_dg: bool
    outage_rate_per_day: float
    outage_median_h: float
    llvd_v: float
    blvd_v: float
    battery_temp_sensor_ok: bool = True


SITES = [
    Site("SYN-01", "VRLA", 200, 0.95, 28, False, 0.6, 1.5, 46.5, 44.5),
    Site("SYN-02", "VRLA", 200, 0.72, 32, False, 1.2, 2.5, 46.5, 44.5),
    Site("SYN-03", "LFP", 150, 0.98, 25, True, 0.9, 2.0, 46.5, 44.5),
    Site("SYN-04", "VRLA", 300, 0.88, 40, True, 1.5, 3.0, 46.2, 45.2,
         battery_temp_sensor_ok=False),
    Site("SYN-05", "LFP", 100, 0.90, 22, False, 0.8, 4.0, 46.2, 45.2),
    Site("SYN-06", "VRLA", 200, 0.65, 30, False, 2.0, 3.5, 46.2, 45.2),
]


def voltage_from_soc(chem: str, soc: float) -> float:
    xs, ys = OCV_CURVES[chem]
    return float(np.interp(soc, xs, ys))


def soc_at_voltage(chem: str, volts: float) -> float:
    xs, ys = OCV_CURVES[chem]
    return float(np.interp(volts, ys, xs))


def draw_outages(site: Site, n_steps: int, rng: np.random.Generator) -> np.ndarray:
    """Boolean array: True where mains is off. Outages lean towards evenings."""
    mains_off = np.zeros(n_steps, dtype=bool)
    steps_per_day = int(24 / STEP_H)
    n_days = n_steps // steps_per_day
    hour_weights = np.ones(24)
    hour_weights[17:23] = 2.5
    hour_weights /= hour_weights.sum()
    for day in range(n_days):
        for _ in range(rng.poisson(site.outage_rate_per_day)):
            hour = rng.choice(24, p=hour_weights)
            start = day * steps_per_day + int((hour + rng.random()) / STEP_H)
            dur_h = float(np.clip(rng.lognormal(np.log(site.outage_median_h), 0.9), 1 / 6, 14))
            end = min(n_steps, start + max(1, int(round(dur_h / STEP_H))))
            mains_off[start:end] = True
    return mains_off


def simulate_site(site: Site, start: pd.Timestamp, days: int,
                  rng: np.random.Generator) -> tuple[pd.DataFrame, list[dict]]:
    n = int(days * 24 / STEP_H)
    ts = pd.date_range(start, periods=n, freq=f"{STEP_MIN}min")
    mains_off = draw_outages(site, n, rng)

    cap_ah = site.capacity_ah * site.soh
    charge_limit_a = 0.1 * site.capacity_ah
    curve_offset_v = float(rng.normal(0, CURVE_OFFSET_SD_V))   # this bank's own curve
    cap_scale = 1.0
    soc = 1.0
    bms_ah_out = 0.0        # what the BMS thinks has left the battery, in Ah
    room_t = 24.0
    discharges = 0
    llvd_open = blvd_open = False
    dg_running = False
    dg_start_step = None
    outage_start = None
    events: list[dict] = []
    current_event: dict | None = None
    rows = []

    for i, t in enumerate(ts):
        hour = t.hour + t.minute / 60
        load = site.load_a * (1 + 0.12 * np.sin(2 * np.pi * (hour - 8) / 24)) + rng.normal(0, 0.6)
        load = max(load, 5.0)

        # Mains outage start / end bookkeeping
        if mains_off[i] and outage_start is None:
            outage_start = i
            discharges += 1
            dg_running = False
            dg_start_step = None
            if site.has_dg and rng.random() < 0.85:
                dg_start_step = i + int(rng.integers(3, 7))   # starts in 15-30 min
            cap_scale = float(rng.uniform(1 - CAPACITY_JITTER, 1 + CAPACITY_JITTER))
            current_event = {"site_id": site.site_id, "outage_start": t,
                             "dg_started": False, "llvd_time": pd.NaT, "blvd_time": pd.NaT,
                             "soc_at_start": round(soc, 3)}
        if not mains_off[i] and outage_start is not None:
            current_event["outage_end"] = t
            events.append(current_event)
            outage_start = None
            current_event = None
            dg_running = False

        if outage_start is not None and dg_start_step is not None and i >= dg_start_step:
            if not dg_running:
                current_event["dg_started"] = True
            dg_running = True

        rectifier_on = (not mains_off[i]) or dg_running

        if rectifier_on:
            llvd_open = blvd_open = False
            load_now = load
            if soc < 0.999:
                charge_a = min(charge_limit_a, 0.25 * cap_ah * (1.0 - soc) + 2.0)
                soc = min(1.0, soc + charge_a * STEP_H / cap_ah)
                bms_ah_out = max(0.0, bms_ah_out - charge_a * STEP_H)
                busbar = CHARGE_V + rng.normal(0, 0.05)
            else:
                charge_a = 0.2
                bms_ah_out = 0.0          # BMS recalibrates when the battery is full
                busbar = FLOAT_V + rng.normal(0, 0.05)
            backup_h = np.nan
            batt_i = charge_a
            batt_v = busbar
            rect_out = load_now + charge_a
        else:
            if blvd_open:
                load_now = MONITORING_LOAD_A
            elif llvd_open:
                load_now = load * CRITICAL_LOAD_SHARE
            else:
                load_now = load
            soc = max(0.0, soc - load_now * STEP_H / (cap_ah * cap_scale))
            bms_ah_out += load_now * STEP_H
            # Terminal voltage: the bank's own curve, minus extra sag on worn batteries
            shift_v = (curve_offset_v + V_PER_A * (site.load_a - load_now)
                       - AGEING_SAG_V_PER_A * (1 - site.soh) * load_now)
            # Label: hours until LLVD if the present load continues
            soc_llvd = soc_at_voltage(site.chemistry, site.llvd_v - shift_v)
            backup_h = (np.nan if llvd_open
                        else max(0.0, soc - soc_llvd) * cap_ah * cap_scale / load_now)
            busbar = voltage_from_soc(site.chemistry, soc) + shift_v + rng.normal(0, 0.04)
            if not llvd_open and busbar <= site.llvd_v:
                llvd_open = True
                current_event["llvd_time"] = t
            if not blvd_open and busbar <= site.blvd_v:
                blvd_open = True
                current_event["blvd_time"] = t
            batt_i = -load_now
            batt_v = busbar
            rect_out = 0.0

        # Room heats up when there is no AC power for the air conditioner
        ambient = 24 + 3 * np.sin(2 * np.pi * (hour - 9) / 24)
        target = ambient + (8.0 if not rectifier_on else 0.0)
        room_t += (target - room_t) * (STEP_H / 2.0) + rng.normal(0, 0.08)
        humidity = float(np.clip(48 - 1.5 * (room_t - 24) + rng.normal(0, 1.5), 20, 85))

        phases = [0.0, 0.0, 0.0] if mains_off[i] else list(220 + rng.normal(0, 2.5, 3))

        rows.append({
            "timestamp": t,
            "site_id": site.site_id,
            "phase_l1_voltage_v": phases[0],
            "phase_l2_voltage_v": phases[1],
            "phase_l3_voltage_v": phases[2],
            "room_temperature_c": room_t,
            "indoor_humidity_pct": humidity,
            "battery_voltage_v": batt_v,
            "battery_current_a": batt_i,
            # The BMS counts against RATED capacity, so it over-reports on aged batteries
            "battery_remaining_capacity_pct": max(0.0, 100 * (1 - bms_ah_out / site.capacity_ah)),
            "battery_temperature_c": room_t + 1.0 + rng.normal(0, 0.2),
            "battery_discharge_times": discharges,
            "dc_output_voltage_v": busbar,
            "total_dc_output_current_a": rect_out,
            "total_dc_load_current_a": load_now,
            "total_dc_load_power_kw": busbar * load_now / 1000,
            "gt_soc_pct": soc * 100,
            "gt_backup_h_to_llvd": backup_h,
            "gt_mains_on": not mains_off[i],
            "gt_dg_running": dg_running,
            "gt_rectifier_on": rectifier_on,
            "gt_bbuv": busbar < BBUV_V,
            "gt_llvd_open": llvd_open,
            "gt_blvd_open": blvd_open,
            "gt_site_down": blvd_open,
        })

    if current_event is not None:
        current_event["outage_end"] = pd.NaT
        events.append(current_event)

    return pd.DataFrame(rows), events


def to_neteco_export(gt: pd.DataFrame, sites: list[Site],
                     rng: np.random.Generator) -> pd.DataFrame:
    """Turn the complete series into what a NetEco export looks like."""
    exp = gt[[c for c in gt.columns if not c.startswith("gt_")]].copy()

    # Phase voltages are blank (not 0) during mains failure, as in [SA]
    for c in ("phase_l1_voltage_v", "phase_l2_voltage_v", "phase_l3_voltage_v"):
        exp.loc[~gt["gt_mains_on"], c] = np.nan

    # Dead battery-temperature sensor at some sites
    for s in sites:
        if not s.battery_temp_sensor_ok:
            exp.loc[exp["site_id"] == s.site_id, "battery_temperature_c"] = np.nan

    # Export gaps: blocks of missing rows (comms loss) plus scattered drops
    keep = np.ones(len(exp), dtype=bool)
    for site_id, idx in exp.groupby("site_id").indices.items():
        n = len(idx)
        n_days = n * STEP_H / 24
        for _ in range(rng.poisson(0.15 * n_days)):
            start = int(rng.integers(0, n))
            length = int(rng.integers(6, 49))          # 30 min to 4 h
            keep[idx[start:start + length]] = False
        keep[idx[rng.random(n) < 0.005]] = False
    exp = exp[keep]

    num = exp.select_dtypes("number").columns
    exp[num] = exp[num].round(2)
    return exp


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--days", type=int, default=60)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--start", default="2026-09-01")
    ap.add_argument("--out", default="data/synthetic")
    args = ap.parse_args()

    rng = np.random.default_rng(args.seed)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    frames, all_events = [], []
    for site in SITES:
        df, events = simulate_site(site, pd.Timestamp(args.start), args.days, rng)
        frames.append(df)
        all_events.extend(events)
    gt = pd.concat(frames, ignore_index=True)

    export = to_neteco_export(gt, SITES, rng)

    ev = pd.DataFrame(all_events)
    ev["duration_h"] = (ev["outage_end"] - ev["outage_start"]).dt.total_seconds() / 3600
    ev["hours_to_llvd"] = (ev["llvd_time"] - ev["outage_start"]).dt.total_seconds() / 3600
    ev["hours_to_blvd"] = (ev["blvd_time"] - ev["outage_start"]).dt.total_seconds() / 3600

    gt_out = gt.copy()
    num = gt_out.select_dtypes("number").columns
    gt_out[num] = gt_out[num].round(3)
    gt_out.to_csv(out / "ground_truth.csv", index=False)
    export.to_csv(out / "neteco_export.csv", index=False)
    ev_num = ev.select_dtypes("number").columns
    ev[ev_num] = ev[ev_num].round(3)
    ev.to_csv(out / "events.csv", index=False)
    (out / "sites.json").write_text(json.dumps([asdict(s) for s in SITES], indent=2))

    print(f"Wrote {len(gt):,} ground-truth rows and {len(export):,} export rows "
          f"({1 - len(export) / len(gt):.1%} missing) to {out}/")
    summary = ev.groupby("site_id").agg(
        outages=("outage_start", "size"),
        dg_started=("dg_started", "sum"),
        llvd_events=("llvd_time", "count"),
        blvd_events=("blvd_time", "count"),
        median_h_to_llvd=("hours_to_llvd", "median"),
    )
    print(summary.round(2).to_string())


if __name__ == "__main__":
    main()
