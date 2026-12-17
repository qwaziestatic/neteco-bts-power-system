// BTS Power Monitor dashboard. Plain JavaScript, no build step.
// All data-derived text goes in through textContent (site names arrive over MQTT).

const TZ = 'Africa/Addis_Ababa';
const view = document.getElementById('view');
const HOUR = 3_600_000;

// ---------------------------------------------------------------- helpers
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body && typeof opts.body === 'string' && !opts.headers
      ? { 'Content-Type': 'application/json' } : opts.headers,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

const fmtTimeF = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const fmtClockF = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const fmtDayF = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' });
const fmtTime = (ms) => (ms ? fmtTimeF.format(ms) : '—');
const fmtNum = (v, d = 1) => (v === null || v === undefined || Number.isNaN(v) ? '—' : Number(v).toFixed(d));
function fmtHours(x) {
  if (x === null || x === undefined || Number.isNaN(x)) return '—';
  if (x >= 12) return '12+ h';
  if (x >= 1) return `${x.toFixed(1)} h`;
  return `${Math.round(x * 60)} min`;
}
function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  const hh = Math.floor(m / 60);
  return hh < 48 ? `${hh} h ${m % 60} min` : `${(hh / 24).toFixed(1)} days`;
}
// datetime-local input value <-> ms, in site time (EAT, UTC+3, no daylight saving)
const toLocalInput = (ms) => new Date(ms + 3 * HOUR).toISOString().slice(0, 16);
const fromLocalInput = (v) => (v ? Date.parse(`${v}:00+03:00`) : null);
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const STATUS = {
  normal: ['Normal', '✓'],
  on_battery: ['On battery', '↓'],
  warning: ['Warning', '!'],
  critical: ['Critical', '!'],
  down: ['Site down', '✕'],
  stale: ['No signal', '?'],
  no_data: ['No data', '–'],
};
const SEVERITY = { info: ['Info', 'i'], warning: ['Warning', '!'], critical: ['Critical', '!'] };
const SOURCE = { mains: 'Mains', generator: 'Generator', battery: 'Battery', none: 'None (BLVD)' };
const ALERT_NAMES = {
  MAINS_FAIL: 'Mains failure', BBUV: 'Busbar under-voltage', BACKUP_LOW: 'Backup running out',
  LLVD: 'LLVD', BLVD: 'BLVD (site down)', LOW_RESERVE: 'Low reserve', DATA_GAP: 'Data gap', LINK_DOWN: 'Link down',
};

const statusChip = (s) => {
  const [label, icon] = STATUS[s] ?? [s, '?'];
  return h('span', { class: `chip st-${s}` }, h('span', { class: 'ic', 'aria-hidden': 'true', text: icon }), label);
};
const sevChip = (s) => {
  const [label, icon] = SEVERITY[s] ?? [s, '?'];
  return h('span', { class: `chip sev-${s}` }, h('span', { class: 'ic', 'aria-hidden': 'true', text: icon }), label);
};
const isSynthetic = (site) => site.site_id.startsWith('SYN-');

/** Backup hours shown for a site: model during an outage, standby reserve otherwise. */
function backupOf(latest) {
  if (!latest) return { hours: null, label: 'Backup time' };
  if (latest.blvd_open) return { hours: 0, label: 'Site down (BLVD)' };
  if (latest.llvd_open) return { hours: 0, label: 'LLVD reached' };
  if (latest.pred_backup_h !== null) return { hours: latest.pred_backup_h, label: 'Battery left before LLVD' };
  return { hours: latest.standby_reserve_h, label: 'Backup if mains fails now' };
}
function severityColor(hours, discharging, warnH) {
  if (hours === null || hours === undefined) return cssVar('--st-stale');
  if (hours < warnH) return cssVar('--st-critical');
  if (hours < 2 * warnH) return cssVar('--st-warning');
  return discharging ? cssVar('--st-battery') : cssVar('--st-normal');
}
const STATE_VAR = { normal: '--st-normal', on_battery: '--st-battery', warning: '--st-warning', critical: '--st-critical', down: '--st-critical' };
const stateColor = (status) => cssVar(STATE_VAR[status] ?? '--st-stale');
const CFG = window.SITE_CONFIG ?? {};

// ---------------------------------------------------------------- charts
let charts = [];
function destroyCharts() { charts.forEach((c) => c.destroy()); charts = []; }

// Reference lines (dashed, named), mains-off bands and the crosshair
const annotPlugin = {
  id: 'annot',
  beforeDatasetsDraw(chart, _args, o) {
    const { ctx, chartArea: a, scales: { x, y } } = chart;
    ctx.save();
    ctx.fillStyle = cssVar('--band');
    for (const [x0, x1] of o.bands ?? []) {
      const p0 = Math.max(a.left, x.getPixelForValue(x0));
      const p1 = Math.min(a.right, x.getPixelForValue(x1));
      if (p1 > p0) ctx.fillRect(p0, a.top, p1 - p0, a.bottom - a.top);
    }
    ctx.strokeStyle = cssVar('--text-2');
    ctx.fillStyle = cssVar('--text-2');
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.font = '11px system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    for (const l of o.lines ?? []) {
      const py = y.getPixelForValue(l.y);
      if (py < a.top || py > a.bottom) continue;
      ctx.beginPath(); ctx.moveTo(a.left, py); ctx.lineTo(a.right, py); ctx.stroke();
      // Named at the left end: the newest data (right) is where the line usually crosses
      const w = ctx.measureText(l.label).width;
      ctx.save();
      ctx.fillStyle = cssVar('--surface-solid');
      ctx.globalAlpha = 0.85;
      ctx.fillRect(a.left + 2, py - 15, w + 6, 13);
      ctx.restore();
      ctx.fillText(l.label, a.left + 5, py - 3);
    }
    ctx.restore();
  },
  afterDatasetsDraw(chart) {
    const active = chart.tooltip?.getActiveElements?.() ?? [];
    if (!active.length) return;
    const { ctx, chartArea: a } = chart;
    const px = active[0].element.x;
    ctx.save();
    ctx.strokeStyle = cssVar('--axis');
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke();
    ctx.restore();
  },
};

/** Tick positions on round hours of site time (EAT = UTC+3). */
function roundTicks(min, max) {
  const steps = [1, 2, 3, 6, 12, 24, 48].map((x) => x * HOUR);
  const step = steps.find((s) => (max - min) / s <= 8) ?? steps.at(-1);
  const off = 3 * HOUR;
  const out = [];
  for (let t = Math.ceil((min + off) / step) * step - off; t <= max; t += step) out.push({ value: t });
  return out;
}

function timeTick(rangeMs) {
  return (v) => (rangeMs <= 36 * HOUR ? fmtClockF.format(v) : `${fmtDayF.format(v)} ${fmtClockF.format(v)}`);
}

