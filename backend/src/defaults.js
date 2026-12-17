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
