// In-memory version of backend/src/db.js for the browser demo: same methods, no SQLite.
import { NETECO_COLUMNS } from '../../backend/src/columns.js';
import { SETTING_DEFAULTS, SITE_DEFAULTS } from '../../backend/src/defaults.js';

const EXTRA = ['mains_on', 'power_source', 'llvd_open', 'blvd_open', 'source', 'buffered',
  'pred_backup_h', 'bms_estimate_h', 'trend_estimate_h', 'standby_reserve_h', 'status'];
const nan2null = (v) => (typeof v === 'number' && Number.isNaN(v) ? null : v);

export class MemoryStore {
  constructor() {
    this.sites = new Map();
    this.rows = new Map();        // site_id -> readings sorted by ts
    this.alertList = [];
    this.nextAlertId = 1;
    this.settingValues = { ...SETTING_DEFAULTS };
  }

  ensureSite(siteId, meta = {}, source = 'unknown') {
    if (this.sites.has(siteId)) return this.sites.get(siteId);
    const s = { ...SITE_DEFAULTS, ...meta };
    const site = {
      site_id: siteId, name: s.name ?? siteId, chemistry: s.chemistry, rated_capacity_ah: s.rated_capacity_ah,
      bbuv_v: s.bbuv_v, llvd_v: s.llvd_v, blvd_v: s.blvd_v, source, created_at: new Date().toISOString(),
    };
    this.sites.set(siteId, site);
    return site;
  }
  getSite(siteId) { return this.sites.get(siteId); }
  listSites() { return [...this.sites.values()].sort((a, b) => a.site_id.localeCompare(b.site_id)); }
  updateSite(siteId, patch) { Object.assign(this.sites.get(siteId), patch); return this.sites.get(siteId); }
  deleteSite(siteId) {
    this.sites.delete(siteId);
    this.rows.delete(siteId);
    this.alertList = this.alertList.filter((a) => a.site_id !== siteId);
  }

  insertReading(row) {
    const r = {};
    for (const c of ['site_id', 'ts', ...NETECO_COLUMNS, ...EXTRA]) {
      const v = row[c];
      r[c] = typeof v === 'boolean' ? (v ? 1 : 0) : nan2null(v ?? null);
    }
    let list = this.rows.get(r.site_id);
    if (!list) this.rows.set(r.site_id, (list = []));
    const last = list.at(-1);
    if (!last || r.ts > last.ts) list.push(r);
    else {
      const i = list.findIndex((x) => x.ts >= r.ts);
      if (list[i].ts === r.ts) list[i] = r; else list.splice(i, 0, r);
    }
  }
  latestReading(siteId) { return this.rows.get(siteId)?.at(-1); }
  readings(siteId, from, to) {
    const list = this.rows.get(siteId) ?? [];
    let lo = 0;
    let hi = list.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].ts < from) lo = m + 1; else hi = m; }
    const out = [];
    for (let i = lo; i < list.length && list[i].ts <= to; i++) out.push(list[i]);
    return out;
  }
  readingStats(siteId) {
    const list = this.rows.get(siteId) ?? [];
    return { n: list.length, first: list[0]?.ts ?? null, last: list.at(-1)?.ts ?? null };
  }

  openAlert(a) {
    const id = this.nextAlertId++;
    this.alertList.push({ id, site_id: a.site_id, type: a.type, severity: a.severity, message: a.message,
      value: nan2null(a.value ?? null), started_at: a.started_at, cleared_at: a.cleared_at ?? null });
    return id;
  }
  findAlert(id) { return this.alertList.find((a) => a.id === id); }
  clearAlert(id, at) { const a = this.findAlert(id); if (a) a.cleared_at = at; }
  updateAlert(id, message, value) { const a = this.findAlert(id); if (a) { a.message = message; a.value = nan2null(value ?? null); } }
  activeAlerts() { return this.alertList.filter((a) => a.cleared_at === null).sort((a, b) => b.started_at - a.started_at); }
  alerts({ siteId, active, limit = 200 } = {}) {
    return this.alertList
      .filter((a) => (!siteId || a.site_id === siteId) && (!active || a.cleared_at === null))
      .sort((a, b) => b.started_at - a.started_at || b.id - a.id)
      .slice(0, Math.min(Number(limit) || 200, 5000))
      .map((a) => ({ ...a }));
  }

  settings() { return { ...this.settingValues }; }
  saveSettings(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (k in SETTING_DEFAULTS && Number.isFinite(Number(v))) this.settingValues[k] = Number(v);
    }
    return this.settings();
  }
  transaction(fn) { return fn(); }
}
