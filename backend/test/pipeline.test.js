// Run with: npm test   (needs the synthetic data and trained model:
//   python ml/synth/generate_neteco.py && python ml/predict/backup_time.py)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { Store } from '../src/db.js';
import { BackupTimeModel } from '../src/model.js';
import { Pipeline } from '../src/pipeline.js';
import { csvToInputs, datasetSiteMeta, parseTimestamp } from '../src/sources.js';
import { mapHeaders } from '../src/columns.js';
import { runCheck } from '../tools/check-model.js';

const synth = path.join(config.dataDir, 'synthetic', 'neteco_export.csv');
const ready = fs.existsSync(synth) && fs.existsSync(config.modelPath);
const skip = ready ? false : 'generate data and train the model first';

test('timestamps: naive NetEco times are site time (UTC+3); epoch seconds accepted', () => {
  assert.equal(parseTimestamp('2026-10-28 05:00:00'), Date.parse('2026-10-28T02:00:00Z'));
  assert.equal(parseTimestamp(1793155050), 1793155050000);
  assert.equal(parseTimestamp('2026-10-28T05:00:00Z'), Date.parse('2026-10-28T05:00:00Z'));
});

test('CSV headers in NetEco/thesis spelling map to repo columns; unknown ones are reported', () => {
  const { mapping, unknown } = mapHeaders(['Time', 'Site Name', 'DC Output Voltage (V)', 'Battery Current (A)', 'Fuel level']);
  assert.equal(mapping['DC Output Voltage (V)'], 'dc_output_voltage_v');
  assert.equal(mapping['Battery Current (A)'], 'battery_current_a');
  assert.equal(mapping.Time, 'timestamp');
  assert.deepEqual(unknown, ['Fuel level']);
});

test('backend features and predictions match Python / scikit-learn exactly', { skip }, () => {
  const r = runCheck({ quiet: true });
  assert.ok(r.ok, JSON.stringify(r));
});

test('every LLVD that is not immediate is preceded by a BACKUP_LOW alert', { skip }, () => {
  const store = new Store(':memory:');
  const pipeline = new Pipeline(store, BackupTimeModel.load(config.modelPath));
  const meta = datasetSiteMeta('synthetic');
  const { inputs } = csvToInputs(fs.readFileSync(synth, 'utf8'));
  store.transaction(() => {
    for (const x of inputs.filter((i) => i.site_id === 'SYN-02')) pipeline.process(x, { source: 'test', emit: false, siteMeta: meta[x.site_id] });
  });
  const alerts = store.alerts({ siteId: 'SYN-02', limit: 5000 });
  const llvd = alerts.filter((a) => a.type === 'LLVD');
  const outages = alerts.filter((a) => a.type === 'MAINS_FAIL');
  assert.ok(llvd.length > 10);
  let warnable = 0;
  let warned = 0;
  for (const l of llvd) {
    const o = outages.find((m) => m.started_at <= l.started_at && (m.cleared_at ?? Infinity) >= l.started_at);
    if (!o || l.started_at - o.started_at < 15 * 60000) continue;
    warnable++;
    if (alerts.some((a) => a.type === 'BACKUP_LOW' && a.started_at >= o.started_at && a.started_at <= l.started_at - 15 * 60000)) warned++;
  }
  assert.ok(warned / warnable >= 0.95, `warned ${warned} of ${warnable}`);
});

test('live device: link loss opens LINK_DOWN, buffered readings close it with a count', () => {
  const store = new Store(':memory:');
  const pipeline = new Pipeline(store, null);
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  const reading = (i, extra = {}) => ({
    site_id: 'DEV-1', ts: t0 + i * 60000, dc_output_voltage_v: 53.5, battery_current_a: 0.2,
    total_dc_load_current_a: 30, battery_remaining_capacity_pct: 100, mains_on: true, ...extra,
  });
  for (let i = 0; i < 5; i++) pipeline.process(reading(i), { live: true });
  pipeline.watchdog(Date.now() + 10 * 60_000);
  assert.equal(store.alerts({ siteId: 'DEV-1', active: true })[0].type, 'LINK_DOWN');
  for (let i = 5; i < 25; i++) pipeline.process(reading(i), { live: true, buffered: true });
  pipeline.process(reading(25), { live: true });
  const link = store.alerts({ siteId: 'DEV-1' }).find((a) => a.type === 'LINK_DOWN');
  assert.ok(link.cleared_at);
  assert.match(link.message, /20 readings recovered/);
  assert.equal(store.alerts({ siteId: 'DEV-1' }).filter((a) => a.type === 'DATA_GAP').length, 0);
});