function lineChart(canvas, { series, lines = [], bands = [], xMin, xMax, yMin, yMax, unit, ariaLabel }) {
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', ariaLabel);
  const text2 = cssVar('--text-2');
  const chart = new Chart(canvas, {
    type: 'line',
    data: {
      datasets: series.map((s) => ({
        label: s.label, data: s.data, borderColor: s.color, backgroundColor: s.color,
        borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, pointHoverBorderWidth: 2,
        pointHoverBorderColor: cssVar('--surface-solid'), pointStyle: 'circle',
        borderJoinStyle: 'round', borderCapStyle: 'round', spanGaps: false, tension: 0,
      })),
    },
    options: {
      parsing: false, animation: false, responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false, axis: 'x' },
      scales: {
        x: {
          type: 'linear', min: xMin, max: xMax,
          afterBuildTicks: (axis) => { axis.ticks = roundTicks(axis.min, axis.max); },
          grid: { display: false }, border: { color: cssVar('--axis') },
          ticks: { color: text2, callback: timeTick(xMax - xMin), font: { size: 11 }, autoSkip: false, maxRotation: 0 },
        },
        y: {
          min: yMin, max: yMax,
          grid: { color: cssVar('--grid') }, border: { display: false },
          ticks: { color: text2, font: { size: 11 }, callback: (v) => `${v} ${unit}` },
        },
      },
      plugins: {
        legend: { display: false },
        annot: { lines, bands },
        tooltip: {
          backgroundColor: cssVar('--surface-solid'), borderColor: cssVar('--line-strong'), borderWidth: 1,
          titleColor: text2, bodyColor: cssVar('--text'), padding: 10, usePointStyle: true,
          titleFont: { weight: 'normal', size: 12 }, bodyFont: { size: 13 },
          callbacks: {
            title: (items) => (items.length ? fmtTime(items[0].parsed.x) : ''),
            label: (it) => (it.parsed.y === null ? null : `${fmtNum(it.parsed.y, 2)} ${unit}   ${it.dataset.label}`),
            labelPointStyle: () => ({ pointStyle: 'line', rotation: 0 }),
            labelColor: (it) => ({ borderColor: it.dataset.borderColor, backgroundColor: it.dataset.borderColor, borderWidth: 2 }),
          },
        },
      },
    },
    plugins: [annotPlugin],
  });
  charts.push(chart);
  return chart;
}

/** Turns readings into chart points, breaking the line wherever data is missing for > 15 min. */
function toSeries(rows, pick) {
  const out = [];
  let prev = null;
  for (const r of rows) {
    if (prev && r.ts - prev > 15 * 60000) out.push({ x: prev + 60000, y: null });
    const y = pick(r);
    out.push({ x: r.ts, y: y === undefined || Number.isNaN(y) ? null : y });
    prev = r.ts;
  }
  return out;
}
function mainsOffBands(rows) {
  const bands = [];
  let start = null;
  let prev = null;
  for (const r of rows) {
    const gap = prev !== null && r.ts - prev > 15 * 60000;
    if (start !== null && (r.mains_on || gap)) { bands.push([start, gap ? prev : r.ts]); start = null; }
    if (!r.mains_on && start === null) start = r.ts;
    prev = r.ts;
  }
  if (start !== null) bands.push([start, prev]);
  return bands;
}

// ---------------------------------------------------------------- live updates
let refreshTimer = null;
let currentRefresh = null;
function scheduleRefresh(delay = 1000) {
  if (refreshTimer || !currentRefresh) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    try { await currentRefresh?.(); } catch (e) { console.warn(e); }
  }, delay);
}
const listeners = { replay: null };
function connect() {
  const es = new EventSource('/api/stream');
  const dot = document.getElementById('conn-dot');
  const txt = document.getElementById('conn-text');
  es.onopen = () => { dot.classList.add('on'); txt.textContent = 'Live'; };
  es.onerror = () => { dot.classList.remove('on'); txt.textContent = 'Reconnecting…'; };
  es.addEventListener('readings', () => scheduleRefresh(1000));
  es.addEventListener('alert', () => scheduleRefresh(500));
  es.addEventListener('snapshot', () => scheduleRefresh(100));
  es.addEventListener('replay', (e) => listeners.replay?.(JSON.parse(e.data)));
}

// ---------------------------------------------------------------- views
async function viewSites() {
  const [sites, settings] = await Promise.all([api('/api/sites'), api('/api/settings')]);
  const root = h('div');
  const render = (list) => {
    root.replaceChildren();
    root.append(h('h1', { text: 'Sites' }),
      h('p', { class: 'sub', text: 'Live power state of each monitored base station. Times are site time (EAT).' }));
    if (list.some(isSynthetic)) {
      root.append(h('div', { class: 'banner' }, h('span', { class: 'ic', text: '⚠' }), h('div', {},
        h('b', { text: 'Synthetic data. ' }),
        'SYN- sites replay generated NetEco-style data through the full system. They are not real site measurements.')));
    }
    const discharging = list.filter((s) => s.latest?.power_source === 'battery').length;
    const bad = list.filter((s) => ['critical', 'down'].includes(s.status)).length;
    const alertsN = list.reduce((n, s) => n + s.active_alerts.filter((a) => a.severity !== 'info').length, 0);
    root.append(h('div', { class: 'tiles' },
      tile('Sites monitored', list.length, null, 't-normal'),
      tile('On battery now', discharging, 'Mains off, running on batteries', 't-battery'),
      tile('Critical or down', bad, 'Less than the warning time left, or past LLVD', 't-critical'),
      tile('Active warnings', alertsN, 'Warning and critical alerts', 't-warning')));
    if (!list.length) {
      root.append(h('div', { class: 'card empty' },
        h('p', { text: 'No sites yet.' }),
        h('p', {}, 'Start a replay in ', h('a', { href: '#/replay', text: 'Data sources' }),
          ', run the device simulator (', h('code', { text: 'npm run sim' }), '), or connect the ESP32 monitor.')));
      return;
    }
    root.append(h('div', { class: 'grid' }, list.map((s) => siteCard(s, settings.warn_hours))));
  };
  render(sites);
  view.replaceChildren(root);
  currentRefresh = async () => render(await api('/api/sites'));
}

function tile(label, value, note, cls = '') {
  return h('div', { class: `card tile ${cls}` }, h('div', { class: 'label', text: label }),
    h('div', { class: 'value', text: String(value) }), note ? h('div', { class: 'note', text: note }) : null);
}

function siteCard(s, warnH) {
  const L = s.latest;
  const b = backupOf(L);
  const discharging = L?.power_source === 'battery';
  const pct = b.hours === null ? 0 : Math.max(2, Math.min(100, (b.hours / 8) * 100));
  const gauge = severityColor(b.hours, discharging, warnH);
  return h('a', { class: 'card site-card', href: `#/site/${encodeURIComponent(s.site_id)}`, style: `--state:${stateColor(s.status)}` },
    h('div', { class: 'top' },
      h('div', {}, h('div', { class: 'name', text: s.name || s.site_id }),
        h('div', { class: 'meta', text: `${s.site_id} · ${s.chemistry} ${s.rated_capacity_ah} Ah` })),
      statusChip(s.status)),
    h('div', { class: 'kv' },
      kv('Busbar', L ? `${fmtNum(L.dc_output_voltage_v, 2)} V` : '—'),
      kv('Load', L ? `${fmtNum(L.total_dc_load_current_a)} A` : '—'),
      kv('Battery (BMS)', L ? `${fmtNum(L.battery_remaining_capacity_pct, 0)} %` : '—')),
    h('div', { class: 'backup' },
      h('div', { class: 'line' }, h('span', { class: 'muted', text: b.label }), h('b', { text: fmtHours(b.hours) })),
      h('div', { class: 'battery', role: 'img', 'aria-label': `${b.label}: ${fmtHours(b.hours)}` },
        h('span', { style: `width:${pct}%;--state:${gauge}` }))),
    h('div', { class: 'foot' },
      h('span', { text: L ? `${SOURCE[L.power_source] ?? '—'} · ${fmtTime(L.ts)}` : 'No readings' }),
      h('span', { text: s.active_alerts.length ? `${s.active_alerts.length} active alert${s.active_alerts.length > 1 ? 's' : ''}` : '' })));
}
const kv = (k, v) => h('div', {}, h('div', { class: 'k', text: k }), h('div', { class: 'v', text: v }));

