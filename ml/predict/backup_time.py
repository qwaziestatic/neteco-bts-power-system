"""Predict remaining battery backup time (hours until LLVD) during a mains outage.

Question answered: "If mains power does not come back, how long until this site
reaches LLVD?" This is the remaining useful time idea from Abel Hirpo's thesis,
evaluated live during discharge, the way Sofia Ahmed treats the busbar voltage.

Three approaches are compared on the same unseen test period:
  1. BMS estimate     - the battery's reported remaining capacity, converted to
                        hours with a nominal battery curve (what an operator
                        reads off NetEco today)
  2. Voltage trend    - extrapolate the last 30 minutes of busbar voltage down
                        to the LLVD threshold
  3. Gradient boosting - this project's model: NetEco features plus the two
                        estimates above as inputs, so it learns where the
                        physics estimates go wrong

Two tests, both on data the model never saw:
  - Later days:  train on the first 42 days, test on the rest (same sites).
                 This is how the system would run: learn from a site's
                 history, predict its next outages.
  - Unseen site: train on five sites, test on the sixth, rotating through all
                 six. This is the harder test: a site the model knows nothing about.

Features use only what NetEco reports plus what an operator knows about each
site (rated battery capacity, battery type, thresholds). The battery's true
state of health is never used.

Outputs:
  ml/reports/model_comparison.json   metrics for the dashboard's Models page
  models/backup_time_gbm.json        the trained model, for the backend

Usage:
  python ml/predict/backup_time.py --data data/synthetic
"""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor

FEATURES = [
    "dc_output_voltage_v",
    "total_dc_load_current_a",
    "battery_remaining_capacity_pct",
    "room_temperature_c",
    "v_minus_llvd",
    "slope_15_v_per_h",
    "slope_30_v_per_h",
    "slope_60_v_per_h",
    "minutes_since_discharge_start",
    "ah_since_discharge_start",
    "rated_capacity_ah",
    "is_lfp",
    "bms_estimate_h",
    "trend_estimate_h",
]

# Share of rated capacity left when LLVD is typically reached (nominal curves)
NOMINAL_SOC_AT_LLVD = {"VRLA": 0.20, "LFP": 0.05}
MAX_HOURS = 12.0
WARN_HOURS = 1.0           # warn when predicted backup drops below this
DISCHARGE_A = -0.5         # battery current below this means discharging


def add_features(df: pd.DataFrame, sites: pd.DataFrame) -> pd.DataFrame:
    """Compute model features from NetEco rows. Mirrored in backend/src/features.js."""
    df = df.sort_values(["site_id", "timestamp"]).merge(
        sites[["site_id", "capacity_ah", "chemistry", "llvd_v", "blvd_v"]], on="site_id", how="left")
    df = df.rename(columns={"capacity_ah": "rated_capacity_ah"})
    df["is_lfp"] = (df["chemistry"] == "LFP").astype(int)
    df["v_minus_llvd"] = df["dc_output_voltage_v"] - df["llvd_v"]

    out = []
    for _, g in df.groupby("site_id", sort=False):
        g = g.sort_values("timestamp").copy()
        # Busbar voltage slope over the last k minutes (nearest reading within 10 min)
        ref = g[["timestamp", "dc_output_voltage_v"]].rename(
            columns={"timestamp": "ref_ts", "dc_output_voltage_v": "ref_v"})
        for k in (15, 30, 60):
            probe = pd.DataFrame({"target": g["timestamp"] - pd.Timedelta(minutes=k)})
            probe["row"] = np.arange(len(g))
            m = pd.merge_asof(probe.sort_values("target"), ref.sort_values("ref_ts"),
                              left_on="target", right_on="ref_ts", direction="nearest",
                              tolerance=pd.Timedelta(minutes=10)).sort_values("row")
            hours = (g["timestamp"].values - m["ref_ts"].values) / np.timedelta64(1, "h")
            with np.errstate(divide="ignore", invalid="ignore"):
                slope = (g["dc_output_voltage_v"].values - m["ref_v"].values) / hours
            slope[~np.isfinite(slope)] = np.nan
            g[f"slope_{k}_v_per_h"] = slope

        # Time and charge since the current discharge started
        discharging = g["battery_current_a"] < DISCHARGE_A
        seg = (~discharging).cumsum()
        start = g["timestamp"].where(discharging).groupby(seg).transform("min")
        g["minutes_since_discharge_start"] = np.where(
            discharging, (g["timestamp"] - start).dt.total_seconds() / 60, np.nan)
        dt_h = g["timestamp"].diff().dt.total_seconds().fillna(0) / 3600
        step_ah = np.where(discharging & discharging.shift(1, fill_value=False),
                           g["total_dc_load_current_a"] * dt_h, 0.0)
        g["ah_since_discharge_start"] = np.where(
            discharging, pd.Series(step_ah, index=g.index).groupby(seg).cumsum(), np.nan)
        g["discharging"] = discharging
        out.append(g)
    df = pd.concat(out)
    df["bms_estimate_h"] = bms_estimate(df)
    df["trend_estimate_h"] = voltage_trend_estimate(df)
    return df


