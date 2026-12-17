import net from 'node:net';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { createTelemetryHandler } from './mqtt-handler.js';

/**
 * Telemetry arrives on  <prefix>/<site_id>/telemetry  as JSON:
 *   { "ts": 1766012345, "seq": 42, "buffered": false,
 *     "dc_output_voltage_v": 52.1, "battery_current_a": -28.4, "total_dc_load_current_a": 28.4,
 *     "battery_remaining_capacity_pct": 81.5, "room_temperature_c": 26.0, "indoor_humidity_pct": 41,
 *     "phase_l1_voltage_v": 231, "mains_on": true, "llvd_open": false, "blvd_open": false }
 * Optional site description (retained) on  <prefix>/<site_id>/meta :
 *   { "chemistry": "VRLA", "rated_capacity_ah": 200, "llvd_v": 46.5, "blvd_v": 44.5 }
 */
export async function startMqtt({ pipeline, port, externalUrl, prefix, log = console.log }) {
  const { handle, counters } = createTelemetryHandler({ pipeline, prefix });
  counters.external_status = externalUrl ? 'connecting' : 'off';

  // Embedded broker: the device simulator and any ESP32 on the same network publish here
  const broker = await Aedes.createBroker();
  broker.on('publish', (packet, client) => {
    if (client) handle(packet.topic, packet.payload, 'mqtt-local');
  });
  const server = net.createServer(broker.handle);
  await new Promise((res, rej) => server.once('error', rej).listen(port, res));
  log(`MQTT broker listening on port ${port}`);

  // External broker: the Wokwi ESP32 simulation publishes to a public broker
  let client = null;
  if (externalUrl) {
    client = mqtt.connect(externalUrl, { reconnectPeriod: 5000, connectTimeout: 10_000 });
    client.on('connect', () => {
      counters.external_status = 'connected';
      client.subscribe([`${prefix}/+/telemetry`, `${prefix}/+/meta`]);
      log(`Subscribed to ${prefix}/+/telemetry on ${externalUrl}`);
    });
    client.on('error', (e) => { counters.external_status = `error: ${e.message}`; });
    client.on('close', () => { if (counters.external_status === 'connected') counters.external_status = 'reconnecting'; });
    client.on('message', (topic, payload) => handle(topic, payload, 'mqtt-external'));
  }

  return {
    counters,
    async close() {
      client?.end(true);
      await new Promise((r) => broker.close(r));
      await new Promise((r) => server.close(r));
    },
  };
}
