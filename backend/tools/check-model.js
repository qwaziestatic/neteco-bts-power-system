// Checks that the backend computes the same features and predictions as the Python training code.
// Replays data/synthetic/neteco_export.csv through the live feature code, then compares with
// models/js_port_check.json (rows written by ml/predict/backup_time.py with sklearn's predictions).
//
//   node tools/check-model.js [--data ../data/synthetic]

import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { BackupTimeModel } from '../src/model.js';
import { SiteFeatureState } from '../src/features.js';
import { parseCsv, toNumber } from '../src/csv.js';
import { NETECO_COLUMNS } from '../src/columns.js';

const argData = process.argv.indexOf('--data');
const dataDir = argData > 0 ? process.argv[argData + 1] : path.join(config.dataDir, 'synthetic');
const checkPath = path.join(path.dirname(config.modelPath), 'js_port_check.json');

export function runCheck({ quiet = false } = {}) {
  const model = BackupTimeModel.load(config.modelPath);
  if (!model) throw new Error(`No model at ${config.modelPath}. Run: python ml/predict/backup_time.py`);
  const check = JSON.parse(fs.readFileSync(checkPath, 'utf8'));
  const sites = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(dataDir, 'sites.json'), 'utf8'))
    .map((s) => [s.site_id, { chemistry: s.chemistry, rated_capacity_ah: s.capacity_ah, llvd_v: s.llvd_v }]));

  const want = new Map(check.map((r) => [`${r.site_id}|${Date.parse(r.timestamp + 'Z')}`, r]));
  const { records } = parseCsv(fs.readFileSync(path.join(dataDir, 'neteco_export.csv'), 'utf8'));
  records.sort((a, b) => (a.site_id === b.site_id ? (a.timestamp < b.timestamp ? -1 : 1) : (a.site_id < b.site_id ? -1 : 1)));

  const states = {};
  let compared = 0;
  let worstPred = 0;
  let worstLive = 0;
  let worstFeature = { diff: 0 };
  for (const rec of records) {
    const t = Date.parse(rec.timestamp + 'Z');
    const r = Object.fromEntries(NETECO_COLUMNS.map((c) => [c, toNumber(rec[c])]));
    const st = (states[rec.site_id] ??= new SiteFeatureState());
    const { values } = st.update(t, r, sites[rec.site_id], model.spec);
    const ref = want.get(`${rec.site_id}|${t}`);
    if (!ref) continue;
    compared++;
    for (const f of model.features) {
      const a = values[f];
      const b = ref[f] ?? NaN;
      const diff = Number.isNaN(a) && Number.isNaN(b) ? 0 : Math.abs(a - b);
      if (!(diff <= worstFeature.diff)) worstFeature = { diff, f, site: rec.site_id, ts: rec.timestamp, js: a, py: b };
    }
    // Prediction check uses Python's own feature values, so it tests the trees alone
    const x = model.features.map((f) => ref[f] ?? NaN);
    worstPred = Math.max(worstPred, Math.abs(model.raw(x) - ref.sklearn_pred));
    // End to end: features computed here, prediction compared with scikit-learn
    const live = model.raw(model.features.map((f) => values[f]));
    worstLive = Math.max(worstLive, Math.abs(live - ref.sklearn_pred));
  }
  const ok = compared === check.length && worstPred < 1e-6 && worstLive < 1e-6 && worstFeature.diff < 1e-9;
  if (!quiet) {
    console.log(`Compared ${compared} of ${check.length} rows`);
    console.log(`Largest prediction difference vs scikit-learn: ${worstPred.toExponential(2)} h`);
    console.log(`Largest feature difference vs Python: ${worstFeature.diff.toExponential(2)}`,
      worstFeature.diff > 1e-9 ? worstFeature : '');
    console.log(`Largest difference, live features -> prediction vs scikit-learn: ${worstLive.toExponential(2)} h`);
    console.log(ok ? 'PASS' : 'FAIL');
  }
  return { ok, compared, worstPred, worstLive, worstFeature };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = runCheck().ok ? 0 : 1;
}
