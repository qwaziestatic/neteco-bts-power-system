// Browser demo: runs the backend's pipeline, model and alert logic inside the page.
//
// - Replays a slice of the synthetic NetEco data, starting automatically.
// - Connects to the public MQTT broker over a secure WebSocket, so an ESP32 running
//   in Wokwi (publishing to the same broker) shows up live.
// - Answers the dashboard's /api/... calls and its live-update stream, so the
//   dashboard code is identical to the one the Node server serves.

import { MemoryStore } from './memory-store.js';
import { Pipeline } from '../../backend/src/pipeline.js';
import { BackupTimeModel } from '../../backend/src/model.js';
import { csvToInputs, parseTimestamp } from '../../backend/src/inputs.js';
import { createTelemetryHandler } from '../../backend/src/mqtt-handler.js';
import { clean, siteSummary, validateSitePatch, readingsWindow } from '../../backend/src/api-core.js';

const CFG = window.SITE_CONFIG ?? {};
const PREFIX = CFG.topicPrefix ?? 'aau-bts';
const dataUrl = (f) => new URL(`data/${f}`, document.baseURI).href;

const state = {};
const streams = new Set();
const broadcast = (event, data) => { for (const s of streams) s._emit(event, data); };

// ---------------------------------------------------------------- start-up
const ready = (async () => {
  const getJson = async (f) => { const r = await fetch(dataUrl(f)); return r.ok ? r.json() : null; };
  const [spec, report, sampling, sites, csv] = await Promise.all([
    getJson('backup_time_gbm.json'), getJson('model_comparison.json'), getJson('sampling_study.json'),
    getJson('sites.json'), fetch(dataUrl('neteco_demo.csv')).then((r) => r.text()),
  ]);
  const model = new BackupTimeModel(spec);
  const store = new MemoryStore();
  const pipeline = new Pipeline(store, model);
  const siteMeta = Object.fromEntries((sites ?? []).map((s) => [s.site_id, {
    name: `${s.site_id} (${s.chemistry} ${s.capacity_ah} Ah${s.has_dg ? ', generator' : ''})`,
    chemistry: s.chemistry, rated_capacity_ah: s.capacity_ah, llvd_v: s.llvd_v, blvd_v: s.blvd_v,
  }]));
  const { inputs } = csvToInputs(csv);
  Object.assign(state, { model, store, pipeline, report, sampling, siteMeta, inputs });

  // Live updates, coalesced like the server does
  let pending = new Map();
  pipeline.on('reading', (row) => pending.set(row.site_id, row));
  pipeline.on('alert', (a) => broadcast('alert', a));
  pipeline.on('replay', (s) => broadcast('replay', s));
  pipeline.on('snapshot', () => broadcast('snapshot', {}));
  setInterval(() => {
    if (!pending.size) return;
    const rows = [...pending.values()].map(clean);
    pending = new Map();
    broadcast('readings', rows);
  }, 500);
  setInterval(() => pipeline.watchdog(), 5000);

  state.replayer = new BrowserReplayer(pipeline, inputs, siteMeta);
  state.replayer.start({ speed: CFG.replaySpeed ?? 600, from: CFG.replayFrom ?? null });
  state.mqtt = connectBroker(pipeline);
})();

// ---------------------------------------------------------------- replay
class BrowserReplayer {
  constructor(pipeline, inputs, meta) {
    Object.assign(this, { pipeline, inputs, meta, timer: null, status: { running: false } });
  }

  start({ speed = 600, from = null, reset = true } = {}) {
    this.stop();
    const { pipeline, inputs, meta } = this;
    const sites = [...new Set(inputs.map((x) => x.site_id))];
    if (reset) for (const s of sites) pipeline.resetSite(s);
    const fromTs = from ? parseTimestamp(from) : inputs[0].ts;
    let i = 0;
    for (; i < inputs.length && inputs[i].ts < fromTs; i++) {
      pipeline.process(inputs[i], { source: 'replay', emit: false, siteMeta: meta[inputs[i].site_id] });
    }
    this.status = { running: true, dataset: 'synthetic', speed, sites, first: inputs[0].ts,
      last: inputs.at(-1).ts, clock: fromTs, processed: i, total: inputs.length };
    pipeline.emit('snapshot');
    this.timer = setInterval(() => {
      const st = this.status;
      st.clock += st.speed * 250;
      for (; i < inputs.length && inputs[i].ts <= st.clock; i++) {
        pipeline.process(inputs[i], { source: 'replay', siteMeta: meta[inputs[i].site_id] });
      }
      st.processed = i;
      if (i >= inputs.length) this.stop();
      pipeline.emit('replay', this.getStatus());
    }, 250);
    return this.getStatus();
  }
  setSpeed(speed) { if (this.status.running && Number(speed) > 0) this.status.speed = Number(speed); return this.getStatus(); }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.status.running) { this.status.running = false; this.pipeline.emit('replay', this.getStatus()); }
    return this.getStatus();
  }
  getStatus() { return { ...this.status }; }
}

