// Gives an account a new one-time password. Run it through ./reset-password.sh.
//
// The new password is read from standard input, never from the command line. It uses the same limited database
// account as the app's own "forgot password" (app_auth), not the database superuser.
//
// In one transaction, under the same per-account lock the app takes: the password is replaced, a new one has to be
// chosen at the next sign-in, and all sign-ins and API tokens of the account are ended.
import { createRequire } from 'node:module';
import { hashPassword } from '/app/apps/api/src/auth/password.ts';

const require = createRequire('/app/apps/api/package.json');
const pg = require('pg');
const { z } = require('zod');

function stop(message, code = 1) {
  console.error(message);
  process.exit(code);
}

if (process.argv.length !== 3) stop('usage: reset-password.mjs <email>   (the password is read from standard input)', 2);
const email = process.argv[2];
// The same rules as sign-in and the app's own password reset (auth/routes.ts).
if (!z.string().email().safeParse(email).success) stop('that does not look like an email address', 2);

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const password = input.split('\n')[0].replace(/\r$/, '');
if (!z.string().min(8).safeParse(password).success) stop('the password needs at least 8 characters; no change made');

const hash = await hashPassword(password);
const client = new pg.Client({ connectionString: process.env.AUTH_DATABASE_URL });
await client.connect();
let refreshEnded;
let tokensEnded;
try {
  await client.query('BEGIN');
  // Not case sensitive: older accounts keep the spelling they registered with.
  const found = await client.query('SELECT id FROM users WHERE lower(email) = lower($1)', [email]);
  if (found.rowCount !== 1) {
    await client.query('ROLLBACK');
    await client.end();
    stop(`reset refused: no change made (the address must match exactly one account, it matches ${found.rowCount})`);
  }
  const id = found.rows[0].id;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('jotbury:credentials:' || $1::text, 0))", [id]);
  const account = await client.query('SELECT disabled_at FROM users WHERE id = $1', [id]);
  if (account.rows[0]?.disabled_at !== null) {
    await client.query('ROLLBACK');
    await client.end();
    stop('reset refused: this account is disabled, so it cannot sign in. No change made.');
  }
  // Reset links that were e-mailed earlier stop working.
  await client.query('UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [id]);
  await client.query(
    'UPDATE users SET password_hash = $2, must_change_password = true, credential_version = credential_version + 1 WHERE id = $1',
    [id, hash],
  );
  const ended = await client.query(
    'UPDATE refresh_tokens SET revoked_at = now(), expires_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
    [id],
  );
  refreshEnded = ended.rowCount;
  tokensEnded = (await client.query('SELECT public.revoke_user_api_tokens($1) AS n', [id])).rows[0].n;
  await client.query('COMMIT');
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  await client.end();
  stop(`reset failed, no change made (${error.code ?? error.name})`);
}
await client.end();
console.log(`Done. ${email} signs in with the password you typed and then has to choose a new one.`);
console.log(`Ended ${refreshEnded} sign-in token(s) and ${tokensEnded} API token(s).`);
