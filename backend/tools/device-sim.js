// Simulated site power monitor. Publishes the same MQTT messages as the ESP32 firmware
// (firmware/site-monitor), so the backend and dashboard can be tested without hardware.
//
// Default scenario (sim time): 20 min normal -> mains fails for 6 h -> the backhaul link
// drops for 150 min in the middle of the outage (readings are buffered on the device and
// sent when it returns) -> mains returns and the battery recharges.
//
//   node tools/device-sim.js [--broker mqtt://localhost:1883] [--site AAU-LAB-01]
//        [--chem VRLA|LFP] [--cap 200] [--soh 0.75] [--load 30]
//        [--step 60]        sim seconds per reading
//        [--rate 2]         readings per real second (so 1 sim hour = 30 s by default)
//        [--outage-at 20] [--outage-min 360] [--link-down-at 150] [--link-down-min 150]
//        [--no-link-drop] [--loop]

import mqtt from 'mqtt';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const flag = (name) => args.includes(`--${name}`);

const cfg = {
  broker: opt('broker', 'mqtt://localhost:1883'),
  prefix: opt('prefix', 'aau-bts'),
  site: opt('site', 'AAU-LAB-01'),
  chem: opt('chem', 'VRLA'),
  cap: Number(opt('cap', 200)),
  soh: Number(opt('soh', 0.75)),
  load: Number(opt('load', 30)),
  llvd: Number(opt('llvd', 46.5)),
  blvd: Number(opt('blvd', 44.5)),
  step: Number(opt('step', 60)),
  rate: Number(opt('rate', 2)),
  outageAt: Number(opt('outage-at', 20)),
  outageMin: Number(opt('outage-min', 360)),
  linkAt: flag('no-link-drop') ? Infinity : Number(opt('link-down-at', 150)),
  linkMin: Number(opt('link-down-min', 150)),
  loop: flag('loop'),
};

// Same battery model as ml/synth/generate_neteco.py
const OCV = {
  VRLA: [[0, 0.05, 0.1, 0.18, 0.25, 0.35, 0.5, 0.7, 0.9, 1], [42, 44.4, 45.3, 46.3, 46.9, 47.6, 48.6, 49.5, 50.4, 51]],
  LFP: [[0, 0.02, 0.05, 0.1, 0.2, 0.5, 0.9, 1], [42, 45, 47.5, 49.6, 51, 51.8, 52.4, 53]],
};
const interp = (x, xs, ys) => {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) {
    if (x <= xs[i]) return ys[i - 1] + ((x - xs[i - 1]) / (xs[i] - xs[i - 1])) * (ys[i] - ys[i - 1]);
  }
  return ys.at(-1);
};
const noise = (sd) => sd * Math.sqrt(-2 * Math.log(Math.random() || 1e-9)) * Math.cos(2 * Math.PI * Math.random());

const capAh = cfg.cap * cfg.soh;
let soc = 1;
let bmsAhOut = 0;      // the monitor's own coulomb counter, against RATED capacity (like a BMS)
let llvd = false;
let blvd = false;
let roomT = 24;
let discharges = 0;
let wasOff = false;
let seq = 0;
let simMin = 0;
const t0 = Date.now();
const buffer = [];