def bms_estimate(df: pd.DataFrame) -> np.ndarray:
    soc_llvd = df["chemistry"].map(NOMINAL_SOC_AT_LLVD)
    ah_left = (df["battery_remaining_capacity_pct"] / 100 - soc_llvd).clip(lower=0) * df["rated_capacity_ah"]
    return np.clip(ah_left / df["total_dc_load_current_a"].clip(lower=1), 0, MAX_HOURS).to_numpy()


def voltage_trend_estimate(df: pd.DataFrame) -> np.ndarray:
    slope = df["slope_30_v_per_h"].to_numpy()
    gap = df["v_minus_llvd"].to_numpy()
    with np.errstate(divide="ignore", invalid="ignore"):
        hours = np.where(slope < -0.01, gap / -slope, MAX_HOURS)
    hours = np.where(np.isnan(slope), MAX_HOURS, hours)
    return np.clip(hours, 0, MAX_HOURS)


def regression_metrics(y: np.ndarray, p: np.ndarray) -> dict:
    err = p - y
    warned = p < WARN_HOURS
    return {
        "mae_h": round(float(np.mean(np.abs(err))), 3),
        "rmse_h": round(float(np.sqrt(np.mean(err ** 2))), 3),
        "within_30_min_pct": round(float(np.mean(np.abs(err) <= 0.5) * 100), 1),
        # A warning raised while more than 2 h of backup were really left
        "false_alarm_pct": round(float(np.mean(y[warned] > 2 * WARN_HOURS) * 100), 1) if warned.any() else 0.0,
    }


def warning_metrics(test: pd.DataFrame, pred_col: str, events: pd.DataFrame) -> dict:
    """For outages that reached LLVD in the test period: how early did we warn?

    Some outages hit LLVD within minutes because the battery had not recharged
    from the previous outage. No in-outage warning can come 15 minutes early for
    those, so they are counted separately (the backend's low-reserve alert,
    raised while mains is still on, is what covers them).
    """
    llvd = events.dropna(subset=["llvd_time"])
    llvd = llvd[llvd["llvd_time"] >= test["timestamp"].min()]
    warnable = llvd[(llvd["llvd_time"] - llvd["outage_start"]) >= pd.Timedelta(minutes=15)]
    leads = []
    for _, e in warnable.iterrows():
        rows = test[(test["site_id"] == e["site_id"])
                    & (test["timestamp"] >= e["outage_start"])
                    & (test["timestamp"] < e["llvd_time"])
                    & (test[pred_col] < WARN_HOURS)]
        leads.append((e["llvd_time"] - rows["timestamp"].min()).total_seconds() / 60
                     if len(rows) else 0.0)
    leads = np.array(leads)
    return {
        "llvd_events": int(len(llvd)),
        "llvd_within_15_min_of_outage_start": int(len(llvd) - len(warnable)),
        "warned_15_min_ahead_pct": round(float(np.mean(leads >= 15) * 100), 1) if len(leads) else None,
        "median_lead_min": round(float(np.median(leads)), 1) if len(leads) else None,
    }