// ---------------------------------------------------------------- live MQTT
function connectBroker(pipeline) {
  const { handle, counters } = createTelemetryHandler({ pipeline, prefix: PREFIX });
  const live = { counters, client: null, handle };
  if (!CFG.brokerUrl || !window.mqtt) { counters.external_status = 'off'; return live; }
  counters.external_status = 'connecting';
  try {
    const client = window.mqtt.connect(CFG.brokerUrl, {
      clientId: `aau-bts-dashboard-${Math.random().toString(16).slice(2, 10)}`,
      reconnectPeriod: 5000, connectTimeout: 10_000, clean: true,
    });
    client.on('connect', () => {
      counters.external_status = 'connected';
      client.subscribe([`${PREFIX}/+/telemetry`, `${PREFIX}/+/meta`]);
    });
    client.on('reconnect', () => { counters.external_status = 'reconnecting'; });
    client.on('error', (e) => { counters.external_status = `error: ${e.message}`; });
    client.on('message', (topic, payload) => {
      const text = typeof payload === 'string' ? payload : new TextDecoder().decode(payload);
      handle(topic, text, 'mqtt-live');
    });
    live.client = client;
  } catch (e) {
    counters.external_status = `error: ${e.message}`;
  }
  return live;
}

// ---------------------------------------------------------------- API routes
function route(method, url, body) {
  const { store, pipeline, model, replayer, report, sampling } = state;
  const u = new URL(url, location.href);
  const parts = u.pathname.replace(/^.*?\/api\//, '').split('/').map(decodeURIComponent);
  const q = Object.fromEntries(u.searchParams);
  const ctx = { store, pipeline, model };
  const ok = (json) => ({ status: 200, json });
  const bad = (status, error) => ({ status, json: { error } });

  if (parts[0] === 'sites') {
    if (parts.length === 1) return ok(store.listSites().map((s) => siteSummary(ctx, s)));
    const s = store.getSite(parts[1]);
    if (parts[2] === 'readings') return ok(readingsWindow(store, parts[1], q));
    if (method === 'DELETE') { pipeline.resetSite(parts[1]); return ok({ ok: true }); }
    if (!s) return bad(404, 'Unknown site');
    if (method === 'PUT') {
      const { patch, error } = validateSitePatch(s, body ?? {});
      if (error) return bad(400, error);
      return ok(siteSummary(ctx, store.updateSite(s.site_id, patch)));
    }
    return ok(siteSummary(ctx, s));
  }
  if (parts[0] === 'alerts') return ok(store.alerts({ siteId: q.site, active: q.active === '1', limit: q.limit }));
  if (parts[0] === 'settings') {
    if (method === 'PUT') { const s = store.saveSettings(body ?? {}); pipeline.reloadSettings(); return ok(s); }
    return ok(store.settings());
  }
  if (parts[0] === 'model') return ok({ model: model.info(), report, sampling });
  if (parts[0] === 'status') {
    return ok({
      demo: true,
      mqtt: { port: null, external: CFG.brokerUrl ?? null, ...state.mqtt.counters },
      topic: `${PREFIX}/<site_id>/telemetry`,
      replay: replayer.getStatus(),
      datasets: [{ id: 'synthetic', label: 'Synthetic NetEco (6 sites, 21–30 Oct)' }],
      model: true,
      wokwi_url: CFG.wokwiUrl ?? '',
    });
  }
  if (parts[0] === 'replay') {
    if (parts[1] === 'start') return ok(replayer.start(body ?? {}));
    if (parts[1] === 'stop') return ok(replayer.stop());
    if (parts[1] === 'speed') return ok(replayer.setSpeed(body?.speed));
    return ok(replayer.getStatus());
  }
  if (parts[0] === 'import') {
    try {
      const { inputs, mapping, unknown, skipped } = csvToInputs(body ?? '', { siteId: q.site });
      for (const x of inputs) pipeline.process(x, { source: 'import', emit: false });
      pipeline.emit('snapshot');
      return ok({ imported: inputs.length, skipped, mapped_columns: mapping, ignored_columns: unknown });
    } catch (e) { return bad(400, e.message); }
  }
  return bad(404, 'Not found');
}

// ---------------------------------------------------------------- fetch / EventSource shims
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  if (!url.startsWith('/api/')) return realFetch(input, init);
  await ready;
  const method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  if (typeof body === 'string' && !(init.headers?.['Content-Type'] ?? '').includes('csv')) {
    try { body = JSON.parse(body); } catch { /* plain text */ }
  }
  const { status, json } = route(method, url, body);
  return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
};

class DemoEventSource {
  constructor() {
    this.listeners = {};
    this.onopen = null;
    this.onerror = null;
    streams.add(this);
    ready.then(() => this.onopen?.());
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn); }
  close() { streams.delete(this); }
  _emit(type, data) { for (const fn of this.listeners[type] ?? []) fn({ data: JSON.stringify(data) }); }
}
const RealEventSource = window.EventSource;
window.EventSource = function EventSource(url, opts) {
  return String(url).startsWith('/api/') ? new DemoEventSource(url) : new RealEventSource(url, opts);
};

// For testing: feed a message as if it came from the broker
window.__demo = {
  ready,
  inject: async (topic, obj) => { await ready; state.mqtt.handle(topic, JSON.stringify(obj), 'mqtt-live'); },
};
