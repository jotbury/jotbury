// One-shot database setup, run before the app starts. Safe to run again, also after an upgrade.
// It is the only thing that gets the database superuser password.
//   1. creates the three limited roles the app signs in with, and sets their passwords
//   2. applies the schema migrations (prisma migrate deploy)
//   3. applies the row-level security rules (prisma/rls.sql), which keep workspaces apart
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const apiDir = '/app/apps/api';
const require = createRequire(`${apiDir}/package.json`);
const pg = require('pg');

function need(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set (see .env.example)`);
  return value;
}

const host = process.env.DB_HOST ?? 'postgres';
const superPassword = need('POSTGRES_PASSWORD');
const roles = [
  ['app_user', need('APP_DB_PASSWORD')],
  ['app_auth', need('AUTH_DB_PASSWORD')],
  ['app_worker', need('WORKER_DB_PASSWORD')],
];

async function connect() {
  const client = new pg.Client({ host, port: 5432, user: 'postgres', password: superPassword, database: 'jotbury' });
  await client.connect();
  return client;
}

let client = await connect();
for (const [role, password] of roles) {
  const found = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (found.rowCount === 0) {
    await client.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
  }
  // The database quotes the password itself (%L).
  const { rows } = await client.query(
    "SELECT format('ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L', $1::text, $2::text) AS sql",
    [role, password],
  );
  await client.query(rows[0].sql);
}
await client.query('GRANT CONNECT, TEMP ON DATABASE jotbury TO app_user, app_auth');
await client.query('GRANT CONNECT ON DATABASE jotbury TO app_worker');
await client.end();
console.log('migrate: database roles are ready');

const migrated = spawnSync(process.execPath, [`${apiDir}/node_modules/prisma/build/index.js`, 'migrate', 'deploy'], {
  cwd: apiDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    HOME: '/tmp',
    DATABASE_URL: `postgresql://postgres:${encodeURIComponent(superPassword)}@${host}:5432/jotbury`,
  },
});
if (migrated.status !== 0) {
  console.error('migrate: prisma migrate deploy failed');
  process.exit(1);
}

// rls.sql is written with the development role names.
const rls = readFileSync(`${apiDir}/prisma/rls.sql`, 'utf8')
  .replaceAll('notion_test_user', 'app_user')
  .replaceAll('notion_auth_user', 'app_auth')
  .replaceAll('notion_worker_user', 'app_worker');
client = await connect();
await client.query(rls); // sent as one batch, so it applies completely or not at all
await client.end();
console.log('migrate: schema and row-level security are up to date');
