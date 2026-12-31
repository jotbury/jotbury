// Guests migration locking (review pass 1, LOW): nothing added to the existing, populated invites table may scan it
// or build an index while holding the ACCESS EXCLUSIVE lock of the migration transaction.
//   - every constraint the guests migration adds to invites is NOT VALID,
//   - a later migration (its own transaction) validates each of them,
//   - the invites page_id index is built CONCURRENTLY, alone in its file (CONCURRENTLY cannot run in a transaction).
// The test databases apply these files for real (db-test-setup), which proves they run under prisma migrate deploy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('../prisma/migrations/', import.meta.url));
const read = (name: string) =>
  readFileSync(`${dir}${name}/migration.sql`, 'utf8')
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n');

const INVITE_CONSTRAINTS = ['invites_page_id_fkey', 'invites_kind_check', 'invites_page_role_check', 'invites_guest_shape_check'];

test('the guests migration adds every invites constraint NOT VALID and builds no index on invites', () => {
  const sql = read('20261127130000_guests');
  const adds = [...sql.matchAll(/ALTER TABLE "invites" ADD CONSTRAINT "([a-z_]+)"([\s\S]*?);/g)];
  assert.deepEqual(adds.map((m) => m[1]).sort(), [...INVITE_CONSTRAINTS].sort());
  for (const m of adds) assert.match(m[2], /NOT VALID\s*$/, `${m[1]} must be added NOT VALID`);
  assert.doesNotMatch(sql, /CREATE (UNIQUE )?INDEX[^;]*ON "invites"/);
});

test('a separate migration validates each invites constraint, and the page_id index is built CONCURRENTLY alone', () => {
  const validate = read('20261127130100_guests_validate');
  for (const c of INVITE_CONSTRAINTS) assert.match(validate, new RegExp(`ALTER TABLE "invites" VALIDATE CONSTRAINT "${c}";`));
  const idx = read('20261127130200_guests_invites_page_idx').trim();
  assert.equal(idx, 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "invites_page_id_idx" ON "invites"("page_id");');
});
