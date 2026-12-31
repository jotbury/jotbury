// Gap 9 review 2 (2026-12-18): the two CHECK constraints 20261218130000_invite_decline_and_notifications adds to the
// existing notifications table are added NOT VALID (no table scan under the ACCESS EXCLUSIVE lock) and validated in the
// next migration, its own transaction (SHARE UPDATE EXCLUSIVE, reads and writes go on), as 20261127130000_guests and
// 20261127130100_guests_validate do. A database migrated from scratch ends with both constraints validated.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { SUPER_CFG } from './guests-helpers.ts';

const NAMES = ['notifications_kind_check', 'notifications_target_check'];
const read = (dir: string) =>
  fs.readFileSync(new URL(`../prisma/migrations/${dir}/migration.sql`, import.meta.url), 'utf8').replace(/--[^\n]*/g, '');

test('the notifications CHECK constraints are added NOT VALID, then validated in their own migration', () => {
  const add = read('20261218130000_invite_decline_and_notifications');
  for (const name of NAMES) {
    const stmt = add.split(';').find((s) => s.includes(`ADD CONSTRAINT "${name}"`));
    assert.ok(stmt, `${name} is added`);
    assert.match(stmt, /\bNOT VALID\s*$/, `${name} is added NOT VALID`);
    assert.ok(!add.includes(`VALIDATE CONSTRAINT "${name}"`), 'not validated in the same transaction as the add');
  }
  const validate = read('20261218130100_invite_notifications_validate');
  for (const name of NAMES) {
    assert.match(validate, new RegExp(`ALTER TABLE "notifications" VALIDATE CONSTRAINT "${name}";`), `${name} validated`);
  }
});

test('after migrate, both notifications CHECK constraints are validated', async () => {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  try {
    const { rows } = await c.query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'public.notifications'::regclass AND conname = ANY($1) ORDER BY conname`,
      [NAMES],
    );
    assert.deepEqual(rows, NAMES.map((conname) => ({ conname, convalidated: true })));
  } finally {
    await c.end();
  }
});
