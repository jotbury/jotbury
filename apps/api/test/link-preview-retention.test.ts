// Run-6 jotbury.linkpreview.unbounded-disk-growth: expired link_previews rows were never deleted. Every new preview write now
// deletes a bounded batch (oldest expired first) through link_previews_expires_at_idx.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { setTestAllowedPreviewOrigin } from '../src/linkpreview/ssrf.ts';
import { EXPIRED_PREVIEW_DELETE_BATCH, deleteExpiredPreviewsSql } from '../src/linkpreview/service.ts';
import { resetLinkPreviewWorkspaceLimitsForTest } from '../src/routes/link-preview.ts';

type App = ReturnType<typeof buildApp>;

function superConfig(): pg.ConnectionConfig {
  if (!process.env.DATABASE_URL) return { host: '/tmp', user: 'postgres', database: 'notion_test' };
  const u = new URL(process.env.DATABASE_URL);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

let app: App;
let server: http.Server;
let baseUrl: string;
let superC: pg.Client;
let tempDir: string;
let savedFileDir: string | undefined;
let savedRate: string | undefined;
const TAG = `t6ret${Date.now().toString(36)}`;

before(async () => {
  savedFileDir = process.env.FILE_DIR;
  savedRate = process.env.LINK_PREVIEW_WS_RATE_MAX;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-lp-ret-'));
  process.env.FILE_DIR = tempDir;
  process.env.LINK_PREVIEW_WS_RATE_MAX = '1000';
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Retention</title></head></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  superC = new pg.Client(superConfig());
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  setTestAllowedPreviewOrigin(null);
  await superC.query(`DELETE FROM link_previews WHERE url_hash LIKE '${TAG}%'`);
  if (savedFileDir === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = savedFileDir;
  if (savedRate === undefined) delete process.env.LINK_PREVIEW_WS_RATE_MAX;
  else process.env.LINK_PREVIEW_WS_RATE_MAX = savedRate;
  await app?.close();
  await superC.end();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tempDir, { recursive: true, force: true });
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

/** One batch of rows that have expired, and so many more. */
const extra = 15;
const addExpired = () =>
  superC.query(
    `INSERT INTO link_previews (url_hash, url, title, description, image, site_name, favicon, expires_at)
     SELECT '${TAG}-old-' || g, 'https://old.example/' || g, '', '', '', '', '', now() - interval '4000 days' + g * interval '1 second'
       FROM generate_series(1, ${EXPIRED_PREVIEW_DELETE_BATCH + extra}) g`,
  );
const expiredCount = async () =>
  Number((await superC.query(`SELECT count(*) AS n FROM link_previews WHERE url_hash LIKE '${TAG}-old-%'`)).rows[0].n);

test('one batch goes and no more, also when Postgres looks through the batch again for every row', async () => {
  const q = deleteExpiredPreviewsSql();
  await superC.query('BEGIN');
  try {
    await addExpired();
    // The plan it takes by itself when the table was empty at the last ANALYZE.
    for (const way of ['hashjoin', 'mergejoin', 'hashagg', 'sort', 'material']) await superC.query(`SET LOCAL enable_${way} = off`);
    const plan = await superC.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${q.text}`, q.values);
    assert.match(plan.rows.map((r) => r['QUERY PLAN']).join('\n'), /Nested Loop/);
    await superC.query(q.text, q.values);
    assert.equal(await expiredCount(), extra);
  } finally {
    await superC.query('ROLLBACK');
  }
});

test('a new preview write deletes a bounded batch of expired rows, keeps live rows, and the delete is index-backed', async () => {
  resetLinkPreviewWorkspaceLimitsForTest();
  setTestAllowedPreviewOrigin(baseUrl);
  await addExpired();
  await superC.query(
    `INSERT INTO link_previews (url_hash, url, title, description, image, site_name, favicon, expires_at)
     VALUES ('${TAG}-live', 'https://live.example/', '', '', '', '', '', now() + interval '1 day')`,
  );
  assert.equal(await expiredCount(), EXPIRED_PREVIEW_DELETE_BATCH + extra);

  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `${TAG}@example.com`, password: 'password123', name: 'Ret' },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken } = JSON.parse(reg.body) as { accessToken: string };
  const headers = { authorization: `Bearer ${accessToken}` };
  const ws = (JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers })).body) as Array<{ id: string }>)[0].id;
  const res = await app.inject({
    method: 'POST',
    url: '/link-preview',
    headers,
    payload: { workspaceId: ws, url: `${baseUrl}/${TAG}` },
  });
  assert.equal(res.statusCode, 200, res.body);

  // Exactly one batch went, oldest first (this test's rows are older than any other expired row): the `extra` newest remain.
  assert.equal(await expiredCount(), extra);
  const live = await superC.query(`SELECT 1 FROM link_previews WHERE url_hash = '${TAG}-live'`);
  assert.equal(live.rowCount, 1, 'an unexpired row is never deleted');
  const fresh = await superC.query(`SELECT 1 FROM link_previews WHERE url = $1`, [`${baseUrl}/${TAG}`]);
  assert.equal(fresh.rowCount, 1, 'the new preview row is stored');

  // The statement reaches expired rows through link_previews_expires_at_idx, not a scan of the table.
  const q = deleteExpiredPreviewsSql();
  await superC.query('BEGIN');
  try {
    await superC.query('SET LOCAL enable_seqscan = off');
    const plan = await superC.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${q.text}`, q.values);
    const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
    assert.match(text, /link_previews_expires_at_idx/, text);
    assert.doesNotMatch(text, /Seq Scan on link_previews/, text);
  } finally {
    await superC.query('ROLLBACK');
  }
});

test('the expired-row delete skips a row another request is refreshing and never removes the refreshed row', async () => {
  const refresher = new pg.Client(superConfig());
  const deleter = new pg.Client(superConfig());
  await refresher.connect();
  await deleter.connect();
  try {
    await superC.query(
      `INSERT INTO link_previews (url_hash, url, title, description, image, site_name, favicon, expires_at)
       VALUES ('${TAG}-race', 'https://race.example/', '', '', '', '', '', now() - interval '4001 days'),
              ('${TAG}-plain', 'https://plain.example/', '', '', '', '', '', now() - interval '4001 days')`,
    );
    // The refresher (as getLinkPreview's ON CONFLICT DO UPDATE does) extends the expired row and holds it uncommitted.
    await refresher.query('BEGIN');
    await refresher.query(`UPDATE link_previews SET expires_at = now() + interval '1 day' WHERE url_hash = '${TAG}-race'`);
    // The delete must not wait for that lock (SKIP LOCKED); a short lock_timeout makes a blocked delete fail the test.
    await deleter.query("SET lock_timeout = '2s'");
    const q = deleteExpiredPreviewsSql();
    await deleter.query(q.text, q.values);
    await refresher.query('COMMIT');
    const left = await superC.query<{ url_hash: string }>(
      `SELECT url_hash FROM link_previews WHERE url_hash IN ('${TAG}-race', '${TAG}-plain')`,
    );
    assert.deepEqual(left.rows.map((r) => r.url_hash), [`${TAG}-race`], 'the refreshed row stays, the plain expired row goes');
    const exp = await superC.query<{ live: boolean }>(`SELECT expires_at > now() AS live FROM link_previews WHERE url_hash = '${TAG}-race'`);
    assert.equal(exp.rows[0].live, true);
  } finally {
    await refresher.query('ROLLBACK').catch(() => undefined);
    await refresher.end();
    await deleter.end();
  }
});
