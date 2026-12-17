// The 14 NetEco measurements, named as in docs/neteco-data-spec.md
export const NETECO_COLUMNS = [
  'phase_l1_voltage_v',
  'phase_l2_voltage_v',
  'phase_l3_voltage_v',
  'room_temperature_c',
  'indoor_humidity_pct',
  'battery_voltage_v',
  'battery_current_a',
  'battery_remaining_capacity_pct',
  'battery_temperature_c',
  'battery_discharge_times',
  'dc_output_voltage_v',
  'total_dc_output_current_a',
  'total_dc_load_current_a',
  'total_dc_load_power_kw',
];

// Header spellings accepted on CSV import, after lower-casing and stripping units and
// punctuation. Real NetEco export headers vary by version and language setting, so
// unknown headers are reported back rather than guessed.
const ALIASES = {
  timestamp: ['timestamp', 'time', 'datetime', 'date time', 'collection time', 'start time'],
  site_id: ['site id', 'site', 'site name', 'ne name', 'ne', 'device name'],
  phase_l1_voltage_v: ['phase l1 voltage', 'phase a voltage', 'l1 voltage', 'ac phase a voltage'],
  phase_l2_voltage_v: ['phase l2 voltage', 'phase b voltage', 'l2 voltage', 'ac phase b voltage'],
  phase_l3_voltage_v: ['phase l3 voltage', 'phase c voltage', 'l3 voltage', 'ac phase c voltage'],
  room_temperature_c: ['room temperature', 'indoor temperature', 'ambient temperature'],
  indoor_humidity_pct: ['indoor humidity', 'humidity', 'room humidity'],
  battery_voltage_v: ['battery voltage'],
  battery_current_a: ['battery current'],
  battery_remaining_capacity_pct: ['battery remaining capacity', 'remaining capacity', 'battery soc', 'soc'],
  battery_temperature_c: ['battery temperature'],
  battery_discharge_times: ['battery discharge times', 'total discharge times', 'discharge times'],
  dc_output_voltage_v: ['dc output voltage', 'busbar voltage', 'dc voltage', 'system voltage'],
  total_dc_output_current_a: ['total dc output current', 'dc output current', 'rectifier output current'],
  total_dc_load_current_a: ['total dc load current', 'dc load current', 'load current'],
  total_dc_load_power_kw: ['total dc load power', 'dc load power', 'load power'],
};

function normalise(header) {
  return header
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')   // drop "(V)", "[%]"
    .replace(/[_\-./]+/g, ' ')
    .replace(/\b(v|a|kw|pct|c)\b\s*$/, ' ') // drop trailing unit words from repo-style names
    .replace(/\s+/g, ' ')
    .trim();
}

/** Map CSV headers to repo column names. Returns { mapping: {header: column}, unknown: [header] } */
export function mapHeaders(headers) {
  const mapping = {};
  const unknown = [];
  for (const h of headers) {
    if (h in ALIASES || NETECO_COLUMNS.includes(h)) { mapping[h] = h; continue; }
    const n = normalise(h);
    const hit = Object.entries(ALIASES).find(([, names]) => names.includes(n));
    if (hit) mapping[h] = hit[0];
    else unknown.push(h);
  }
  return { mapping, unknown };
}