function step() {
  const dtH = cfg.step / 3600;
  const cycleMin = cfg.loop ? simMin % (cfg.outageAt + cfg.outageMin + 300) : simMin;
  const mainsOn = !(cycleMin >= cfg.outageAt && cycleMin < cfg.outageAt + cfg.outageMin);
  const linkUp = !(cycleMin >= cfg.linkAt && cycleMin < cfg.linkAt + cfg.linkMin);
  if (!mainsOn && !wasOff) discharges++;
  wasOff = !mainsOn;

  const base = cfg.load * (1 + noise(0.02));
  let load, battI, busbar;
  if (mainsOn) {
    llvd = blvd = false;
    load = base;
    const charge = soc < 0.999 ? Math.min(0.1 * cfg.cap, 0.25 * capAh * (1 - soc) + 2) : 0.2;
    soc = Math.min(1, soc + (charge * dtH) / capAh);
    bmsAhOut = soc >= 0.999 ? 0 : Math.max(0, bmsAhOut - charge * dtH);
    battI = charge;
    busbar = (soc < 0.999 ? 54.2 : 53.5) + noise(0.05);
  } else {
    load = blvd ? 0.2 : llvd ? base * 0.6 : base;
    soc = Math.max(0, soc - (load * dtH) / capAh);
    bmsAhOut += load * dtH;
    battI = -load;
    busbar = interp(soc, ...OCV[cfg.chem]) + 0.02 * (cfg.load - load) - 0.03 * (1 - cfg.soh) * load + noise(0.04);
    if (busbar <= cfg.llvd) llvd = true;
    if (busbar <= cfg.blvd) blvd = true;
  }
  roomT += ((mainsOn ? 24 : 32) - roomT) * (dtH / 2) + noise(0.1);

  const r = (x, d = 2) => Number(x.toFixed(d));
  const msg = {
    ts: Math.round((t0 + simMin * 60_000) / 1000),
    seq: seq++,
    dc_output_voltage_v: r(busbar),
    battery_voltage_v: r(busbar),
    battery_current_a: r(battI),
    total_dc_load_current_a: r(load),
    total_dc_load_power_kw: r((busbar * load) / 1000, 3),
    battery_remaining_capacity_pct: r(Math.max(0, 100 * (1 - bmsAhOut / cfg.cap)), 1),
    room_temperature_c: r(roomT, 1),
    indoor_humidity_pct: r(45 + noise(1), 1),
    phase_l1_voltage_v: mainsOn ? r(230 + noise(2), 1) : 0,
    battery_discharge_times: discharges,
    mains_on: mainsOn,
    llvd_open: llvd,
    blvd_open: blvd,
  };
  simMin += cfg.step / 60;
  return { msg, linkUp };
}

const client = mqtt.connect(cfg.broker, { reconnectPeriod: 2000 });
const topic = `${cfg.prefix}/${cfg.site}/telemetry`;
client.on('connect', () => {
  console.log(`Connected to ${cfg.broker}; publishing ${topic} (1 sim hour = ${(3600 / cfg.step / cfg.rate).toFixed(0)} s)`);
  client.publish(`${cfg.prefix}/${cfg.site}/meta`, JSON.stringify({
    name: `${cfg.site} (simulated ${cfg.chem} ${cfg.cap} Ah)`, chemistry: cfg.chem,
    rated_capacity_ah: cfg.cap, llvd_v: cfg.llvd, blvd_v: cfg.blvd,
  }), { retain: true });
});
client.on('error', (e) => console.error('MQTT error:', e.message));

let lastLink = true;
const timer = setInterval(() => {
  if (!client.connected) return;
  const { msg, linkUp } = step();
  if (!linkUp) {
    buffer.push(msg);                       // store and forward
    if (lastLink) console.log(`[sim ${(simMin / 60).toFixed(1)} h] link down: buffering readings on the device`);
  } else {
    if (buffer.length) {
      console.log(`[sim ${(simMin / 60).toFixed(1)} h] link restored: sending ${buffer.length} buffered readings`);
      for (const b of buffer.splice(0)) client.publish(topic, JSON.stringify({ ...b, buffered: true }), { qos: 1 });
    }
    client.publish(topic, JSON.stringify(msg), { qos: 1 });
  }
  if (msg.seq % 30 === 0) {
    console.log(`[sim ${(simMin / 60).toFixed(1)} h] mains ${msg.mains_on ? 'on ' : 'OFF'} ` +
      `V=${msg.dc_output_voltage_v} I=${msg.battery_current_a} A BMS=${msg.battery_remaining_capacity_pct}% ` +
      `${msg.blvd_open ? 'BLVD' : msg.llvd_open ? 'LLVD' : ''}`);
  }
  lastLink = linkUp;
  const end = cfg.outageAt + cfg.outageMin + 300;
  if (!cfg.loop && simMin > end) {
    console.log('Scenario finished');
    clearInterval(timer);
    client.end();
  }
}, 1000 / cfg.rate);

process.on('SIGINT', () => { clearInterval(timer); client.end(true, () => process.exit(0)); });
