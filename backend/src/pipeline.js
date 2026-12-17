import { EventEmitter } from 'node:events';
import { NETECO_COLUMNS } from './columns.js';
import { SiteFeatureState, bmsEstimate } from './features.js';
import { FALLBACK_MODEL_CONSTANTS } from './model.js';

const MIN = 60_000;
const PHASE_ON_V = 150;  // a phase above this counts as mains present

const fmtH = (h) => (h >= 1 ? `${h.toFixed(1)} h` : `${Math.round(h * 60)} min`);

/**
 * Every reading, from any source (MQTT device, CSV import, replay), goes through here:
 * derive power state -> features -> predicted backup time -> alerts -> store -> notify.
 */
export class Pipeline extends EventEmitter {
  constructor(store, model) {
    super();
    this.store = store;
    this.model = model;
    this.consts = model?.spec ?? FALLBACK_MODEL_CONSTANTS;
    this.sites = new Map();
    this.settings = store.settings();
  }

  reloadSettings() { this.settings = this.store.settings(); }

  siteState(siteId) {
    let st = this.sites.get(siteId);
    if (!st) {
      st = {
        features: new SiteFeatureState(),
        llvdOpen: false,
        blvdOpen: false,
        reserveCorr: 1,
        lastTs: null,
        lastWall: null,
        live: false,
        recovered: 0,
        open: new Map(),  // alert type -> { id, message }
      };
      for (const a of this.store.activeAlerts().filter((x) => x.site_id === siteId)) {
        st.open.set(a.type, { id: a.id, message: a.message });
      }
      this.sites.set(siteId, st);
    }
    return st;
  }

  resetSite(siteId) {
    this.store.deleteSite(siteId);
    this.sites.delete(siteId);
  }

  /**
   * @param {object} input  { site_id, ts (ms), <NetEco columns>, mains_on?, llvd_open?, blvd_open? }
   * @param {object} opts   { source, buffered, live, emit, siteMeta }
   */
  process(input, { source = 'mqtt', buffered = false, live = false, emit = true, siteMeta } = {}) {
    const siteId = String(input.site_id);
    const ts = input.ts;
    const site = this.store.ensureSite(siteId, siteMeta, source);
    const st = this.siteState(siteId);
    const r = Object.fromEntries(NETECO_COLUMNS.map((c) => [c, num(input[c])]));

    if (st.lastTs !== null && ts <= st.lastTs) {
      // Out of order (late delivery): keep the data, but features and alerts need time order
      this.store.insertReading({ site_id: siteId, ts, ...r, source, buffered, status: null });
      return null;
    }

    const { warn_hours: warnH, data_gap_minutes: gapMin } = this.settings;

    // Gap in the data stream (e.g. NetEco export gaps, or a link outage the device could not buffer)
    if (st.lastTs !== null && ts - st.lastTs > gapMin * MIN) {
      const minutes = Math.round((ts - st.lastTs) / MIN);
      const id = this.store.openAlert({
        site_id: siteId, type: 'DATA_GAP', severity: 'warning', value: minutes,
        message: `No data for ${fmtH(minutes / 60)}`, started_at: st.lastTs, cleared_at: ts,
      });
      if (emit) this.emit('alert', { id, site_id: siteId, type: 'DATA_GAP', severity: 'warning', started_at: st.lastTs, cleared_at: ts });
    }

    // Link restored: close LINK_DOWN, say how many readings the device's buffer saved
    if (buffered) st.recovered++;
    if (st.open.has('LINK_DOWN') && !buffered) {
      const a = st.open.get('LINK_DOWN');
      this.store.updateAlert(a.id, `Link down; restored with ${st.recovered} readings recovered from the device buffer`, st.recovered);
      this.closeAlert(siteId, st, 'LINK_DOWN', ts, emit);
      st.recovered = 0;
    }

    // Power state
    const phases = [r.phase_l1_voltage_v, r.phase_l2_voltage_v, r.phase_l3_voltage_v];
    const mainsOn = typeof input.mains_on === 'boolean' ? input.mains_on : phases.some((v) => v > PHASE_ON_V);
    const f = st.features.update(ts, r, site, this.consts);
    const v = r.dc_output_voltage_v;
    const charging = r.battery_current_a > 0.5;

    if (typeof input.llvd_open === 'boolean') st.llvdOpen = input.llvd_open;
    else if (mainsOn || charging) st.llvdOpen = false;
    else if (v <= site.llvd_v) st.llvdOpen = true;
    if (typeof input.blvd_open === 'boolean') st.blvdOpen = input.blvd_open;
    else if (mainsOn || charging) st.blvdOpen = false;
    else if (v <= site.blvd_v) st.blvdOpen = true;

    const powerSource = st.blvdOpen ? 'none' : f.discharging ? 'battery' : mainsOn ? 'mains' : 'generator';

    // Prediction: hours to LLVD if mains stays off (during discharge)
    let pred = null;
    const bms = f.values.bms_estimate_h;
    if (f.discharging && !st.llvdOpen) {
      pred = this.model ? this.model.predict(f.values) : bms;
      if (this.model) this.learnReserve(st, pred, bms, f.values.minutes_since_discharge_start);
    }
    // Standby reserve: "if mains failed now, how long would the battery last?"
    let reserve = null;
    if (!f.discharging && !st.blvdOpen) {
      const load = Math.max(r.total_dc_load_current_a || 0, 1);
      reserve = bmsEstimate(r.battery_remaining_capacity_pct, load, site, this.consts) * st.reserveCorr;
      if (Number.isNaN(reserve)) reserve = null;
    }

    // Alerts
    const want = {
      MAINS_FAIL: !mainsOn && {
        severity: 'info',
        message: powerSource === 'generator' ? 'Mains failed; generator running' : 'Mains failed; site on battery',
      },
      BBUV: f.discharging && !st.llvdOpen && v < site.bbuv_v && {
        severity: 'warning', value: v, message: `Busbar under-voltage: ${v.toFixed(2)} V (below ${site.bbuv_v} V)`,
      },
      // Hysteresis: open below the warning level, clear only 25% above it
      BACKUP_LOW: pred !== null && pred < warnH * (st.open.has('BACKUP_LOW') ? 1.25 : 1) && {
        severity: 'critical', value: pred, message: `About ${fmtH(pred)} of battery left before LLVD`,
      },
      LLVD: st.llvdOpen && !st.blvdOpen && {
        severity: 'critical', message: 'LLVD: non-critical loads disconnected',
      },
      BLVD: st.blvdOpen && {
        severity: 'critical', message: 'BLVD: battery disconnected, site down',
      },
      LOW_RESERVE: reserve !== null && reserve < warnH * (st.open.has('LOW_RESERVE') ? 1.25 : 1) && {
        severity: 'warning', value: reserve,
        message: `If mains fails now, only about ${fmtH(reserve)} of backup (battery not recharged)`,
      },
    };
    for (const [type, a] of Object.entries(want)) {
      if (a && !st.open.has(type)) this.openAlert(siteId, st, type, a, ts, emit);
      // Alerts keep the message they opened with (e.g. the lead time of the first warning);
      // only MAINS_FAIL changes, when a generator starts
      else if (a && type === 'MAINS_FAIL' && st.open.get(type).message !== a.message) {
        const o = st.open.get(type);
        this.store.updateAlert(o.id, a.message, a.value);
        o.message = a.message;
      } else if (!a && st.open.has(type)) this.closeAlert(siteId, st, type, ts, emit);
    }

    const status = st.blvdOpen ? 'down'
      : st.llvdOpen || (pred !== null && pred < warnH) ? 'critical'
        : f.discharging ? 'on_battery'
          : (reserve !== null && reserve < warnH) || st.open.has('LINK_DOWN') ? 'warning'
            : 'normal';

    const row = {
      site_id: siteId, ts, ...r,
      mains_on: mainsOn, power_source: powerSource, llvd_open: st.llvdOpen, blvd_open: st.blvdOpen,
      source, buffered, pred_backup_h: pred, bms_estimate_h: bms,
      trend_estimate_h: f.discharging ? f.values.trend_estimate_h : null,
      standby_reserve_h: reserve, status,
    };
    this.store.insertReading(row);
    st.lastTs = ts;
    st.lastWall = Date.now();
    st.live = live;
    if (emit) this.emit('reading', row);
    return row;
  }

