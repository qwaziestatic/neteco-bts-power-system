// Request logic shared by the Express server and the in-browser demo.

/** SQLite returns 0/1 for booleans and null for missing values. */
export function clean(row) {
  const out = { ...row };
  for (const k of ['mains_on', 'llvd_open', 'blvd_open', 'buffered']) {
    if (out[k] !== null && out[k] !== undefined) out[k] = Boolean(out[k]);
  }
  for (const [k, v] of Object.entries(out)) if (typeof v === 'number' && Number.isNaN(v)) out[k] = null;
  return out;
}

export function siteSummary({ store, pipeline, model }, s) {
  const latest = store.latestReading(s.site_id);
  const stats = store.readingStats(s.site_id);
  const alerts = store.alerts({ siteId: s.site_id, active: true });
  return {
    ...s,
    latest: latest ? clean(latest) : null,
    status: pipeline.isStale(s.site_id) ? 'stale' : latest?.status ?? 'no_data',
    readings: stats.n, first_ts: stats.first, last_ts: stats.last,
    active_alerts: alerts.map((a) => ({ ...a })),
    model_has_history: model ? model.trainedSites.has(s.site_id) : false,
  };
}

/** Validates an admin edit of a site. Returns { patch } or { error }. */
export function validateSitePatch(site, body = {}) {
  const patch = {};
  if (body.name !== undefined) patch.name = String(body.name).slice(0, 80);
  if (body.chemistry !== undefined) {
    if (!['VRLA', 'LFP'].includes(body.chemistry)) return { error: 'chemistry must be VRLA or LFP' };
    patch.chemistry = body.chemistry;
  }
  for (const k of ['rated_capacity_ah', 'bbuv_v', 'llvd_v', 'blvd_v']) {
    if (body[k] === undefined) continue;
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v <= 0) return { error: `${k} must be a positive number` };
    patch[k] = v;
  }
  const next = { ...site, ...patch };
  if (!(next.blvd_v < next.llvd_v && next.llvd_v < next.bbuv_v)) {
    return { error: 'Thresholds must satisfy BLVD < LLVD < BBUV' };
  }
  return { patch };
}

const HOUR = 3_600_000;

/** Chart window ending at the site's latest reading (works for replays too). */
export function readingsWindow(store, siteId, query = {}) {
  const stats = store.readingStats(siteId);
  if (!stats.n) return { rows: [] };
  const hours = Math.min(Number(query.hours) || 24, 24 * 62);
  const to = query.to ? Number(query.to) : stats.last;
  return { rows: store.readings(siteId, to - hours * HOUR, to).map(clean), from: to - hours * HOUR, to };
}
