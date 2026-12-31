// Guests (the guests design): page-only access for people outside a workspace.
// Everything is behind JOTBURY_GUESTS=1 (default off). With the flag off every guest route is a 404, the
// authorization gate is skipped, and the database closes every guest path too (app.guests_enabled is
// only set to 'on' while the flag is on; see rls.sql block 27).

export function guestsEnabled(): boolean {
  return process.env.JOTBURY_GUESTS === '1';
}

export const DEFAULT_GUEST_CAP = 50;

/** Max guests per workspace (JOTBURY_GUEST_CAP, default 50). Anything that is not a positive integer uses the default. */
export function guestCap(): number {
  const raw = process.env.JOTBURY_GUEST_CAP;
  if (raw === undefined || !/^\d{1,6}$/.test(raw.trim())) return DEFAULT_GUEST_CAP;
  const n = Number(raw.trim());
  return n > 0 ? n : DEFAULT_GUEST_CAP;
}

/** The SQL setting that opens the guest paths for one transaction (set_config(..., true) is transaction-local). */
export const GUESTS_SETTING_SQL = `SELECT set_config('app.guests_enabled', 'on', true), set_config('app.guest_cap', $1, true)`;
