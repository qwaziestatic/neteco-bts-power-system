"""How much does the sampling interval matter? (the "continuous vs discrete" question)

All monitoring data is sampled; the question is whether the interval is short
compared with how fast the battery state changes. This keeps every Nth reading
of the export (5, 10, 15, 30 minutes), retrains the model on each version, and
compares the same test period.

Limits: the synthetic data is generated at 5-minute steps, so intervals shorter
than 5 minutes cannot be tested here; that needs the hardware's own data.

Usage:
  python ml/predict/sampling_study.py --data data/synthetic
Writes ml/reports/sampling_study.json
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd

import backup_time as bt


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/synthetic")
    ap.add_argument("--train-days", type=int, default=42)
    ap.add_argument("--out", default="ml/reports/sampling_study.json")
    args = ap.parse_args()

    d = Path(args.data)
    export = pd.read_csv(d / "neteco_export.csv", parse_dates=["timestamp"])
    gt = pd.read_csv(d / "ground_truth.csv", parse_dates=["timestamp"],
                     usecols=["timestamp", "site_id", "gt_backup_h_to_llvd"])
    events = pd.read_csv(d / "events.csv", parse_dates=["outage_start", "outage_end", "llvd_time", "blvd_time"])
    sites = pd.DataFrame(json.loads((d / "sites.json").read_text()))
    split = export["timestamp"].min().normalize() + pd.Timedelta(days=args.train_days)

    results = []
    for step in (5, 10, 15, 30):
        sub = export[(export["timestamp"].dt.minute % step == 0)]
        df = bt.add_features(sub, sites).merge(gt, on=["site_id", "timestamp"], how="left")
        rows = df[df["discharging"] & df["gt_backup_h_to_llvd"].notna()].copy()
        rows["y"] = rows["gt_backup_h_to_llvd"].clip(upper=bt.MAX_HOURS)
        train, test = rows[rows["timestamp"] < split], rows[rows["timestamp"] >= split].copy()
        # A slope over 15 minutes cannot be computed from 30-minute data
        feats = [f for f in bt.FEATURES if train[f].notna().any()]
        model = bt.make_model().fit(train[feats], train["y"])
        test["pred"] = np.clip(model.predict(test[feats]), 0, bt.MAX_HOURS)
        all_test = df[df["discharging"] & (df["timestamp"] >= split)].copy()
        all_test["pred"] = np.clip(model.predict(all_test[feats]), 0, bt.MAX_HOURS)
        # Outages shorter than the interval never show up in the data at all
        ev = events[events["outage_start"] >= split].copy()
        ev["outage_end"] = ev["outage_end"].fillna(export["timestamp"].max() + pd.Timedelta(minutes=5))
        seen = sum(((sub["site_id"] == e.site_id) & (sub["timestamp"] >= e.outage_start)
                    & (sub["timestamp"] < e.outage_end) & sub["phase_l1_voltage_v"].isna()).any()
                   for e in ev.itertuples())
        r = {
            "interval_min": step,
            "readings_per_hour": 60 // step,
            **bt.regression_metrics(test["y"].to_numpy(), test["pred"].to_numpy()),
            **bt.warning_metrics(all_test, "pred", events),
            "outages_in_test": int(len(ev)),
            "outages_visible_in_data": int(seen),
            "features_unavailable": [f for f in bt.FEATURES if f not in feats],
        }
        results.append(r)
        print(f"{step:>2} min: MAE {r['mae_h']:.2f} h, within 30 min {r['within_30_min_pct']:.0f}%, "
              f"warned >=15 min ahead {r['warned_15_min_ahead_pct']}%, median lead {r['median_lead_min']} min, "
              f"outages visible {seen}/{len(ev)}")

    Path(args.out).write_text(json.dumps({
        "synthetic_data": True,
        "note": "Synthetic data at 5-minute resolution; shorter intervals need the hardware's own data.",
        "results": results,
    }, indent=2))


if __name__ == "__main__":
    main()
