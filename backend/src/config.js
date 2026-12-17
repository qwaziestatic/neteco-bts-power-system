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

// Defaults for a site the system has not seen before. Editable per site in the admin page.
export const SITE_DEFAULTS = {
  chemistry: 'VRLA',
  rated_capacity_ah: 200,
  bbuv_v: 48.2,
  llvd_v: 46.5,
  blvd_v: 44.5,
};

export const SETTING_DEFAULTS = {
  warn_hours: 1.0,          // raise BACKUP_LOW when predicted backup drops below this
  data_gap_minutes: 15,     // a jump between readings larger than this is logged as a data gap
  link_timeout_seconds: 60, // live device silent for this long (wall clock) -> LINK_DOWN
};
