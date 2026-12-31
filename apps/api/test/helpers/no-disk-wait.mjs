// Preloaded (node --import) by the "test" script of this package, and by nothing else: PostgreSQL answers the tests before
// what they wrote is on the disk. The suite commits tens of thousands of times, one after another, and on the staging
// machine, whose disk is slow, that was minutes of waiting that prove nothing: only a crash of PostgreSQL itself could lose
// such a commit, and no test makes one. What a commit does for other sessions, its locks and its triggers are the same.
//
// It is a setting of the tests' own connections. Nothing is changed in the database.
if (process.env.NODE_ENV !== 'test') throw new Error('no-disk-wait.mjs is for tests only');

const SETTING = '-c synchronous_commit=off';
process.env.PGOPTIONS ??= SETTING; // read by pg
for (const name of ['APP_DATABASE_URL', 'AUTH_DATABASE_URL', 'WORKER_DATABASE_URL']) {
  const address = process.env[name]; // read by Prisma
  // The process of each test file, and a server that it starts, get the address with the setting.
  if (!address || /[?&]options=/.test(address)) continue;
  process.env[name] = `${address}${address.includes('?') ? '&' : '?'}options=${encodeURIComponent(SETTING)}`;
}
