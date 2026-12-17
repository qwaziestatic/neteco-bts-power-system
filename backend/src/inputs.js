import { parseCsv } from './csv.js';
import { mapHeaders } from './columns.js';

// NetEco timestamps carry no time zone; sites are in Ethiopia (UTC+3)
export const DATA_TZ = (typeof process !== 'undefined' && process.env?.DATA_TZ_OFFSET) || '+03:00';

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