  /**
   * Learn how this battery compares with its BMS reading, for the standby reserve.
   * Uses the model's view early in each discharge (20-60 min in), where both are
   * stable; near LLVD the BMS error is largest and would bias the factor low.
   */
  learnReserve(st, pred, bms, minutes) {
    if (!(minutes >= 20 && minutes <= 60) || !(bms >= 1) || !Number.isFinite(pred)) return;
    const ratio = Math.min(2, Math.max(0.2, pred / bms));
    st.reserveCorr = 0.7 * st.reserveCorr + 0.3 * ratio;
  }

  openAlert(siteId, st, type, a, ts, emit) {
    const id = this.store.openAlert({ site_id: siteId, type, severity: a.severity, message: a.message, value: a.value, started_at: ts });
    st.open.set(type, { id, message: a.message });
    if (emit) this.emit('alert', { id, site_id: siteId, type, severity: a.severity, message: a.message, started_at: ts, cleared_at: null });
  }

  closeAlert(siteId, st, type, ts, emit) {
    const o = st.open.get(type);
    this.store.clearAlert(o.id, ts);
    st.open.delete(type);
    if (emit) this.emit('alert', { id: o.id, site_id: siteId, type, cleared_at: ts });
  }

  /** Called every few seconds: a live site that has gone quiet gets a LINK_DOWN alert. */
  watchdog(now = Date.now()) {
    const limit = this.settings.link_timeout_seconds * 1000;
    for (const [siteId, st] of this.sites) {
      if (!st.live || st.open.has('LINK_DOWN') || st.lastWall === null) continue;
      if (now - st.lastWall > limit) {
        st.recovered = 0;
        this.openAlert(siteId, st, 'LINK_DOWN', {
          severity: 'warning',
          message: `No data from the site monitor for over ${this.settings.link_timeout_seconds} s`,
        }, st.lastTs, true);
      }
    }
  }

  isStale(siteId, now = Date.now()) {
    const st = this.sites.get(siteId);
    return Boolean(st?.live && st.lastWall && now - st.lastWall > this.settings.link_timeout_seconds * 1000);
  }
}

function num(v) {
  if (v === null || v === undefined || v === '') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}