// ---------------------------------------------------------------- progress
const REPO = CFG.repoUrl ?? 'https://github.com/qwaziestatic/neteco-bts-power-system';
const gh = (p) => `${REPO}/${p.endsWith('/') ? 'tree' : 'blob'}/main/${p.replace(/\/$/, '')}`;
const ext = (href, text) => h('a', { href, target: '_blank', rel: 'noopener', text });

async function viewProgress() {
  const [{ report, sampling }, status, sites] = await Promise.all([api('/api/model'), api('/api/status'), api('/api/sites')]);
  const wokwi = status.wokwi_url || CFG.wokwiUrl || '';
  const liveCount = (list) => list.filter((s) => (s.latest?.source ?? '').startsWith('mqtt') && s.status !== 'stale').length;
  const liveText = h('span', { text: '' });
  const setLive = (list) => {
    const n = liveCount(list);
    liveText.textContent = n ? `${n} live monitor${n > 1 ? 's' : ''} connected right now.` : 'No live monitor connected right now.';
  };
  setLive(sites);

  const node = (title, what, state, label) => h('div', { class: 'node' },
    h('b', { text: title }), h('span', { text: what }), h('em', { class: `state ${state}`, style: 'font-style:normal', text: label }));
  const proj = report?.results?.find((r) => r.key === 'gbm');
  const bms = report?.results?.find((r) => r.key === 'bms');

  const root = h('div', {},
    h('section', { class: 'pg-hero' },
      h('h1', { text: 'Predicting when a base station’s battery will run out, before the site goes down' }),
      h('p', { class: 'lead', text:
        'When mains power fails, a BTS runs on its batteries until the rectifier controller disconnects the load (LLVD, then BLVD) and the site goes off air. ' +
        'This system reads the site’s power data, predicts the hours left before LLVD, and warns the operator in time to send a generator or a technician.' }),
      h('p', { class: 'who', text: 'B.Sc. thesis, School of Electrical and Computer Engineering, Addis Ababa University. Dagim Tsegaye and Essay Workineh. Advisor: Dr. Dereje H. Woldegebreal. Progress as of 18 December 2026.' })),

    h('div', { class: 'path', role: 'list', 'aria-label': 'System parts and their status' },
      node('Site power monitor', 'ESP32 reads busbar voltage, currents, mains, temperature', 'sim', 'Running in simulation'),
      node('MQTT link', 'Live readings; kept on the device while the network is down', 'built', 'Built'),
      node('Backend', 'Stores readings, runs the model, raises alerts', 'built', 'Built'),
      node('Prediction model', 'Hours left before LLVD, against two baselines', 'built', 'Built, synthetic data'),
      node('Dashboard', 'Live sites, charts, alerts, results: this site', 'built', 'Built')),

    h('div', { class: 'try' },
      h('div', { class: 'card' },
        h('h2', { text: 'Watch an outage, replayed' }),
        h('p', { text: 'Six sites of synthetic NetEco-style data are replaying right now, at 10 minutes of data per second. At SYN-02, mains fails at 02:30 on 28 October; the model raises its warning about an hour before LLVD.' }),
        h('div', { class: 'row' },
          h('a', { class: 'btn primary', href: '#/site/SYN-02', text: 'Open SYN-02' }),
          h('a', { class: 'btn', href: '#/sites', text: 'All sites' }))),
      h('div', { class: 'card' },
        h('h2', { text: 'Run the hardware yourself' }),
        h('ol', {},
          h('li', {}, 'Open the ESP32 site monitor in the Wokwi simulator and press ▶.'),
          h('li', {}, 'Wait for its screen to show readings (about 30 seconds).'),
          h('li', {}, 'Open Sites here: the monitor appears as a live site.'),
          h('li', {}, 'In Wokwi, click the Mains switch, then turn the busbar voltage knob down. The alerts appear here.')),
        h('p', { class: 'muted' }, liveText),
        h('div', { class: 'row' },
          wokwi ? h('a', { class: 'btn primary', href: wokwi, target: '_blank', rel: 'noopener', text: 'Open in Wokwi' })
            : h('a', { class: 'btn primary', href: gh('firmware/site-monitor/'), target: '_blank', rel: 'noopener', text: 'Firmware and Wokwi setup' }),
          h('a', { class: 'btn', href: gh('docs/hardware-design.md'), target: '_blank', rel: 'noopener', text: 'Hardware design' })))),

    wokwi ? h('section', { class: 'pg-section' },
      h('h2', { text: 'The site monitor, running in Wokwi' }),
      h('p', { class: 'muted', style: 'margin-top:-6px', text: 'Press ▶ on the simulator below. In about 30 seconds the monitor appears under Sites as a live site. Click its Mains switch, or turn the busbar voltage knob down, and watch the alerts.' }),
      h('div', { class: 'card wokwi-frame' },
        h('iframe', { src: wokwi, title: 'ESP32 site power monitor in the Wokwi simulator', loading: 'lazy', allow: 'fullscreen' })),
      h('p', { class: 'muted', style: 'font-size:13.5px' }, 'If the simulator does not show here, ', ext(wokwi, 'open it in Wokwi'), ' and keep this page open in another tab.'))
      : null,

    h('section', { class: 'pg-section' },
      h('h2', { text: 'Results so far' }),
      h('div', { class: 'banner' }, h('span', { class: 'ic', text: '⚠' }), h('div', {},
        h('b', { text: 'Synthetic data. ' }), 'These numbers show the method and the pipeline work end to end. They are not real-site performance; that needs NetEco exports.')),
      proj ? h('div', { class: 'tiles' },
        tile('Mean error, hours left', fmtHours(proj.mae_h), `BMS reading alone: ${fmtHours(bms.mae_h)}`, 't-normal'),
        tile('LLVD warned 15+ min ahead', `${proj.warned_15_min_ahead_pct}%`, `median ${proj.median_lead_min} min ahead; BMS: ${bms.warned_15_min_ahead_pct}%`, 't-battery'),
        tile('False alarms', `${proj.false_alarm_pct}%`, 'warnings with over 2 h really left', 't-warning'),
        tile('On a site with no history', `${report.unseen_site_mean_mae_h.gbm.toFixed(2)} h`, `mean error; BMS reading: ${report.unseen_site_mean_mae_h.bms.toFixed(2)} h`, 't-critical'))
        : h('p', { class: 'muted', text: 'Model report not available.' }),
      h('p', {}, h('a', { href: '#/models', text: 'All results, both tests and the method' }))),

    h('section', { class: 'pg-section' },
      h('h2', { text: 'Questions from the 4 November feedback' }),
      h('div', { class: 'qa' },
        h('div', { class: 'card' },
          h('p', { class: 'q', text: 'Would the hardware just provide an 18th input?' }),
          h('p', { text: 'No. The monitor measures the same quantities NetEco reports, with the same field names, on purpose. What it changes is how the data arrives:' }),
          h('ul', { class: 'steps' },
            h('li', { text: 'Live, so warnings come while the outage is happening. NetEco exports are pulled afterwards and hold about a month.' }),
            h('li', { text: 'Without gaps: readings are kept on the device while the network is down and sent when it returns.' }),
            h('li', { text: 'Independent of NetEco access, and with a local alarm when the site’s own network is down.' }),
            h('li', { text: 'Our own discharge data, from the 48 V bench prototype, which addresses the data bottleneck.' }))),
        h('div', { class: 'card' },
          h('p', { class: 'q', text: '“Continuous vs discrete” needs a scientific explanation.' }),
          h('p', { text: 'All monitoring is sampled. The question is whether the interval is short compared with how fast the battery changes; a discharge to LLVD takes hours. We measured it: the same data at every 5, 10, 15 and 30 minutes, the model retrained on each, tested on the same unseen days.' }),
          samplingTable(sampling),
          h('p', { class: 'muted', style: 'margin-top:10px', text: 'NetEco’s 5-minute interval is already fine enough to predict LLVD; accuracy only starts to drop at 30 minutes. A faster interval matters for spotting the moment mains fails, which the monitor reports within seconds.' })),
        h('div', { class: 'card' },
          h('p', { class: 'q', text: '“Your own model” means training an established algorithm on your own data.' }),
          h('p', { text: 'The model is gradient boosting, trained on our data and tested against two baselines (the battery’s own reading, and extending the voltage trend). An LSTM, as used by Sofia Ahmed, will be compared with it once real NetEco data is in.' })))),

    h('section', { class: 'pg-section' },
      h('h2', { text: 'What is built' }),
      h('div', { class: 'card' }, h('div', { class: 'table-scroll', style: 'max-height:none' }, h('table', { class: 'done' },
        h('thead', {}, h('tr', {}, ['Part', 'What it does', 'Where to look'].map((t) => h('th', { text: t })))),
        h('tbody', {}, [
          ['NetEco data specification', 'The 14 measurements, 5-minute sampling, LLVD/BLVD thresholds and known data gaps, taken from the three M.Sc. theses', ext(gh('docs/neteco-data-spec.md'), 'Data spec')],
          ['Synthetic data generator', 'Six sites with VRLA and LFP batteries, ageing, outages, generators and export gaps, for development before real data', ext(gh('ml/synth/generate_neteco.py'), 'Generator')],
          ['Prediction model', 'Hours left before LLVD, tested on unseen days and on unseen sites', h('a', { href: '#/models', text: 'Models page' })],
          ['Backend', 'MQTT, replay and CSV import; live prediction; eight alert types', ext(gh('backend/'), 'Backend code')],
          ['Dashboard', 'This site: sites, charts against thresholds, alerts, results, settings', h('a', { href: '#/sites', text: 'Sites' })],
          ['Site power monitor', 'ESP32 firmware and Wokwi circuit: readings over MQTT, store-and-forward, local alarm', ext(gh('firmware/site-monitor/'), 'Firmware')],
          ['Hardware design', 'Sensing circuit (INA228, isolation, protection), parts list, bench prototype plan, safety', ext(gh('docs/hardware-design.md'), 'Design document')],
        ].map(([a, b, c]) => h('tr', {}, h('td', { text: a }), h('td', { text: b }), h('td', {}, c)))))))),

    h('div', { class: 'two pg-section' },
      h('section', { class: 'card' },
        h('h2', { text: 'Next steps' }),
        h('ol', { class: 'steps' },
          h('li', { text: 'Retrain and re-test on real NetEco exports.' }),
          h('li', { text: 'Compare an LSTM with the current model on the real data.' }),
          h('li', { text: 'Build the bench prototype: a 48 V battery string, INA228 sensing, real discharges measured by the monitor.' }),
          h('li', { text: 'Use the bench data to test sampling intervals below 5 minutes.' }),
          h('li', { text: 'Trial one monitor at a real site, with the operator’s permission, beside NetEco.' }))),
      h('section', { class: 'card' },
        h('h2', { text: 'Timeline' }),
        h('ol', { class: 'timeline' },
          ...[
            ['24–25 Oct 2026', 'Topic agreed: machine-learning prediction and alerts for BTS power, using NetEco data'],
            ['3 Nov', 'Evaluation: hardware, circuit design and our own prediction model requested'],
            ['4 Nov', 'Advisor guidance on the hardware, continuous vs discrete data, and “own model”'],
            ['17 Dec', 'Second semester: a hardware component is required'],
            ['18 Dec', 'System running end to end: model, backend, dashboard and ESP32 simulation'],
          ].map(([t, e]) => h('li', {}, h('time', { text: t }), e))))),

    h('p', { class: 'muted' }, 'Source code, data specification and documents: ', ext(REPO, REPO.replace('https://', ''))));

  view.replaceChildren(root);
  currentRefresh = async () => setLive(await api('/api/sites'));
}

