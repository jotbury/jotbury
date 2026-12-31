// Loaded by every node process in the container (NODE_OPTIONS in the Dockerfile), before the app.

// Docker Compose passes a setting that is not set as an empty value. The app reads some of those as 0 or as a
// real value, so take them out: then the app's own default applies.
for (const [name, value] of Object.entries(process.env)) {
  if (value === '') delete process.env[name];
}

// The three database addresses, built here so that any character in a password is safe.
const host = process.env.DB_HOST ?? 'postgres';
for (const [urlName, role, passwordName] of [
  ['APP_DATABASE_URL', 'app_user', 'APP_DB_PASSWORD'],
  ['AUTH_DATABASE_URL', 'app_auth', 'AUTH_DB_PASSWORD'],
  ['WORKER_DATABASE_URL', 'app_worker', 'WORKER_DB_PASSWORD'],
]) {
  const password = process.env[passwordName];
  if (password && !process.env[urlName]) {
    process.env[urlName] = `postgresql://${role}:${encodeURIComponent(password)}@${host}:5432/jotbury`;
  }
}

// The one-shot maintenance service (docker-compose.yml) is the only one that sets this: its jobs need the database
// superuser. The app never gets that password.
if (process.env.JOTBURY_MAINTENANCE === '1' && process.env.POSTGRES_PASSWORD) {
  process.env.SWEEP_DATABASE_URL = `postgresql://postgres:${encodeURIComponent(process.env.POSTGRES_PASSWORD)}@${host}:5432/jotbury`;
}
