// Builds the static web demo (dashboard + in-browser backend) into demo/dist/.
//
//   cd backend && npm run build-demo
//
// Needs the generated data and trained model (see the main README):
//   data/synthetic/*, models/backup_time_gbm.json, ml/reports/*.json

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const require = createRequire(path.join(root, 'backend', 'package.json'));
const esbuild = require('esbuild');
const dist = path.join(here, 'dist');

// Edit these to change the demo
const SITE_CONFIG = {
  demo: true,
  brokerUrl: 'wss://broker.hivemq.com:8884/mqtt',
  topicPrefix: 'aau-bts',
  wokwiUrl: process.env.WOKWI_URL ?? 'https://wokwi.com/projects/483689001957075969',
  repoUrl: 'https://github.com/qwaziestatic/neteco-bts-power-system',
  replayFrom: '2026-10-28 00:30:00',   // just before SYN-02's long outage
  replaySpeed: 600,                    // 10 minutes of data per second
  sliceFrom: '2026-10-21 00:00:00',    // replay data kept in the demo (keeps the page light)
  sliceTo: '2026-10-31 00:00:00',
};

const need = {
  model: path.join(root, 'models', 'backup_time_gbm.json'),
  export: path.join(root, 'data', 'synthetic', 'neteco_export.csv'),
  sites: path.join(root, 'data', 'synthetic', 'sites.json'),
  report: path.join(root, 'ml', 'reports', 'model_comparison.json'),
  sampling: path.join(root, 'ml', 'reports', 'sampling_study.json'),
};
for (const [k, p] of Object.entries(need)) {
  if (!fs.existsSync(p)) { console.error(`Missing ${k}: ${p}\nGenerate the data and train the model first.`); process.exit(1); }
}

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, 'vendor'), { recursive: true });
fs.mkdirSync(path.join(dist, 'data'), { recursive: true });

// 1. The in-browser backend
const shim = {
  name: 'node-shims',
  setup(b) {
    b.onResolve({ filter: /^node:(events|fs)$/ }, (a) => ({ path: path.join(here, 'shims', `${a.path.slice(5)}.js`) }));
  },
};
await esbuild.build({
  entryPoints: [path.join(here, 'src', 'main.js')],
  bundle: true, format: 'iife', platform: 'browser', target: 'es2022', minify: true,
  outfile: path.join(dist, 'demo.js'), plugins: [shim], logLevel: 'warning',
});

// 2. The dashboard, unchanged, plus the demo scripts before it
for (const f of ['app.js', 'style.css']) fs.copyFileSync(path.join(root, 'dashboard', f), path.join(dist, f));
fs.cpSync(path.join(root, 'dashboard', 'fonts'), path.join(dist, 'fonts'), { recursive: true });
let html = fs.readFileSync(path.join(root, 'dashboard', 'index.html'), 'utf8');
html = html.replace('<script type="module" src="app.js"></script>',
  '<script src="site-config.js"></script>\n  <script src="vendor/mqtt.min.js"></script>\n  <script src="demo.js"></script>\n  <script type="module" src="app.js"></script>');
fs.writeFileSync(path.join(dist, 'index.html'), html);
fs.writeFileSync(path.join(dist, 'site-config.js'), `window.SITE_CONFIG = ${JSON.stringify(SITE_CONFIG, null, 2)};\n`);
const nm = path.join(root, 'backend', 'node_modules');
fs.copyFileSync(path.join(nm, 'chart.js', 'dist', 'chart.umd.min.js'), path.join(dist, 'vendor', 'chart.umd.min.js'));
fs.copyFileSync(path.join(nm, 'mqtt', 'dist', 'mqtt.min.js'), path.join(dist, 'vendor', 'mqtt.min.js'));

// 3. Data: model, results, and a slice of the synthetic export
fs.copyFileSync(need.model, path.join(dist, 'data', 'backup_time_gbm.json'));
fs.copyFileSync(need.report, path.join(dist, 'data', 'model_comparison.json'));
fs.copyFileSync(need.sampling, path.join(dist, 'data', 'sampling_study.json'));
fs.copyFileSync(need.sites, path.join(dist, 'data', 'sites.json'));
const lines = fs.readFileSync(need.export, 'utf8').split('\n');
const header = lines[0];
const tsCol = header.split(',').indexOf('timestamp');
const kept = lines.slice(1).filter((l) => {
  const ts = l.split(',')[tsCol];
  return ts && ts >= SITE_CONFIG.sliceFrom && ts < SITE_CONFIG.sliceTo;
});
fs.writeFileSync(path.join(dist, 'data', 'neteco_demo.csv'), [header, ...kept].join('\n') + '\n');

fs.writeFileSync(path.join(dist, '.nojekyll'), '');
const size = (f) => (fs.statSync(path.join(dist, f)).size / 1024).toFixed(0);
console.log(`Built ${dist}`);
console.log(`  demo.js ${size('demo.js')} KB, model ${size('data/backup_time_gbm.json')} KB, ` +
  `data ${size('data/neteco_demo.csv')} KB (${kept.length} readings)`);
