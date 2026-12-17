import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { parseCsv } from './csv.js';
import { mapHeaders } from './columns.js';

// NetEco timestamps carry no time zone; sites are in Ethiopia (UTC+3)
export const DATA_TZ = process.env.DATA_TZ_OFFSET ?? '+03:00';

export function parseTimestamp(v) {
  if (v === null || v === undefined || v === '') return NaN;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;       // epoch seconds or ms
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseTimestamp(Number(s));
  const iso = s.replace(' ', 'T');
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + DATA_TZ);
}

/** NetEco CSV text -> sorted reading inputs for the pipeline. */
export function csvToInputs(text, { siteId } = {}) {
  const { headers, records } = parseCsv(text);
  const { mapping, unknown } = mapHeaders(headers);
  const cols = Object.values(mapping);
  if (!cols.includes('timestamp')) throw new Error('No timestamp column found');
  if (!cols.includes('site_id') && !siteId) throw new Error('No site column found: give a site id');
  const inputs = [];
  let skipped = 0;
  for (const rec of records) {
    const x = {};
    for (const [h, c] of Object.entries(mapping)) x[c] = rec[h];
    x.site_id = x.site_id || siteId;
    x.ts = parseTimestamp(x.timestamp);
    delete x.timestamp;
    if (!Number.isFinite(x.ts) || !x.site_id) { skipped++; continue; }
    inputs.push(x);
  }
  inputs.sort((a, b) => a.ts - b.ts);
  return { inputs, mapping, unknown, skipped };
}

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