// ---------------------------------------------------------------- site detail
let detailHours = 24;
async function viewSite(siteId) {
  const root = h('div');
  view.replaceChildren(root);
  let showTable = false;

  const render = async () => {
    const [s, settings] = await Promise.all([api(`/api/sites/${encodeURIComponent(siteId)}`), api('/api/settings')]);
    const { rows, from, to } = await api(`/api/sites/${encodeURIComponent(siteId)}/readings?hours=${detailHours}`);
    const alerts = await api(`/api/alerts?site=${encodeURIComponent(siteId)}&limit=50`);
    destroyCharts();
    root.replaceChildren();
    const L = s.latest;
    const b = backupOf(L);

    root.append(h('p', { style: 'margin:0 0 8px' }, h('a', { href: '#/sites', text: '← All sites' })));
    root.append(h('div', { class: 'row', style: 'margin-bottom:4px' }, h('h1', { text: s.name || s.site_id }), statusChip(s.status)));
    root.append(h('p', { class: 'sub', text:
      `${s.site_id} · ${s.chemistry} battery, ${s.rated_capacity_ah} Ah rated · BBUV ${s.bbuv_v} V, LLVD ${s.llvd_v} V, BLVD ${s.blvd_v} V · ` +
      `source: ${L?.source ?? '—'} · ${s.model_has_history ? 'the model has outage history for this site' : 'new site: the model has no history here (see the unseen-site test in Models)'}` }));
    if (isSynthetic(s)) {
      root.append(h('div', { class: 'banner' }, h('span', { class: 'ic', text: '⚠' }),
        h('div', {}, h('b', { text: 'Synthetic data. ' }), 'Generated NetEco-style data, replayed through the system.')));
    }
    root.append(h('div', { class: 'tiles' },
      tile('Busbar voltage', L ? `${fmtNum(L.dc_output_voltage_v, 2)} V` : '—'),
      tile('Load current', L ? `${fmtNum(L.total_dc_load_current_a)} A` : '—'),
      tile('Battery (BMS reading)', L ? `${fmtNum(L.battery_remaining_capacity_pct, 0)} %` : '—'),
      tile(b.label, fmtHours(b.hours), L?.blvd_open || L?.llvd_open ? 'Voltage below threshold'
        : L?.pred_backup_h !== null && L?.pred_backup_h !== undefined ? 'Model prediction'
          : L?.standby_reserve_h !== null && L?.standby_reserve_h !== undefined ? 'BMS reading × learned battery factor' : ''),
      tile('Power source', L ? SOURCE[L.power_source] ?? '—' : '—', L ? fmtTime(L.ts) : '')));

    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Time range' },
      [[6, '6 h'], [24, '24 h'], [72, '3 days'], [168, '7 days']].map(([hrs, label]) =>
        h('button', { class: hrs === detailHours ? 'on' : '', text: label, 'aria-pressed': String(hrs === detailHours),
          onclick: () => { detailHours = hrs; render(); } })));
    const tableBtn = h('button', { class: 'linkbtn', text: showTable ? 'Hide table' : 'Show as table',
      onclick: () => { showTable = !showTable; render(); } });
    root.append(h('div', { class: 'row section' }, seg,
      h('span', { class: 'muted', text: `Up to the latest reading, ${fmtTime(to)}` }), h('span', { class: 'spacer' }), tableBtn));

    if (!rows.length) {
      root.append(h('div', { class: 'card empty', text: 'No readings in this range.' }));
    } else {
      const bands = mainsOffBands(rows);
      // Chart 1: busbar voltage with the site's thresholds
      const c1 = h('canvas');
      root.append(h('div', { class: 'card section' },
        h('div', { class: 'chart-head' }, h('h2', { text: 'Busbar voltage' }),
          h('div', { class: 'legend' },
            h('span', {}, h('i', { class: 'key-line', style: `background:${cssVar('--series-1')}` }), 'Busbar voltage'),
            h('span', {}, h('i', { class: 'key-band' }), 'Mains off'),
            h('span', {}, h('i', { class: 'key-dash' }), 'Site thresholds'))),
        h('div', { class: 'chart-box' }, c1)));
      const vs = rows.map((r) => r.dc_output_voltage_v).filter((v) => v !== null);
      lineChart(c1, {
        series: [{ label: 'Busbar voltage', color: cssVar('--series-1'), data: toSeries(rows, (r) => r.dc_output_voltage_v) }],
        lines: [{ y: s.bbuv_v, label: `BBUV ${s.bbuv_v} V` }, { y: s.llvd_v, label: `LLVD ${s.llvd_v} V` }, { y: s.blvd_v, label: `BLVD ${s.blvd_v} V` }],
        bands, xMin: from, xMax: to, unit: 'V',
        yMin: Math.floor(Math.min(s.blvd_v - 1, ...vs)), yMax: Math.ceil(Math.max(55, ...vs)),
        ariaLabel: `Busbar voltage over the last ${detailHours} hours, with BBUV, LLVD and BLVD thresholds. Use the table for values.`,
      });

      // Chart 2: backup time, system estimate vs the BMS-only estimate
      const c2 = h('canvas');
      root.append(h('div', { class: 'card section' },
        h('div', { class: 'chart-head' }, h('h2', { text: 'Backup time until LLVD' }),
          h('div', { class: 'legend' },
            h('span', {}, h('i', { class: 'key-line', style: `background:${cssVar('--series-1')}` }), 'This system (model during outages, reserve on mains)'),
            h('span', {}, h('i', { class: 'key-line', style: `background:${cssVar('--series-2')}` }), 'BMS reading only (during outages)'),
            h('span', {}, h('i', { class: 'key-band' }), 'Mains off'))),
        h('div', { class: 'chart-box short' }, c2)));
      const sys = (r) => (r.blvd_open || r.llvd_open ? 0 : r.pred_backup_h ?? r.standby_reserve_h);
      const ys = rows.map(sys).filter((v) => v !== null && v !== undefined);
      lineChart(c2, {
        series: [
          { label: 'This system', color: cssVar('--series-1'), data: toSeries(rows, sys) },
          { label: 'BMS reading only', color: cssVar('--series-2'), data: toSeries(rows, (r) => (r.power_source === 'battery' && !r.llvd_open ? r.bms_estimate_h : null)) },
        ],
        lines: [{ y: settings.warn_hours, label: `Warning ${fmtHours(settings.warn_hours)}` }],
        bands, xMin: from, xMax: to, unit: 'h', yMin: 0, yMax: Math.min(12, Math.max(4, Math.ceil(Math.max(0, ...ys)))),
        ariaLabel: 'Predicted battery backup time in hours, from this system and from the BMS reading alone. Use the table for values.',
      });

      if (showTable) root.append(readingsTable(rows));
    }

    root.append(h('div', { class: 'card section' }, h('h2', { text: 'Alerts at this site' }),
      alerts.length ? alertsTable(alerts, false) : h('p', { class: 'muted', text: 'No alerts.' })));
  };
  await render();
  currentRefresh = render;
}

