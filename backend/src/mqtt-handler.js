import { parseTimestamp } from './inputs.js';

/**
 * Turns MQTT messages into pipeline readings. Used by the Node backend and by the
 * browser demo, so both treat a device's messages the same way.
 */
export function createTelemetryHandler({ pipeline, prefix }) {
  const metaBySite = new Map();
  const counters = { messages: 0, rejected: 0, external_status: 'off' };

  function handle(topic, payload, via = 'mqtt') {
    const parts = topic.split('/');
    if (parts.length !== 3 || parts[0] !== prefix) return;
    const [, siteId, kind] = parts;
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(siteId)) { counters.rejected++; return; }
    let msg;
    try { msg = JSON.parse(payload.toString()); } catch { counters.rejected++; return; }
    if (kind === 'meta') { metaBySite.set(siteId, sanitiseMeta(msg)); return; }
    if (kind !== 'telemetry') return;
    const ts = msg.ts === undefined ? Date.now() : parseTimestamp(msg.ts);
    if (!Number.isFinite(ts)) { counters.rejected++; return; }
    counters.messages++;
    pipeline.process({ ...msg, site_id: siteId, ts }, {
      source: via, buffered: Boolean(msg.buffered), live: true, siteMeta: metaBySite.get(siteId),
    });
  }

  return { handle, counters };
}

function sanitiseMeta(m) {
  const out = {};
  if (m.chemistry === 'VRLA' || m.chemistry === 'LFP') out.chemistry = m.chemistry;
  for (const k of ['rated_capacity_ah', 'llvd_v', 'blvd_v', 'bbuv_v']) {
    if (Number.isFinite(Number(m[k]))) out[k] = Number(m[k]);
  }
  if (typeof m.name === 'string') out.name = m.name.slice(0, 80);
  return out;
}
