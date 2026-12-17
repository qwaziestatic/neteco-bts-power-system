// Live feature computation. This mirrors add_features() in ml/predict/backup_time.py
// row by row, so the model sees the same inputs in the backend as in training.
// tools/check-model.js verifies the two agree.

const MIN = 60_000;
const HOUR = 3_600_000;
const SLOPE_WINDOWS_MIN = [15, 30, 60];
const SLOPE_TOLERANCE_MIN = 10;
const HISTORY_MIN = 75;

export class SiteFeatureState {
  constructor() {
    this.history = [];            // [{t, v}] busbar voltage, last 75 min
    this.prevT = null;
    this.prevDischarging = false;
    this.dischargeStart = null;
    this.ahSinceStart = 0;
  }

  /** Reading timestamp in ms of the voltage reading nearest to target, within tolerance. */
  nearest(target) {
    let back = null;
    let fwd = null;
    for (const h of this.history) {
      if (h.t <= target) back = h;
      else { fwd = h; break; }
    }
    const tol = SLOPE_TOLERANCE_MIN * MIN;
    const bd = back ? target - back.t : Infinity;
    const fd = fwd ? fwd.t - target : Infinity;
    const b = bd <= tol ? back : null;
    const f = fd <= tol ? fwd : null;
    if (b && f) return bd <= fd ? b : f;   // ties go backward, as in pandas merge_asof
    return b ?? f;
  }

  /**
   * @param {number} t      reading time in ms
   * @param {object} r      reading with the NetEco column names
   * @param {object} site   { chemistry, rated_capacity_ah, llvd_v }
   * @param {object} model  { nominal_soc_at_llvd, discharge_a, max_hours }
   */
  update(t, r, site, model) {
    const v = r.dc_output_voltage_v;
    const load = r.total_dc_load_current_a;
    const discharging = r.battery_current_a < model.discharge_a;   // NaN -> false

    const slopes = {};
    for (const k of SLOPE_WINDOWS_MIN) {
      const ref = this.nearest(t - k * MIN);
      let s = NaN;
      if (ref) s = (v - ref.v) / ((t - ref.t) / HOUR);
      slopes[k] = Number.isFinite(s) ? s : NaN;
    }

    // Time and charge since this discharge started
    let minutes = NaN;
    let ah = NaN;
    if (discharging) {
      if (!this.prevDischarging) {
        this.dischargeStart = t;
        this.ahSinceStart = 0;
        ah = 0;
      } else {
        const step = load * ((t - this.prevT) / HOUR);
        // pandas cumsum skips NaN: this row is NaN, later rows keep summing
        if (!Number.isNaN(step)) {
          this.ahSinceStart += step;
          ah = this.ahSinceStart;
        }
      }
      minutes = (t - this.dischargeStart) / MIN;
    }

    this.history.push({ t, v });
    while (this.history.length && this.history[0].t < t - HISTORY_MIN * MIN) this.history.shift();
    this.prevT = t;
    this.prevDischarging = discharging;

    const isLfp = site.chemistry === 'LFP' ? 1 : 0;
    const vMinusLlvd = v - site.llvd_v;
    const bms = bmsEstimate(r.battery_remaining_capacity_pct, load, site, model);
    const trend = trendEstimate(slopes[30], vMinusLlvd, model.max_hours);

    return {
      discharging,
      values: {
        dc_output_voltage_v: v,
        total_dc_load_current_a: load,
        battery_remaining_capacity_pct: r.battery_remaining_capacity_pct,
        room_temperature_c: r.room_temperature_c,
        v_minus_llvd: vMinusLlvd,
        slope_15_v_per_h: slopes[15],
        slope_30_v_per_h: slopes[30],
        slope_60_v_per_h: slopes[60],
        minutes_since_discharge_start: minutes,
        ah_since_discharge_start: ah,
        rated_capacity_ah: site.rated_capacity_ah,
        is_lfp: isLfp,
        bms_estimate_h: bms,
        trend_estimate_h: trend,
      },
    };
  }
}

const clip = (x, lo, hi) => (Number.isNaN(x) ? NaN : Math.min(hi, Math.max(lo, x)));

/** Hours to LLVD from the battery's own remaining-capacity reading (a nominal battery curve). */
export function bmsEstimate(pct, load, site, model) {
  const socLlvd = model.nominal_soc_at_llvd[site.chemistry] ?? model.nominal_soc_at_llvd.VRLA;
  const left = pct / 100 - socLlvd;
  const ahLeft = (Number.isNaN(left) ? NaN : Math.max(0, left)) * site.rated_capacity_ah;
  const amps = Number.isNaN(load) ? NaN : Math.max(1, load);
  return clip(ahLeft / amps, 0, model.max_hours);
}

/** Hours to LLVD by extending the last 30 minutes of voltage drop. */
export function trendEstimate(slope30, vMinusLlvd, maxHours) {
  if (Number.isNaN(slope30)) return maxHours;
  const h = slope30 < -0.01 ? vMinusLlvd / -slope30 : maxHours;
  return clip(h, 0, maxHours);
}