function readingsTable(rows) {
  const recent = rows.slice(-300).reverse();
  return h('div', { class: 'card section' },
    h('h2', { text: `Readings (latest ${recent.length})` }),
    h('div', { class: 'table-scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Time', 'Power source', 'Busbar (V)', 'Load (A)', 'BMS (%)', 'This system (h)', 'BMS only (h)', 'Status']
        .map((c, i) => h('th', { class: i >= 2 && i <= 6 ? 'num' : '', text: c })))),
      h('tbody', {}, recent.map((r) => h('tr', {},
        h('td', { text: fmtTime(r.ts) }), h('td', { text: SOURCE[r.power_source] ?? '—' }),
        h('td', { class: 'num', text: fmtNum(r.dc_output_voltage_v, 2) }),
        h('td', { class: 'num', text: fmtNum(r.total_dc_load_current_a) }),
        h('td', { class: 'num', text: fmtNum(r.battery_remaining_capacity_pct, 0) }),
        h('td', { class: 'num', text: fmtNum(r.blvd_open || r.llvd_open ? 0 : r.pred_backup_h ?? r.standby_reserve_h, 2) }),
        h('td', { class: 'num', text: r.power_source === 'battery' ? fmtNum(r.bms_estimate_h, 2) : '—' }),
        h('td', { text: (STATUS[r.status] ?? [r.status ?? '—'])[0] })))))));
}

function alertsTable(alerts, withSite = true) {
  return h('div', { class: 'table-scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, ['Severity', withSite && 'Site', 'Alert', 'Details', 'Started', 'Ended', 'Duration']
      .filter(Boolean).map((c) => h('th', { text: c })))),
    h('tbody', {}, alerts.map((a) => h('tr', {},
      h('td', {}, sevChip(a.severity)),
      withSite ? h('td', {}, h('a', { href: `#/site/${encodeURIComponent(a.site_id)}`, text: a.site_id })) : null,
      h('td', { text: ALERT_NAMES[a.type] ?? a.type }),
      h('td', { text: a.message }),
      h('td', { text: fmtTime(a.started_at) }),
      h('td', { text: a.cleared_at ? fmtTime(a.cleared_at) : 'Active' }),
      h('td', { text: a.cleared_at ? fmtDuration(a.cleared_at - a.started_at) : '' }))))));
}

// ---------------------------------------------------------------- alerts
let alertFilter = { active: true, site: '' };
async function viewAlerts() {
  const root = h('div');
  view.replaceChildren(root);
  const render = async () => {
    const [alerts, sites] = await Promise.all([
      api(`/api/alerts?limit=500${alertFilter.active ? '&active=1' : ''}${alertFilter.site ? `&site=${encodeURIComponent(alertFilter.site)}` : ''}`),
      api('/api/sites'),
    ]);
    root.replaceChildren(
      h('h1', { text: 'Alerts' }),
      h('p', { class: 'sub', text: 'BACKUP_LOW is raised by the prediction model before LLVD; LOW_RESERVE warns while mains is still on that the battery could not cover an outage.' }),
      h('div', { class: 'row section' },
        h('div', { class: 'seg' },
          h('button', { class: alertFilter.active ? 'on' : '', text: 'Active', onclick: () => { alertFilter.active = true; render(); } }),
          h('button', { class: alertFilter.active ? '' : 'on', text: 'History', onclick: () => { alertFilter.active = false; render(); } })),
        h('select', { 'aria-label': 'Site', onchange: (e) => { alertFilter.site = e.target.value; render(); } },
          h('option', { value: '', text: 'All sites' }),
          sites.map((s) => h('option', { value: s.site_id, text: s.site_id, selected: s.site_id === alertFilter.site })))),
      h('div', { class: 'card' }, alerts.length ? alertsTable(alerts) : h('p', { class: 'muted', text: 'No alerts.' })));
  };
  await render();
  currentRefresh = render;
}

