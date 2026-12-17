// Load a NetEco CSV export into the database through the full pipeline (features,
// prediction, alerts), without the server running.
//
//   node tools/import-csv.js <file.csv> [--site SITE_ID] [--synthetic-meta] [--reset]
//
// --synthetic-meta  take battery type and thresholds from data/synthetic/sites.json
// --reset           delete existing data for the sites in the file first

import fs from 'node:fs';
import { config } from '../src/config.js';
import { Store } from '../src/db.js';
import { BackupTimeModel } from '../src/model.js';
import { Pipeline } from '../src/pipeline.js';
import { csvToInputs, datasetSiteMeta } from '../src/sources.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--site');
if (!file) {
  console.error('Usage: node tools/import-csv.js <file.csv> [--site SITE_ID] [--synthetic-meta] [--reset]');
  process.exit(2);
}
const siteArg = args.includes('--site') ? args[args.indexOf('--site') + 1] : undefined;

const store = new Store(config.dbPath);
const pipeline = new Pipeline(store, BackupTimeModel.load(config.modelPath));
const { inputs, mapping, unknown, skipped } = csvToInputs(fs.readFileSync(file, 'utf8'), { siteId: siteArg });
const meta = args.includes('--synthetic-meta') ? datasetSiteMeta('synthetic') : {};
const sites = [...new Set(inputs.map((x) => x.site_id))];
if (args.includes('--reset')) for (const s of sites) pipeline.resetSite(s);

const t0 = Date.now();
store.transaction(() => {
  for (const x of inputs) pipeline.process(x, { source: 'import', emit: false, siteMeta: meta[x.site_id] });
});
console.log(`Imported ${inputs.length} readings for ${sites.length} site(s) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
console.log(`Columns used: ${Object.values(mapping).join(', ')}`);
if (unknown.length) console.log(`Columns ignored (not recognised): ${unknown.join(', ')}`);
if (skipped) console.log(`Rows skipped (no timestamp or site): ${skipped}`);
console.log(`Database: ${config.dbPath}`);