def make_model() -> HistGradientBoostingRegressor:
    return HistGradientBoostingRegressor(max_iter=300, learning_rate=0.05, max_leaf_nodes=31,
                                         min_samples_leaf=20, l2_regularization=1.0, random_state=0)


def unseen_site_test(rows: pd.DataFrame) -> list[dict]:
    """Leave one site out: train on the other sites, test on it."""
    out = []
    for sid in sorted(rows["site_id"].unique()):
        tr, te = rows[rows["site_id"] != sid], rows[rows["site_id"] == sid]
        model = make_model().fit(tr[FEATURES], tr["y"])
        y = te["y"].to_numpy()
        out.append({
            "held_out_site": sid,
            "rows": int(len(te)),
            "mae_h": {
                "bms": regression_metrics(y, te["bms_estimate_h"].to_numpy())["mae_h"],
                "trend": regression_metrics(y, te["trend_estimate_h"].to_numpy())["mae_h"],
                "gbm": regression_metrics(y, np.clip(model.predict(te[FEATURES]), 0, MAX_HOURS))["mae_h"],
            },
        })
    return out


def export_gbm(model: HistGradientBoostingRegressor, path: Path, trained_sites: list[str]) -> None:
    """Dump the trained trees so the Node backend can run the same model."""
    trees = []
    for iteration in model._predictors:
        for predictor in iteration:
            n = predictor.nodes
            trees.append({
                "feature": n["feature_idx"].tolist(),
                "threshold": [float(x) for x in n["num_threshold"]],
                "missing_left": n["missing_go_to_left"].astype(int).tolist(),
                "left": n["left"].tolist(),
                "right": n["right"].tolist(),
                "leaf": n["is_leaf"].astype(int).tolist(),
                "value": [float(x) for x in n["value"]],
            })
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "name": "backup_time_gbm",
        "target": "hours until LLVD if mains does not return",
        "features": FEATURES,
        "baseline": float(np.ravel(model._baseline_prediction)[0]),
        "max_hours": MAX_HOURS,
        "nominal_soc_at_llvd": NOMINAL_SOC_AT_LLVD,
        "discharge_a": DISCHARGE_A,
        "trained_sites": trained_sites,
        "trees": trees,
    }))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--data", default="data/synthetic")
    ap.add_argument("--train-days", type=int, default=42)
    ap.add_argument("--report", default="ml/reports/model_comparison.json")
    ap.add_argument("--model-out", default="models/backup_time_gbm.json")
    args = ap.parse_args()

    data = Path(args.data)
    export = pd.read_csv(data / "neteco_export.csv", parse_dates=["timestamp"])
    gt = pd.read_csv(data / "ground_truth.csv", parse_dates=["timestamp"],
                     usecols=["timestamp", "site_id", "gt_backup_h_to_llvd"])
    events = pd.read_csv(data / "events.csv",
                         parse_dates=["outage_start", "outage_end", "llvd_time", "blvd_time"])
    sites = pd.DataFrame(json.loads((data / "sites.json").read_text()))

    df = add_features(export, sites).merge(gt, on=["site_id", "timestamp"], how="left")
    rows = df[df["discharging"] & df["gt_backup_h_to_llvd"].notna()].copy()
    rows["y"] = rows["gt_backup_h_to_llvd"].clip(upper=MAX_HOURS)

    split = df["timestamp"].min().normalize() + pd.Timedelta(days=args.train_days)
    train, test = rows[rows["timestamp"] < split], rows[rows["timestamp"] >= split].copy()

    model = make_model().fit(train[FEATURES], train["y"])

    test["pred_bms"] = test["bms_estimate_h"]
    test["pred_trend"] = test["trend_estimate_h"]
    test["pred_gbm"] = np.clip(model.predict(test[FEATURES]), 0, MAX_HOURS)

    # Warnings are judged on every test row during discharge, including after LLVD
    all_test = df[df["discharging"] & (df["timestamp"] >= split)].copy()
    all_test["pred_bms"] = all_test["bms_estimate_h"]
    all_test["pred_trend"] = all_test["trend_estimate_h"]
    all_test["pred_gbm"] = np.clip(model.predict(all_test[FEATURES]), 0, MAX_HOURS)

    names = {"pred_bms": "BMS estimate", "pred_trend": "Voltage trend",
             "pred_gbm": "Gradient boosting + physics estimates (this project)"}
    results = []
    for col, label in names.items():
        per_site = {sid: regression_metrics(g["y"].to_numpy(), g[col].to_numpy())["mae_h"]
                    for sid, g in test.groupby("site_id")}
        results.append({"model": label, "key": col.replace("pred_", ""),
                        **regression_metrics(test["y"].to_numpy(), test[col].to_numpy()),
                        "per_site_mae_h": per_site,
                        **warning_metrics(all_test, col, events)})

    loso = unseen_site_test(rows)
    report = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "synthetic_data": True,
        "note": "Results on SYNTHETIC data: they show the pipeline works, not real site performance.",
        "target": "Hours until LLVD if mains does not return (remaining backup time)",
        "split": {"train_until": split.isoformat(), "train_rows": int(len(train)),
                  "test_rows": int(len(test))},
        "warning_threshold_h": WARN_HOURS,
        "features": FEATURES,
        "results": results,
        "unseen_site_test": loso,
        "unseen_site_mean_mae_h": {k: round(float(np.mean([r["mae_h"][k] for r in loso])), 3)
                                   for k in ("bms", "trend", "gbm")},
    }
    Path(args.report).parent.mkdir(parents=True, exist_ok=True)
    Path(args.report).write_text(json.dumps(report, indent=2))
    # The deployed model learns from every day available
    final = make_model().fit(rows[FEATURES], rows["y"])
    export_gbm(final, Path(args.model_out), sorted(rows["site_id"].unique().tolist()))
    # Save a few feature rows with sklearn's predictions, to check the JS port
    sample = rows.sample(min(300, len(rows)), random_state=1)
    preds = final.predict(sample[FEATURES])
    check = [{"site_id": r.site_id, "timestamp": str(r.timestamp),
              **{f: (None if pd.isna(getattr(r, f)) else float(getattr(r, f))) for f in FEATURES},
              "sklearn_pred": float(pr)}
             for r, pr in zip(sample.itertuples(index=False), preds)]
    # json writes floats exactly (pandas to_json rounds to 15 digits, which can flip a split)
    Path(args.model_out).with_name("js_port_check.json").write_text(json.dumps(check))

    print(f"Train rows {len(train):,} | test rows {len(test):,} | split at {split.date()}")
    for r in results:
        print(f"  {r['model']:<52} MAE {r['mae_h']:.2f} h  RMSE {r['rmse_h']:.2f} h  "
              f"within 30 min {r['within_30_min_pct']:.0f}%  false alarms {r['false_alarm_pct']:.0f}%  "
              f"warned >=15 min ahead {r['warned_15_min_ahead_pct']}% "
              f"(median {r['median_lead_min']} min) of "
              f"{r['llvd_events'] - r['llvd_within_15_min_of_outage_start']} warnable LLVD events")
    print("Unseen site (MAE h):  site     BMS   trend  GBM")
    for r in loso:
        m = r["mae_h"]
        print(f"                      {r['held_out_site']}  {m['bms']:.2f}  {m['trend']:.2f}  {m['gbm']:.2f}")


if __name__ == "__main__":
    main()