// ---------------------------------------------------------------- data sources
async function viewReplay() {
  const status = await api('/api/status');
  const root = h('div');
  view.replaceChildren(root);

  const dsSel = h('select', { id: 'ds' }, status.datasets.map((d) => h('option', { value: d.id, text: d.label })));
  const speedSel = h('select', { id: 'speed' },
    [[60, '1 min of data per second'], [600, '10 min per second'], [3600, '1 hour per second'], [21600, '6 hours per second']]
      .map(([v, l]) => h('option', { value: v, text: l, selected: v === 600 })));
  const fromIn = h('input', { type: 'datetime-local', id: 'from' });
  const reset = h('input', { type: 'checkbox', checked: true, id: 'reset' });
  const msg = h('div', { class: 'msg' });
  const prog = h('span', { style: 'width:0%' });
  const progText = h('div', { class: 'muted', style: 'font-size:13px' });
  const startBtn = h('button', { class: 'btn primary', text: 'Start replay' });
  const stopBtn = h('button', { class: 'btn', text: 'Stop' });

  const showStatus = (st) => {
    if (!st || st.total === undefined) { progText.textContent = 'Not running.'; return; }
    prog.style.width = `${(100 * st.processed / st.total).toFixed(1)}%`;
    progText.textContent = `${st.running ? 'Running' : 'Stopped'} · data clock ${fmtTime(Math.min(st.clock, st.last))} · ` +
      `${st.processed.toLocaleString()} of ${st.total.toLocaleString()} readings · data from ${fmtTime(st.first)} to ${fmtTime(st.last)}`;
    startBtn.disabled = st.running;
    stopBtn.disabled = !st.running;
    if (!fromIn.value && st.first) fromIn.value = toLocalInput(st.first);
  };
  listeners.replay = showStatus;

  startBtn.onclick = async () => {
    msg.className = 'msg'; msg.textContent = 'Starting…';
    try {
      const st = await api('/api/replay/start', { method: 'POST', body: JSON.stringify({
        dataset: dsSel.value, speed: Number(speedSel.value), from: fromLocalInput(fromIn.value), reset: reset.checked }) });
      msg.className = 'msg ok'; msg.textContent = 'Replay running. Open Sites to watch it.';
      showStatus(st);
    } catch (e) { msg.className = 'msg err'; msg.textContent = e.message; }
  };
  stopBtn.onclick = async () => showStatus(await api('/api/replay/stop', { method: 'POST', body: '{}' }));
  speedSel.onchange = async () => showStatus(await api('/api/replay/speed', { method: 'POST', body: JSON.stringify({ speed: Number(speedSel.value) }) }));

  // CSV import
  const fileIn = h('input', { type: 'file', accept: '.csv,text/csv' });
  const siteIn = h('input', { type: 'text', placeholder: 'only if the file has no site column' });
  const impMsg = h('div', { class: 'msg' });
  const impBtn = h('button', { class: 'btn', text: 'Import' });
  impBtn.onclick = async () => {
    const f = fileIn.files?.[0];
    if (!f) { impMsg.className = 'msg err'; impMsg.textContent = 'Choose a CSV file first.'; return; }
    impMsg.className = 'msg'; impMsg.textContent = 'Importing…';
    try {
      const r = await api(`/api/import${siteIn.value ? `?site=${encodeURIComponent(siteIn.value)}` : ''}`,
        { method: 'POST', body: await f.text(), headers: { 'Content-Type': 'text/csv' } });
      impMsg.className = 'msg ok';
      impMsg.textContent = `Imported ${r.imported.toLocaleString()} readings. Columns used: ${Object.values(r.mapped_columns).length}.` +
        (r.ignored_columns.length ? ` Not recognised: ${r.ignored_columns.join(', ')}.` : '');
    } catch (e) { impMsg.className = 'msg err'; impMsg.textContent = e.message; }
  };

  const mq = status.mqtt;
  root.append(
    h('h1', { text: 'Data sources' }),
    h('p', { class: 'sub', text: 'Readings reach the system three ways: live from site monitors over MQTT, replayed NetEco exports, and one-off CSV imports. All three go through the same prediction and alert pipeline.' }),
    h('div', { class: 'two' },
      h('div', { class: 'card section' },
        h('h2', { text: 'Replay a NetEco dataset' }),
        h('p', { class: 'muted', text: 'Plays an export back as if it were arriving live, speeded up. Data before the start time is loaded instantly.' }),
        h('div', { class: 'form-row' },
          h('label', { class: 'field' }, 'Dataset', dsSel),
          h('label', { class: 'field' }, 'Speed', speedSel),
          h('label', { class: 'field' }, 'Start at (EAT)', fromIn)),
        h('label', { class: 'row', style: 'margin-top:12px;font-size:13px' }, reset, 'Clear earlier data for these sites first'),
        h('div', { class: 'row', style: 'margin-top:14px' }, startBtn, stopBtn, msg),
        h('div', { class: 'bar' }, prog), progText),
      mqttCard(status)),
    h('div', { class: 'card section' },
      h('h2', { text: 'Import a NetEco export (CSV)' }),
      h('p', { class: 'muted', text: 'Column names are matched to the 14 NetEco measurements (see docs/neteco-data-spec.md). Columns that are not recognised are listed, not guessed.' }),
      h('div', { class: 'form-row' }, h('label', { class: 'field' }, 'File', fileIn), h('label', { class: 'field' }, 'Site id', siteIn), impBtn),
      impMsg));
  showStatus(status.replay);
  currentRefresh = null;
}

function mqttCard(status) {
  const mq = status.mqtt;
  const card = h('div', { class: 'card section' }, h('h2', { text: 'Live site monitors (MQTT)' }));
  if (!mq) return card.appendChild(h('p', { class: 'muted', text: 'MQTT is disabled.' })), card;
  card.append(h('p', {}, 'Topic: ', h('code', { text: status.topic })));
  if (status.demo) {
    card.append(
      h('p', {}, 'This page connects straight to the public broker ', h('code', { text: mq.external }),
        `: ${mq.external_status}. ${mq.messages} readings received from devices so far.`),
      h('p', { class: 'muted' }, 'Any ESP32 monitor publishing to that broker appears under Sites within seconds. ',
        status.wokwi_url ? h('a', { href: status.wokwi_url, target: '_blank', rel: 'noopener', text: 'Open the ESP32 simulation in Wokwi' })
          : h('a', { href: `${CFG.repoUrl}/tree/main/firmware/site-monitor`, target: '_blank', rel: 'noopener', text: 'Firmware and Wokwi setup' }),
        '.'));
  } else {
    card.append(
      h('p', {}, 'Built-in broker: port ', h('code', { text: String(mq.port) }), `. ${mq.messages} messages received, ${mq.rejected} rejected.`),
      h('p', {}, 'External broker (for the Wokwi ESP32): ', h('code', { text: mq.external || 'not set (MQTT_URL)' }),
        mq.external ? `, ${mq.external_status}` : ''),
      h('p', { class: 'muted' }, 'Device simulator: ', h('code', { text: 'cd backend && npm run sim' })));
  }
  return card;
}

