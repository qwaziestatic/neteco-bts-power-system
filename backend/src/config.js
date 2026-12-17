import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..', '..');

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 3000),
  // Embedded MQTT broker that the device simulator (and a real ESP32 on the LAN) publishes to
  mqttPort: Number(env.MQTT_PORT ?? 1883),
  // Optional external broker, e.g. mqtt://broker.hivemq.com for the Wokwi ESP32 simulation
  mqttUrl: env.MQTT_URL ?? '',
  topicPrefix: env.TOPIC_PREFIX ?? 'aau-bts',
  dbPath: env.DB_PATH ?? path.join(REPO_ROOT, 'backend', 'data', 'monitor.sqlite'),
  modelPath: env.MODEL_PATH ?? path.join(REPO_ROOT, 'models', 'backup_time_gbm.json'),
  reportPath: env.REPORT_PATH ?? path.join(REPO_ROOT, 'ml', 'reports', 'model_comparison.json'),
  dataDir: env.DATA_DIR ?? path.join(REPO_ROOT, 'data'),
  publicDir: path.join(REPO_ROOT, 'dashboard'),
};

export { SITE_DEFAULTS, SETTING_DEFAULTS } from './defaults.js';

/** True when this module is the script Node was started with (works on Windows paths with spaces). */
export function isMainModule(metaUrl) {
  return Boolean(process.argv[1]) && path.resolve(fileURLToPath(metaUrl)) === path.resolve(process.argv[1]);
}
