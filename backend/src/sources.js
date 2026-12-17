import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { csvToInputs, parseTimestamp } from './inputs.js';

export { DATA_TZ, csvToInputs, parseTimestamp } from './inputs.js';

/** Datasets available for replay: the synthetic set and any CSV in data/raw/ */
export function listDatasets() {
  const out = [];
  const syn = path.join(config.dataDir, 'synthetic', 'neteco_export.csv');
  if (fs.existsSync(syn)) out.push({ id: 'synthetic', label: 'Synthetic NetEco (6 sites, generated)', file: syn });
  const raw = path.join(config.dataDir, 'raw');
  if (fs.existsSync(raw)) {
    for (const f of fs.readdirSync(raw).filter((n) => n.toLowerCase().endsWith('.csv'))) {
      out.push({ id: `raw/${f}`, label: `NetEco export: ${f}`, file: path.join(raw, f) });
    }
  }
  return out;
}

/** Site metadata for a dataset (synthetic sites.json gives battery type and thresholds). */
export function datasetSiteMeta(datasetId) {
  if (datasetId !== 'synthetic') return {};
  const p = path.join(config.dataDir, 'synthetic', 'sites.json');
  if (!fs.existsSync(p)) return {};
  return Object.fromEntries(JSON.parse(fs.readFileSync(p, 'utf8')).map((s) => [s.site_id, {
    name: `${s.site_id} (${s.chemistry} ${s.capacity_ah} Ah${s.has_dg ? ', generator' : ''})`,
    chemistry: s.chemistry, rated_capacity_ah: s.capacity_ah, llvd_v: s.llvd_v, blvd_v: s.blvd_v,
  }]));
}

/**
 * Replays a NetEco dataset through the pipeline as if it were arriving live,
 * speeded up. Rows before `from` are loaded instantly, so the replay can start
 * just before an interesting outage.
 */
export class Replayer {
  constructor(pipeline) {
    this.pipeline = pipeline;
    this.timer = null;
    this.status = { running: false };
  }

  start({ dataset = 'synthetic', speed = 600, from = null, reset = true } = {}) {
    this.stop();
    const ds = listDatasets().find((d) => d.id === dataset);
    if (!ds) throw new Error(`Unknown dataset ${dataset}`);
    const { inputs } = csvToInputs(fs.readFileSync(ds.file, 'utf8'));
    if (!inputs.length) throw new Error('Dataset is empty');
    const meta = datasetSiteMeta(dataset);
    const siteIds = [...new Set(inputs.map((x) => x.site_id))];
    if (reset) for (const s of siteIds) this.pipeline.resetSite(s);

    const fromTs = from ? parseTimestamp(from) : inputs[0].ts;
    let i = 0;
    const store = this.pipeline.store;
    store.transaction(() => {
      for (; i < inputs.length && inputs[i].ts < fromTs; i++) {
        this.pipeline.process(inputs[i], { source: 'replay', emit: false, siteMeta: meta[inputs[i].site_id] });
      }
    });

    this.status = {
      running: true, dataset, speed, sites: siteIds,
      first: inputs[0].ts, last: inputs.at(-1).ts, clock: fromTs, processed: i, total: inputs.length,
    };
    this.pipeline.emit('snapshot');
    const TICK_MS = 250;
    this.timer = setInterval(() => {
      const st = this.status;
      st.clock += st.speed * TICK_MS;
      store.transaction(() => {
        for (; i < inputs.length && inputs[i].ts <= st.clock; i++) {
          this.pipeline.process(inputs[i], { source: 'replay', siteMeta: meta[inputs[i].site_id] });
        }
      });
      st.processed = i;
      if (i >= inputs.length) this.stop();
      this.pipeline.emit('replay', this.getStatus());
    }, TICK_MS);
    return this.getStatus();
  }

  setSpeed(speed) {
    if (this.status.running && Number(speed) > 0) this.status.speed = Number(speed);
    return this.getStatus();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.status.running) {
      this.status.running = false;
      this.pipeline.emit('replay', this.getStatus());
    }
    return this.getStatus();
  }

  getStatus() { return { ...this.status }; }
}
