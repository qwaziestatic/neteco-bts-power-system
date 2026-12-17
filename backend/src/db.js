import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NETECO_COLUMNS } from './columns.js';
import { SETTING_DEFAULTS, SITE_DEFAULTS } from './defaults.js';

const READING_EXTRA = [
  'mains_on', 'power_source', 'llvd_open', 'blvd_open', 'source', 'buffered',
  'pred_backup_h', 'bms_estimate_h', 'trend_estimate_h', 'standby_reserve_h', 'status',
];

const nan2null = (v) => (typeof v === 'number' && Number.isNaN(v) ? null : v);

export class Store {
  constructor(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.migrate();
    this.prepare();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sites (
        site_id TEXT PRIMARY KEY,
        name TEXT,
        chemistry TEXT NOT NULL,
        rated_capacity_ah REAL NOT NULL,
        bbuv_v REAL NOT NULL,
        llvd_v REAL NOT NULL,
        blvd_v REAL NOT NULL,
        source TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS readings (
        site_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        ${NETECO_COLUMNS.map((c) => `${c} REAL`).join(',\n        ')},
        mains_on INTEGER, power_source TEXT, llvd_open INTEGER, blvd_open INTEGER,
        source TEXT, buffered INTEGER,
        pred_backup_h REAL, bms_estimate_h REAL, trend_estimate_h REAL, standby_reserve_h REAL,
        status TEXT,
        PRIMARY KEY (site_id, ts)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id TEXT NOT NULL,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        value REAL,
        started_at INTEGER NOT NULL,
        cleared_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS alerts_open ON alerts (site_id, type) WHERE cleared_at IS NULL;
      CREATE INDEX IF NOT EXISTS alerts_time ON alerts (started_at);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  prepare() {
    const cols = ['site_id', 'ts', ...NETECO_COLUMNS, ...READING_EXTRA];
    this.readingCols = cols;
    this.q = {
      insertReading: this.db.prepare(
        `INSERT OR REPLACE INTO readings (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`),
      getSite: this.db.prepare('SELECT * FROM sites WHERE site_id = ?'),
      listSites: this.db.prepare('SELECT * FROM sites ORDER BY site_id'),
      insertSite: this.db.prepare(`INSERT INTO sites
        (site_id, name, chemistry, rated_capacity_ah, bbuv_v, llvd_v, blvd_v, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      latest: this.db.prepare('SELECT * FROM readings WHERE site_id = ? ORDER BY ts DESC LIMIT 1'),
      range: this.db.prepare('SELECT * FROM readings WHERE site_id = ? AND ts >= ? AND ts <= ? ORDER BY ts'),
      count: this.db.prepare('SELECT COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last FROM readings WHERE site_id = ?'),
      openAlert: this.db.prepare(`INSERT INTO alerts (site_id, type, severity, message, value, started_at, cleared_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`),
      clearAlert: this.db.prepare('UPDATE alerts SET cleared_at = ? WHERE id = ?'),
      updateAlert: this.db.prepare('UPDATE alerts SET message = ?, value = ? WHERE id = ?'),
      activeAlerts: this.db.prepare('SELECT * FROM alerts WHERE cleared_at IS NULL ORDER BY started_at DESC'),
      getSetting: this.db.prepare('SELECT value FROM settings WHERE key = ?'),
      setSetting: this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)'),
    };
  }

  // ---- sites ----
  ensureSite(siteId, meta = {}, source = 'unknown') {
    const existing = this.q.getSite.get(siteId);
    if (existing) return existing;
    const s = { ...SITE_DEFAULTS, ...meta };
    this.q.insertSite.run(siteId, s.name ?? siteId, s.chemistry, s.rated_capacity_ah, s.bbuv_v,
      s.llvd_v, s.blvd_v, source, new Date().toISOString());
    return this.q.getSite.get(siteId);
  }

  getSite(siteId) { return this.q.getSite.get(siteId); }
  listSites() { return this.q.listSites.all(); }

  updateSite(siteId, patch) {
    const allowed = ['name', 'chemistry', 'rated_capacity_ah', 'bbuv_v', 'llvd_v', 'blvd_v'];
    const keys = Object.keys(patch).filter((k) => allowed.includes(k));
    if (!keys.length) return this.getSite(siteId);
    this.db.prepare(`UPDATE sites SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE site_id = ?`)
      .run(...keys.map((k) => patch[k]), siteId);
    return this.getSite(siteId);
  }

  deleteSite(siteId) {
    for (const t of ['readings', 'alerts', 'sites']) this.db.prepare(`DELETE FROM ${t} WHERE site_id = ?`).run(siteId);
  }

  // ---- readings ----
  insertReading(row) {
    this.q.insertReading.run(...this.readingCols.map((c) => {
      const v = row[c];
      if (typeof v === 'boolean') return v ? 1 : 0;
      return nan2null(v ?? null);
    }));
  }

  latestReading(siteId) { return this.q.latest.get(siteId); }
  readings(siteId, from, to) { return this.q.range.all(siteId, from, to); }
  readingStats(siteId) { return this.q.count.get(siteId); }

  // ---- alerts ----
  openAlert(a) {
    const r = this.q.openAlert.run(a.site_id, a.type, a.severity, a.message, nan2null(a.value ?? null),
      a.started_at, a.cleared_at ?? null);
    return Number(r.lastInsertRowid);
  }
  clearAlert(id, at) { this.q.clearAlert.run(at, id); }
  updateAlert(id, message, value) { this.q.updateAlert.run(message, nan2null(value ?? null), id); }
  activeAlerts() { return this.q.activeAlerts.all(); }

  alerts({ siteId, active, limit = 200 } = {}) {
    const where = [];
    const args = [];
    if (siteId) { where.push('site_id = ?'); args.push(siteId); }
    if (active) where.push('cleared_at IS NULL');
    const sql = `SELECT * FROM alerts ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY started_at DESC, id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, Math.min(Number(limit) || 200, 5000));
  }

  // ---- settings ----
  settings() {
    const out = { ...SETTING_DEFAULTS };
    for (const k of Object.keys(SETTING_DEFAULTS)) {
      const r = this.q.getSetting.get(k);
      if (r) out[k] = JSON.parse(r.value);
    }
    return out;
  }
  saveSettings(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (k in SETTING_DEFAULTS && Number.isFinite(Number(v))) this.q.setSetting.run(k, JSON.stringify(Number(v)));
    }
    return this.settings();
  }

  transaction(fn) {
    this.db.exec('BEGIN');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
}