/** The sampling-interval study as a table (answers "continuous vs discrete"). */
function samplingTable(sampling) {
  if (!sampling) return h('p', { class: 'muted', text: 'Sampling study not available.' });
  return h('div', { class: 'table-scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, ['Sampling interval', 'Mean error', 'Within 30 min', 'LLVD warned 15+ min ahead', 'Median warning lead']
      .map((t, i) => h('th', { class: i ? 'num' : '', text: t })))),
    h('tbody', {}, sampling.results.map((r) => h('tr', { class: r.interval_min === 5 ? 'best' : '' },
      h('td', { text: `${r.interval_min} min${r.interval_min === 5 ? ' (NetEco)' : ''}` }),
      h('td', { class: 'num', text: fmtHours(r.mae_h) }),
      h('td', { class: 'num', text: `${r.within_30_min_pct}%` }),
      h('td', { class: 'num', text: `${r.warned_15_min_ahead_pct}%` }),
      h('td', { class: 'num', text: `${r.median_lead_min} min` }))))));
}

// ---------------------------------------------------------------- models
async function viewModels() {
  const { model, report, sampling } = await api('/api/model');
  const root = h('div');
  view.replaceChildren(root);
  root.append(h('h1', { text: 'Prediction models' }));
  if (!report) {
    root.append(h('div', { class: 'card empty' }, 'No model report yet. Run ', h('code', { text: 'python ml/predict/backup_time.py' })));
    currentRefresh = null;
    return;
  }
  root.append(h('p', { class: 'sub', text: `Question: ${report.target}. Three ways of answering it, tested on data the model never saw.` }));
  if (report.synthetic_data) root.append(h('div', { class: 'banner' }, h('span', { class: 'ic', text: '⚠' }), h('div', {}, h('b', { text: 'Synthetic data. ' }), report.note)));

  const proj = report.results.find((r) => r.key === 'gbm');
  root.append(h('div', { class: 'tiles' },
    tile('Model mean error', `${(proj.mae_h * 60).toFixed(0)} min`, 'Later-days test'),
    tile('Within 30 minutes', `${proj.within_30_min_pct}%`, 'of predictions'),
    tile('LLVD warned 15+ min ahead', `${proj.warned_15_min_ahead_pct}%`, `of ${proj.llvd_events - proj.llvd_within_15_min_of_outage_start} warnable events`),
    tile('False alarms', `${proj.false_alarm_pct}%`, `warnings with > ${2 * report.warning_threshold_h} h really left`)));

  // Mean error by method: horizontal bars, the project's model highlighted
  const c = h('canvas');
  root.append(h('div', { class: 'card section' },
    h('div', { class: 'chart-head' }, h('h2', { text: 'Mean error, later-days test' }),
      h('span', { class: 'muted', text: `Trained up to ${fmtTime(Date.parse(report.split.train_until + '+03:00'))}, tested on the ${report.split.test_rows.toLocaleString()} outage readings after` })),
    h('div', { class: 'chart-box', style: 'height:170px' }, c)));
  const labels = report.results.map((r) => r.model);
  const vals = report.results.map((r) => r.mae_h);
  const colors = report.results.map((r) => (r.key === 'gbm' ? cssVar('--series-1') : cssVar('--neutral')));
  const endLabels = {
    id: 'endLabels',
    afterDatasetsDraw(chart) {
      const { ctx } = chart;
      ctx.save();
      ctx.fillStyle = cssVar('--text');
      ctx.font = '600 12px system-ui, -apple-system, "Segoe UI", sans-serif';
      ctx.textBaseline = 'middle';
      chart.getDatasetMeta(0).data.forEach((bar, i) => ctx.fillText(`${fmtHours(vals[i])}`, bar.x + 6, bar.y));
      ctx.restore();
    },
  };
  c.setAttribute('role', 'img');
  c.setAttribute('aria-label', `Mean error by method: ${labels.map((l, i) => `${l} ${fmtHours(vals[i])}`).join('; ')}`);
  charts.push(new Chart(c, {
    type: 'bar',
    data: { labels, datasets: [{ data: vals, backgroundColor: colors, barThickness: 20, borderRadius: { topRight: 4, bottomRight: 4 }, borderSkipped: 'start' }] },
    options: {
      indexAxis: 'y', animation: false, responsive: true, maintainAspectRatio: false,
      layout: { padding: { right: 60 } },
      scales: {
        x: { beginAtZero: true, grid: { color: cssVar('--grid') }, border: { display: false },
          ticks: { color: cssVar('--text-2'), callback: (v) => `${v} h` } },
        y: { grid: { display: false }, border: { color: cssVar('--axis') }, ticks: { color: cssVar('--text') } },
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: cssVar('--surface-solid'), borderColor: cssVar('--line-strong'), borderWidth: 1,
          titleColor: cssVar('--text-2'), bodyColor: cssVar('--text'), displayColors: false,
          callbacks: { label: (it) => `${fmtHours(it.parsed.x)} mean error` },
        },
      },
    },
    plugins: [endLabels],
  }));

  root.append(h('div', { class: 'card section' },
    h('h2', { text: 'All measures, later-days test' }),
    h('div', { class: 'table-scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Method', 'Mean error', 'RMSE', 'Within 30 min', 'False alarms', 'LLVD warned 15+ min ahead', 'Median warning lead']
        .map((t, i) => h('th', { class: i ? 'num' : '', text: t })))),
      h('tbody', {}, report.results.map((r) => h('tr', { class: r.key === 'gbm' ? 'best' : '' },
        h('td', { text: r.model }),
        h('td', { class: 'num', text: fmtHours(r.mae_h) }), h('td', { class: 'num', text: fmtHours(r.rmse_h) }),
        h('td', { class: 'num', text: `${r.within_30_min_pct}%` }), h('td', { class: 'num', text: `${r.false_alarm_pct}%` }),
        h('td', { class: 'num', text: `${r.warned_15_min_ahead_pct}%` }),
        h('td', { class: 'num', text: r.median_lead_min === null ? '—' : `${r.median_lead_min} min` })))))),
    h('p', { class: 'muted', style: 'font-size:13px;margin:10px 0 0', text:
      `${proj.llvd_within_15_min_of_outage_start} LLVD events happened within 15 minutes of the outage starting (battery not yet recharged). ` +
      'No in-outage prediction can warn 15 minutes ahead of those; the LOW_RESERVE alert, raised while mains is still on, covers them.' })));

  const loso = report.unseen_site_test;
  const m = report.unseen_site_mean_mae_h;
  root.append(h('div', { class: 'card section' },
    h('h2', { text: 'Unseen-site test: trained on five sites, tested on the sixth' }),
    h('p', { class: 'muted', style: 'margin-top:-6px', text: 'The harder test: a site the model knows nothing about. Mean error in hours; the best in each row is in bold.' }),
    h('table', {},
      h('thead', {}, h('tr', {}, ['Held-out site', 'BMS reading', 'Voltage trend', 'This project\'s model'].map((t, i) => h('th', { class: i ? 'num' : '', text: t })))),
      h('tbody', {},
        loso.map((r) => {
          const best = Math.min(r.mae_h.bms, r.mae_h.trend, r.mae_h.gbm);
          return h('tr', {}, h('td', { text: r.held_out_site }),
            ['bms', 'trend', 'gbm'].map((k) => h('td', { class: 'num', style: r.mae_h[k] === best ? 'font-weight:600' : '', text: r.mae_h[k].toFixed(2) })));
        }),
        h('tr', { class: 'best' }, h('td', { text: 'Mean of six sites' }),
          ['bms', 'trend', 'gbm'].map((k) => h('td', { class: 'num', text: m[k].toFixed(2) }))))),
    h('p', { class: 'muted', style: 'font-size:13px;margin:10px 0 0', text:
      'Reading: on a brand-new site the model beats the BMS where batteries are aged, but not where they are healthy. ' +
      'Learning each site\'s history (the later-days test) is what brings the error down, so the system keeps learning per site.' })));

  root.append(h('div', { class: 'card section' },
    h('h2', { text: 'Does the sampling interval matter?' }),
    h('p', { class: 'muted', style: 'margin-top:-6px', text: 'The same data kept at every 5, 10, 15 and 30 minutes, the model retrained on each, tested on the same unseen days.' }),
    samplingTable(sampling),
    h('p', { class: 'muted', style: 'font-size:13.5px;margin:10px 0 0', text:
      'Accuracy barely changes between 5 and 15 minutes. NetEco\'s 5-minute interval is already fine enough to predict LLVD; the site monitor\'s value is live, gap-free data.' })));

  root.append(h('div', { class: 'card section' },
    h('h2', { text: 'Model inputs' }),
    h('p', { class: 'muted', text: `Gradient boosting, ${model?.trees ?? '?'} trees, trained in Python (scikit-learn) and run live in the backend. Inputs, all from NetEco fields or site settings:` }),
    h('p', { class: 'mono', text: report.features.join(' · ') })));
  currentRefresh = null;
}

