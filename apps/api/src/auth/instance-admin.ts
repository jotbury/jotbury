/**
 * Returns true if the given email is configured in JOTBURY_INSTANCE_ADMINS
 * (comma-separated, case-insensitive). Unset or empty means nobody is an instance admin.
 */
export function isInstanceAdmin(email: string | null | undefined): boolean {
  if (!email) return false;
  const raw = process.env.JOTBURY_INSTANCE_ADMINS;
  if (!raw) return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .includes(normalized);
}
