import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config, REPO_ROOT } from './config.js';
import { Store } from './db.js';
import { BackupTimeModel } from './model.js';
import { Pipeline } from './pipeline.js';
import { Replayer, csvToInputs, listDatasets } from './sources.js';
import { startMqtt } from './mqtt.js';

const HOUR = 3_600_000;

export async function createServer(opts = {}) {
  const cfg = { ...config, ...opts };
  const log = opts.quiet ? () => {} : console.log;
  const store = new Store(cfg.dbPath);
  const model = BackupTimeModel.load(cfg.modelPath);
  log(model ? `Model loaded: ${model.trees.length} trees` : 'No trained model found: using BMS estimate only. Run ml/predict/backup_time.py');
  const pipeline = new Pipeline(store, model);
  const replayer = new Replayer(pipeline);
  const mqttSvc = cfg.mqttPort >= 0
    ? await startMqtt({ pipeline, port: cfg.mqttPort, externalUrl: cfg.mqttUrl, prefix: cfg.topicPrefix, log })
    : null;

  // ---------- live updates (Server-Sent Events) ----------
  // Readings are coalesced to the latest per site every 500 ms, so a fast replay
  // does not flood the browser.
  const clients = new Set();
  let pendingReadings = new Map();
  const send = (event, data) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(msg);
  };
  pipeline.on('reading', (row) => pendingReadings.set(row.site_id, row));
  pipeline.on('alert', (a) => send('alert', a));
  pipeline.on('replay', (s) => send('replay', s));
  pipeline.on('snapshot', () => send('snapshot', {}));
  const flush = setInterval(() => {
    if (!pendingReadings.size) return;
    const rows = [...pendingReadings.values()];
    pendingReadings = new Map();
    send('readings', rows.map(clean));
  }, 500);
  const watchdog = setInterval(() => pipeline.watchdog(), 5000);
  const keepalive = setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20_000);

  // ---------- HTTP ----------
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });

  const siteSummary = (s) => {
    const latest = store.latestReading(s.site_id);
    const stats = store.readingStats(s.site_id);
    const alerts = store.alerts({ siteId: s.site_id, active: true });
    return {
      ...s,
      latest: latest ? clean(latest) : null,
      status: pipeline.isStale(s.site_id) ? 'stale' : latest?.status ?? 'no_data',
      readings: stats.n, first_ts: stats.first, last_ts: stats.last,
      active_alerts: alerts.map(cleanAlert),
      model_has_history: model ? model.trainedSites.has(s.site_id) : false,
    };
  };

  app.get('/api/sites', (req, res) => res.json(store.listSites().map(siteSummary)));

  app.get('/api/sites/:id', (req, res) => {
    const s = store.getSite(req.params.id);
    if (!s) return res.status(404).json({ error: 'Unknown site' });
    res.json(siteSummary(s));
  });

  app.put('/api/sites/:id', (req, res) => {
    const s = store.getSite(req.params.id);
    if (!s) return res.status(404).json({ error: 'Unknown site' });
    const b = req.body ?? {};
    const patch = {};
    if (b.name !== undefined) patch.name = String(b.name).slice(0, 80);
    if (b.chemistry !== undefined) {
      if (!['VRLA', 'LFP'].includes(b.chemistry)) return res.status(400).json({ error: 'chemistry must be VRLA or LFP' });
      patch.chemistry = b.chemistry;
    }
    for (const k of ['rated_capacity_ah', 'bbuv_v', 'llvd_v', 'blvd_v']) {
      if (b[k] === undefined) continue;
      const v = Number(b[k]);
      if (!Number.isFinite(v) || v <= 0) return res.status(400).json({ error: `${k} must be a positive number` });
      patch[k] = v;
    }
    const next = { ...s, ...patch };
    if (!(next.blvd_v < next.llvd_v && next.llvd_v < next.bbuv_v)) {
      return res.status(400).json({ error: 'Thresholds must satisfy BLVD < LLVD < BBUV' });
    }
    res.json(siteSummary(store.updateSite(s.site_id, patch)));
  });

  app.delete('/api/sites/:id', (req, res) => {
    pipeline.resetSite(req.params.id);
    res.json({ ok: true });
  });

  // Readings for charts. Window is relative to the site's latest reading (works for replays too).
  app.get('/api/sites/:id/readings', (req, res) => {
    const stats = store.readingStats(req.params.id);
    if (!stats.n) return res.json({ rows: [] });
    const hours = Math.min(Number(req.query.hours) || 24, 24 * 62);
    const to = req.query.to ? Number(req.query.to) : stats.last;
    const rows = store.readings(req.params.id, to - hours * HOUR, to).map(clean);
    res.json({ rows, from: to - hours * HOUR, to });
  });

  app.get('/api/alerts', (req, res) => {
    res.json(store.alerts({ siteId: req.query.site, active: req.query.active === '1', limit: req.query.limit })
      .map(cleanAlert));
  });

  app.get('/api/settings', (req, res) => res.json(store.settings()));
  app.put('/api/settings', (req, res) => {
    const s = store.saveSettings(req.body ?? {});
    pipeline.reloadSettings();
    res.json(s);
  });

  app.get('/api/model', (req, res) => {
    let report = null;
    if (fs.existsSync(cfg.reportPath)) report = JSON.parse(fs.readFileSync(cfg.reportPath, 'utf8'));
    res.json({ model: model?.info() ?? null, report });
  });

  app.get('/api/status', (req, res) => res.json({
    mqtt: mqttSvc ? { port: cfg.mqttPort, external: cfg.mqttUrl || null, ...mqttSvc.counters } : null,
    topic: `${cfg.topicPrefix}/<site_id>/telemetry`,
    replay: replayer.getStatus(),
    datasets: listDatasets().map(({ id, label }) => ({ id, label })),
    model: Boolean(model),
  }));

  app.post('/api/replay/start', (req, res) => {
    try { res.json(replayer.start(req.body ?? {})); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/replay/stop', (req, res) => res.json(replayer.stop()));
  app.post('/api/replay/speed', (req, res) => res.json(replayer.setSpeed(req.body?.speed)));
  app.get('/api/replay', (req, res) => res.json(replayer.getStatus()));

  // NetEco CSV upload: body is the CSV text; ?site=ID if the file has no site column
  app.post('/api/import', express.text({ type: ['text/csv', 'text/plain'], limit: '50mb' }), (req, res) => {
    try {
      const { inputs, mapping, unknown, skipped } = csvToInputs(req.body ?? '', { siteId: req.query.site });
      store.transaction(() => {
        for (const x of inputs) pipeline.process(x, { source: 'import', emit: false });
      });
      pipeline.emit('snapshot');
      res.json({ imported: inputs.length, skipped, mapped_columns: mapping, ignored_columns: unknown });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  app.use('/vendor/chart.umd.min.js', express.static(
    path.join(REPO_ROOT, 'backend', 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js')));
  app.use(express.static(cfg.publicDir));

  const httpServer = await new Promise((resolve) => {
    const s = app.listen(cfg.port, () => resolve(s));
  });
  log(`Dashboard: http://localhost:${httpServer.address().port}`);

  return {
    app, store, pipeline, replayer, httpServer, port: httpServer.address().port,
    async close() {
      replayer.stop();
      clearInterval(flush); clearInterval(watchdog); clearInterval(keepalive);
      for (const res of clients) res.end();
      await mqttSvc?.close();
      await new Promise((r) => httpServer.close(r));
    },
  };
}

// SQLite returns 0/1 for booleans and null for missing values
function clean(row) {
  const out = { ...row };
  for (const k of ['mains_on', 'llvd_open', 'blvd_open', 'buffered']) {
    if (out[k] !== null && out[k] !== undefined) out[k] = Boolean(out[k]);
  }
  for (const [k, v] of Object.entries(out)) if (typeof v === 'number' && Number.isNaN(v)) out[k] = null;
  return out;
}
const cleanAlert = (a) => ({ ...a });

if (import.meta.url === `file://${process.argv[1]}`) {
  const srv = await createServer();
  const shutdown = async () => { await srv.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