// ---------------------------------------------------------------- admin
async function viewAdmin() {
  const root = h('div');
  view.replaceChildren(root);
  const render = async () => {
    const [settings, sites] = await Promise.all([api('/api/settings'), api('/api/sites')]);
    const sMsg = h('span', { class: 'msg' });
    const inputs = {
      warn_hours: h('input', { type: 'number', step: '0.25', min: '0.25', value: settings.warn_hours }),
      data_gap_minutes: h('input', { type: 'number', step: '5', min: '5', value: settings.data_gap_minutes }),
      link_timeout_seconds: h('input', { type: 'number', step: '5', min: '5', value: settings.link_timeout_seconds }),
    };
    const save = h('button', { class: 'btn primary', text: 'Save settings', onclick: async () => {
      try {
        await api('/api/settings', { method: 'PUT', body: JSON.stringify(Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, Number(el.value)]))) });
        sMsg.className = 'msg ok'; sMsg.textContent = 'Saved.';
      } catch (e) { sMsg.className = 'msg err'; sMsg.textContent = e.message; }
    } });
    root.replaceChildren(
      h('h1', { text: 'Admin' }),
      h('p', { class: 'sub', text: 'Alert settings and each site\'s battery and voltage thresholds. Thresholds are per-site settings on the rectifier controller; enter the values configured at the site.' }),
      h('div', { class: 'card section' }, h('h2', { text: 'Alert settings' }),
        h('div', { class: 'form-row' },
          h('label', { class: 'field' }, 'Warn when backup is below (h)', inputs.warn_hours),
          h('label', { class: 'field' }, 'Log a data gap after (min)', inputs.data_gap_minutes),
          h('label', { class: 'field' }, 'Live link timeout (s)', inputs.link_timeout_seconds),
          save, sMsg)),
      h('div', { class: 'card section' }, h('h2', { text: 'Sites' }),
        sites.length ? h('div', { class: 'table-scroll', style: 'max-height:none' }, h('table', { class: 'form-table' },
          h('thead', {}, h('tr', {}, ['Site', 'Name', 'Battery', 'Rated (Ah)', 'BBUV (V)', 'LLVD (V)', 'BLVD (V)', ''].map((t) => h('th', { text: t })))),
          h('tbody', {}, sites.map(siteRow)))) : h('p', { class: 'muted', text: 'No sites yet.' })));
  };
  const siteRow = (s) => {
    const f = {
      name: h('input', { type: 'text', value: s.name ?? '', style: 'width:100%;min-width:160px' }),
      chemistry: h('select', {}, ['VRLA', 'LFP'].map((c) => h('option', { value: c, text: c, selected: c === s.chemistry }))),
      rated_capacity_ah: h('input', { type: 'number', step: '10', value: s.rated_capacity_ah }),
      bbuv_v: h('input', { type: 'number', step: '0.1', value: s.bbuv_v }),
      llvd_v: h('input', { type: 'number', step: '0.1', value: s.llvd_v }),
      blvd_v: h('input', { type: 'number', step: '0.1', value: s.blvd_v }),
    };
    const msg = h('div', { class: 'msg' });
    const del = h('button', { class: 'btn danger', text: 'Delete data' });
    del.onclick = async () => {
      if (del.dataset.armed) { await api(`/api/sites/${encodeURIComponent(s.site_id)}`, { method: 'DELETE' }); render(); return; }
      del.dataset.armed = '1'; del.textContent = 'Click again to delete';
      setTimeout(() => { delete del.dataset.armed; del.textContent = 'Delete data'; }, 4000);
    };
    return h('tr', {},
      h('td', { class: 'mono', text: s.site_id }), h('td', {}, f.name), h('td', {}, f.chemistry),
      h('td', {}, f.rated_capacity_ah), h('td', {}, f.bbuv_v), h('td', {}, f.llvd_v), h('td', {}, f.blvd_v),
      h('td', {}, h('div', { class: 'row', style: 'flex-wrap:nowrap' },
        h('button', { class: 'btn', text: 'Save', onclick: async () => {
          try {
            await api(`/api/sites/${encodeURIComponent(s.site_id)}`, { method: 'PUT', body: JSON.stringify({
              name: f.name.value, chemistry: f.chemistry.value, rated_capacity_ah: Number(f.rated_capacity_ah.value),
              bbuv_v: Number(f.bbuv_v.value), llvd_v: Number(f.llvd_v.value), blvd_v: Number(f.blvd_v.value) }) });
            msg.className = 'msg ok'; msg.textContent = 'Saved';
          } catch (e) { msg.className = 'msg err'; msg.textContent = e.message; }
        } }), del), msg));
  };
  await render();
  currentRefresh = null;
}

// ---------------------------------------------------------------- router
async function route() {
  destroyCharts();
  currentRefresh = null;
  listeners.replay = null;
  const path = location.hash.replace(/^#/, '') || '/';
  let [, section, arg] = path.split('/');
  if (!section) section = CFG.demo ? 'progress' : 'sites';
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active',
    a.dataset.nav === (section === 'site' ? 'sites' : section)));
  window.scrollTo(0, 0);
  try {
    if (section === 'sites') await viewSites();
    else if (section === 'progress') await viewProgress();
    else if (section === 'site') await viewSite(decodeURIComponent(arg));
    else if (section === 'alerts') await viewAlerts();
    else if (section === 'replay') await viewReplay();
    else if (section === 'models') await viewModels();
    else if (section === 'admin') await viewAdmin();
    else view.replaceChildren(h('div', { class: 'card empty', text: 'Page not found.' }));
  } catch (e) {
    view.replaceChildren(h('div', { class: 'card empty' }, h('p', { text: 'Could not load this page.' }), h('p', { class: 'muted', text: e.message })));
  }
}
window.addEventListener('hashchange', route);
connect();
route();
