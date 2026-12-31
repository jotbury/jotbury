// Jotbury — the random part of a new workspace's slug is letters only, and long enough that people of the same name never get the same one.
//
// Letters only: the staging gate sweeps its database dump for phone numbers. The random part stands next to a timestamp, and
// when it was all digits (six characters then, about 6 times in 100) the row read as a phone number and failed the gate on code
// that had passed a minute earlier. The 16 hex symbols map one-to-one onto 16 letters.
// Long: with six letters a registration answered 500 when another account of that name had the same six (`workspaces_slug_key`,
// 2026-12-23, in a test database with 5,000 accounts of a few names).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

let superC: pg.Client;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

// A North American phone number, the shape a PII sweep looks for.
const PHONE = /(?<!\d)[2-9]\d{2}[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/;

test('accounts of the same name get slugs that end in at least 16 random letters, which never read as a phone number next to a date', async () => {
  const app = buildApp();
  try {
    const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const reg = await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: { email: `slug-${uniq}-${i}@example.com`, password: 'password123', name: 'Slug User' },
      });
      assert.equal(reg.statusCode, 200, reg.body);
      ids.push((JSON.parse(reg.body) as { user: { id: string } }).user.id);
    }
    const rows = await superC.query<{ slug: string; created_at: string }>(
      `SELECT w.slug, w.created_at::text AS created_at
         FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
        WHERE m.user_id = ANY($1::text[])`,
      [ids],
    );
    assert.equal(rows.rowCount, 40);
    const ends = rows.rows.map((r) => r.slug.slice(r.slug.lastIndexOf('-') + 1));
    const random = [...ends[0]!].filter((letter, i) => ends.some((end) => end[i] !== letter)).length;
    assert.ok(random >= 16, `${random} random letters in "${rows.rows[0]!.slug}"`);
    for (const [i, r] of rows.rows.entries()) {
      assert.match(ends[i]!, /^[a-p]+$/, `random part of "${r.slug}" must be letters only`);
      // As the row is dumped: the slug next to its timestamp.
      assert.ok(!PHONE.test(`${r.slug}\t${r.created_at}`), `"${r.slug}" next to its timestamp must not look like a phone number`);
    }
    // And the worst case the old format allowed, to show what the sweep sees.
    assert.ok(PHONE.test('workspace 482913\t2026-11-24 22:41:30'), 'six digits next to a year do read as a phone number');
  } finally {
    await app.close();
  }
});
