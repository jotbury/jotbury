// Export resource limits through the real routes: ragged tables, the render budget, total asset bytes per page
// export, and the per-user rate limit on the page export route.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { guestsEnabled } from '../src/guests/config.ts';
import { MAX_EXPORT_PAGE_ZIP_BYTES, MAX_EXPORT_PAGE_BYTES, ExportLimitError, limitPageOutput } from '../src/export/service.ts';
import { ForbiddenError, NotFoundError } from '../src/permissions.ts';
import { docToHtml, docToMarkdown } from '@jotbury/shared';

type App = ReturnType<typeof buildApp>;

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

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let superC: pg.Client;
let app: App;
let tempImageDir: string;
let origImageDir: string | undefined;

interface Actor {
  userId: string;
  jwt: string;
  workspaceId: string;
}
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

before(async () => {
  origImageDir = process.env.IMAGE_DIR;
  tempImageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-budget-images-'));
  process.env.IMAGE_DIR = tempImageDir;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
  if (origImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = origImageDir;
  fs.rmSync(tempImageDir, { recursive: true, force: true });
});

async function registerOn(a: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await a.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `bud-${label}-${uniq}@example.com`, password: 'password123', name: `Bud ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = await a.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  return { userId: body.user.id, jwt: body.accessToken, workspaceId: (JSON.parse(ws.body) as Array<{ id: string }>)[0].id };
}

async function createPage(a: App, actor: Actor, title: string): Promise<string> {
  const res = await a.inject({ method: 'POST', url: '/pages', headers: auth(actor.jwt), payload: { workspaceId: actor.workspaceId, title } });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as { id: string }).id;
}

async function insertDoc(owner: Actor, pageId: string, doc: unknown): Promise<void> {
  await superC.query(
    `INSERT INTO blocks (id, page_id, workspace_id, position, type, content, created_by) VALUES ($1, $2, $3, 'V', 'doc', $4, $5)`,
    [crypto.randomUUID(), pageId, owner.workspaceId, JSON.stringify(doc), owner.userId],
  );
}

const cell = (t: string) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });

test('a ragged table is refused with 413 in markdown instead of being padded to the widest row', async () => {
  const owner = await registerOn(app, 'ragged');
  const pageId = await createPage(app, owner, 'Ragged');
  const wide = { type: 'tableRow', content: Array.from({ length: 500 }, () => cell('a')) };
  const narrow = Array.from({ length: 500 }, () => ({ type: 'tableRow', content: [cell('b')] }));
  await insertDoc(owner, pageId, { type: 'doc', content: [{ type: 'table', content: [wide, ...narrow] }] });
  const md = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(md.statusCode, 413, md.body.slice(0, 120));
  assert.equal(JSON.parse(md.body).error, 'page export exceeds maximum size limit');
  // HTML tables are not padded (1,000 real cells), so the same page still exports as HTML.
  const html = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=html`, headers: auth(owner.jwt) });
  assert.equal(html.statusCode, 200);
});

test('a page of text past the render budget is refused with 413 (budget error mapped to the limit error)', async () => {
  const owner = await registerOn(app, 'budget');
  const pageId = await createPage(app, owner, 'Budget');
  const para = { type: 'paragraph', content: [{ type: 'text', text: 'w'.repeat(1024 * 1024) }] };
  await insertDoc(owner, pageId, { type: 'doc', content: Array.from({ length: 22 }, () => para) });
  const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(res.statusCode, 413, res.body.slice(0, 120));
});

function multipart(data: Buffer) {
  const boundary = '----jotbury-budget-boundary';
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="t.png"\r\nContent-Type: image/png\r\n\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat([head, data, Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')]),
  };
}

test('a markdown export whose referenced assets exceed 200 MB is refused with 413 before the zip is built', async () => {
  const owner = await registerOn(app, 'assets');
  const pageId = await createPage(app, owner, 'Assets');
  const mp = multipart(TINY_PNG);
  const up = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/images`,
    headers: { ...auth(owner.jwt), 'content-type': mp.contentType },
    payload: mp.payload,
  });
  assert.equal(up.statusCode, 200, up.body);
  const img = JSON.parse(up.body) as { id: string };
  const doc = { type: 'doc', content: [{ type: 'image', attrs: { imageId: img.id, alt: 'a' } }, { type: 'image', attrs: { imageId: img.id, alt: 'again' } }] };
  const put = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(put.statusCode, 200, put.body);

  const ok = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['content-type'], 'application/zip');

  // Swap the stored file for a sparse one just over the cap (costs no disk), counted once though referenced twice.
  const file = path.join(tempImageDir, `${img.id}.png`);
  fs.truncateSync(file, MAX_EXPORT_PAGE_ZIP_BYTES + 1);
  const big = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(big.statusCode, 413, big.body.slice(0, 120));
  assert.equal(JSON.parse(big.body).error, 'page export exceeds maximum size limit');

  // Just under the cap still exports (the zip is not read here, only its start).
  fs.truncateSync(file, 1024);
  const small = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(small.statusCode, 200);
});

test('the page export route is rate limited per user (20 per 10 minutes)', async () => {
  const rl = buildApp({ rateLimitMax: 1000 });
  try {
    const owner = await registerOn(rl, 'rl');
    const pageId = await createPage(rl, owner, 'Rate');
    for (let i = 0; i < 20; i++) {
      const r = await rl.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
      assert.equal(r.statusCode, 200, `request ${i + 1}`);
    }
    const over = await rl.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
    assert.equal(over.statusCode, 429);
    // The limit is keyed by user, not IP: a second user from the same app/IP is not limited by the first user's requests.
    const other = await registerOn(rl, 'rl-b');
    const otherPage = await createPage(rl, other, 'Rate B');
    const b = await rl.inject({ method: 'GET', url: `/pages/${otherPage}/export?format=md`, headers: auth(other.jwt) });
    assert.equal(b.statusCode, 200, b.body);
    const aAgain = await rl.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
    assert.equal(aAgain.statusCode, 429);
  } finally {
    await rl.close();
  }
});

test('a table row with no cells exports (html) and workspace archives handle pages with a blank or null title', async () => {
  const owner = await registerOn(app, 'rows');
  const pageId = await createPage(app, owner, 'Rows');
  await insertDoc(owner, pageId, {
    type: 'doc',
    content: [{ type: 'table', content: [{ type: 'tableRow' }, { type: 'tableRow', content: [cell('x')] }] }],
  });
  const html = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=html`, headers: auth(owner.jwt) });
  assert.equal(html.statusCode, 200);
  assert.ok(html.body.includes('<tr></tr><tr><td><p>x</p></td></tr>'));

  const blank = await createPage(app, owner, 'Blank');
  const nullTitle = await createPage(app, owner, 'Nulled');
  await superC.query(`UPDATE pages SET title = '   ' WHERE id = $1`, [blank]);
  await superC.query(`UPDATE pages SET title = NULL WHERE id = $1`, [nullTitle]).catch(() => undefined);
  await insertDoc(owner, blank, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'blank body' }] }] });
  await insertDoc(owner, nullTitle, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'null body' }] }] });
  const { exportWorkspaceZip } = await import('../src/export/service.ts');
  const { stream } = await exportWorkspaceZip(owner.userId, owner.workspaceId);
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  assert.ok(Buffer.concat(chunks).length > 100);
});

test('multi-byte text under the character budget but over 20 MB of bytes is still refused with 413', async () => {
  const owner = await registerOn(app, 'bytes');
  const pageId = await createPage(app, owner, 'Bytes');
  const para = { type: 'paragraph', content: [{ type: 'text', text: '€'.repeat(1024 * 1024) }] };
  await insertDoc(owner, pageId, { type: 'doc', content: Array.from({ length: 8 }, () => para) });
  const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(res.statusCode, 413, res.body.slice(0, 120));
});

test('limitPageOutput refuses text over the byte budget even when the renderer did not throw, and returns text at the limit', () => {
  assert.throws(() => limitPageOutput(() => 'x'.repeat(MAX_EXPORT_PAGE_BYTES + 1)), ExportLimitError);
  const atLimit = 'x'.repeat(MAX_EXPORT_PAGE_BYTES);
  assert.equal(limitPageOutput(() => atLimit).length, MAX_EXPORT_PAGE_BYTES);
  assert.throws(
    () => limitPageOutput(() => { throw new Error('other'); }),
    /other/,
  );
});

test('page export route maps not found to 404, forbidden to 403, and rethrows unexpected errors as 500', async () => {
  const owner = await registerOn(app, 'errmap');
  const pageId = await createPage(app, owner, 'ErrMap');
  const missing = await app.inject({ method: 'GET', url: `/pages/${crypto.randomUUID()}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(missing.statusCode, 404, missing.body);

  const original = appUserPrisma.$transaction;
  const quiet = mock.method(console, 'error', () => {});
  const t = appUserPrisma as unknown as Record<string, unknown>;
  // The export's own transaction fails. With guests on, the first one of a request asks whether the person is a guest: that one runs.
  const failing = (e: Error, gate = guestsEnabled()) => async (...args: unknown[]) => {
    if (!gate) throw e;
    gate = false;
    return (original as (...a: unknown[]) => unknown).apply(appUserPrisma, args);
  };
  try {
    t.$transaction = failing(new ForbiddenError());
    const forbidden = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
    assert.equal(forbidden.statusCode, 403, forbidden.body);
    t.$transaction = failing(new NotFoundError());
    const nf = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
    assert.equal(nf.statusCode, 404, nf.body);
    t.$transaction = failing(new Error('database unavailable'));
    const boom = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
    assert.equal(boom.statusCode, 500, boom.body);
  } finally {
    t.$transaction = original;
    quiet.mock.restore();
  }
});

test('an html export repeating one embedded image past 20 MB is refused with 413; one image still exports (run-5)', async () => {
  const owner = await registerOn(app, 'imgrep');
  const pageId = await createPage(app, owner, 'Image repeat');
  const mp = multipart(TINY_PNG);
  const up = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/images`,
    headers: { ...auth(owner.jwt), 'content-type': mp.contentType },
    payload: mp.payload,
  });
  assert.equal(up.statusCode, 200, up.body);
  const img = JSON.parse(up.body) as { id: string };
  const node = { type: 'image', attrs: { imageId: img.id, alt: 'pic' } };
  await insertDoc(owner, pageId, { type: 'doc', content: [node] });
  const one = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=html`, headers: auth(owner.jwt) });
  assert.equal(one.statusCode, 200, one.body.slice(0, 120));
  assert.ok(one.body.includes('<img src="data:image/png;base64,'));

  // The stored file grows to the 2 MB single-image cap (sparse, no disk cost): about 2.8 MB of base64 per copy.
  // 250 copies would be ~700 MB of output, past what a string can hold; the budget must stop it at 20 MB.
  fs.truncateSync(path.join(tempImageDir, `${img.id}.png`), 2 * 1024 * 1024);
  await superC.query(`DELETE FROM blocks WHERE page_id = $1`, [pageId]);
  await insertDoc(owner, pageId, { type: 'doc', content: Array.from({ length: 250 }, () => node) });
  const many = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=html`, headers: auth(owner.jwt) });
  assert.equal(many.statusCode, 413, many.body.slice(0, 120));
  assert.equal(JSON.parse(many.body).error, 'page export exceeds maximum size limit');
});

test('page-link titles repeated past 20 MB are refused with 413 in html and markdown (run-5)', async () => {
  const owner = await registerOn(app, 'linkrep');
  const pageId = await createPage(app, owner, 'Links');
  const target = await createPage(app, owner, 'Target');
  // A 500-character title (the route cap) copied by 45,000 link nodes is ~22 MB of output from a ~3 MB document.
  await superC.query(`UPDATE pages SET title = $2 WHERE id = $1`, [target, 'T'.repeat(500)]);
  const link = { type: 'pageLink', attrs: { pageId: target } };
  await insertDoc(owner, pageId, { type: 'doc', content: Array.from({ length: 45_000 }, () => link) });
  for (const format of ['html', 'md']) {
    const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=${format}`, headers: auth(owner.jwt) });
    assert.equal(res.statusCode, 413, `${format}: ${res.body.slice(0, 120)}`);
  }
});

test('a markdown page link to a page with a blank title exports as "Untitled" (charged fallback)', async () => {
  const owner = await registerOn(app, 'blanklink');
  const pageId = await createPage(app, owner, 'Has link');
  const target = await createPage(app, owner, 'Target');
  await superC.query(`UPDATE pages SET title = $2 WHERE id = $1`, [target, '   ']);
  await insertDoc(owner, pageId, { type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: target } }] });
  const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(res.statusCode, 200, res.body.slice(0, 120));
  assert.match(res.body, /Untitled/);
});

test('workspace export.zip limit: anonymous requests do not use up a signed-in user\'s allowance (run-5)', async () => {
  const rl = buildApp({ rateLimitMax: 1000 });
  try {
    const owner = await registerOn(rl, 'zip-anon');
    for (let i = 0; i < 8; i++) {
      const anon = await rl.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/export.zip` });
      assert.equal(anon.statusCode, 401, `anonymous ${i + 1}`);
    }
    const r = await rl.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/export.zip`, headers: auth(owner.jwt) });
    assert.equal(r.statusCode, 200, r.body.slice(0, 120));
  } finally {
    await rl.close();
  }
});

test('workspace export.zip limit is per user: user B is not limited by user A (run-5)', async () => {
  const rl = buildApp({ rateLimitMax: 1000 });
  try {
    const a = await registerOn(rl, 'zip-a');
    for (let i = 0; i < 5; i++) {
      const r = await rl.inject({ method: 'GET', url: `/workspaces/${a.workspaceId}/export.zip`, headers: auth(a.jwt) });
      assert.equal(r.statusCode, 200, `request ${i + 1}`);
    }
    const over = await rl.inject({ method: 'GET', url: `/workspaces/${a.workspaceId}/export.zip`, headers: auth(a.jwt) });
    assert.equal(over.statusCode, 429);
    const b = await registerOn(rl, 'zip-b');
    const rb = await rl.inject({ method: 'GET', url: `/workspaces/${b.workspaceId}/export.zip`, headers: auth(b.jwt) });
    assert.equal(rb.statusCode, 200, rb.body.slice(0, 120));
  } finally {
    await rl.close();
  }
});

test('the / and /api mounts share one export bucket, for the workspace zip and the page export (run-5)', async () => {
  const rl = buildApp({ rateLimitMax: 1000 });
  try {
    const owner = await registerOn(rl, 'mounts');
    for (let i = 0; i < 5; i++) {
      const url = `${i % 2 === 0 ? '' : '/api'}/workspaces/${owner.workspaceId}/export.zip`;
      const r = await rl.inject({ method: 'GET', url, headers: auth(owner.jwt) });
      assert.equal(r.statusCode, 200, `zip request ${i + 1} (${url})`);
    }
    for (const prefix of ['', '/api']) {
      const over = await rl.inject({ method: 'GET', url: `${prefix}/workspaces/${owner.workspaceId}/export.zip`, headers: auth(owner.jwt) });
      assert.equal(over.statusCode, 429, `zip over the limit at ${prefix || '/'}`);
    }

    const pageId = await createPage(rl, owner, 'Mounts');
    for (let i = 0; i < 20; i++) {
      const url = `${i % 2 === 0 ? '' : '/api'}/pages/${pageId}/export?format=md`;
      const r = await rl.inject({ method: 'GET', url, headers: auth(owner.jwt) });
      assert.equal(r.statusCode, 200, `page request ${i + 1} (${url})`);
    }
    for (const prefix of ['', '/api']) {
      const over = await rl.inject({ method: 'GET', url: `${prefix}/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
      assert.equal(over.statusCode, 429, `page over the limit at ${prefix || '/'}`);
    }
  } finally {
    await rl.close();
  }
});

test('the asset-path image figure (no embedded data URIs) is charged too, measured in the API report (run-5)', () => {
  const id = '11111111-2222-4333-8444-777777777777';
  const node = { type: 'image', attrs: { imageId: id, alt: 'x'.repeat(1024 * 1024) } };
  assert.throws(() => docToHtml({ type: 'doc', content: Array.from({ length: 21 }, () => node) }), /maximum size limit/);
  assert.ok(docToHtml({ type: 'doc', content: [node] }, { imageExts: { [id]: 'JPG' } }).includes(`assets/${id}.jpg`));
});

test('the global per-IP limiter still applies to both export routes (run-5, review)', async () => {
  // Signed up on the unlimited app so registration does not use up the small global allowance.
  const owner = await registerOn(app, 'global');
  const pageId = await createPage(app, owner, 'Global');
  for (const url of [`/workspaces/${owner.workspaceId}/export.zip`, `/pages/${pageId}/export?format=md`]) {
    const rl = buildApp({ rateLimitMax: 2 });
    try {
      for (let i = 0; i < 2; i++) {
        const r = await rl.inject({ method: 'GET', url, headers: auth(owner.jwt) });
        assert.equal(r.statusCode, 200, `${url} request ${i + 1}`);
      }
      const over = await rl.inject({ method: 'GET', url, headers: auth(owner.jwt) });
      assert.equal(over.statusCode, 429, `${url} past the global limit`);
    } finally {
      await rl.close();
    }
  }
});

test('markdown missing-image placeholders and unmapped page-link ids are charged, measured in the API report (run-5, review)', () => {
  const ids = Array.from({ length: 400_000 }, (_, i) => `11111111-2222-4333-8444-${i.toString(16).padStart(12, '0')}`);
  const missing = { type: 'doc', content: ids.map((id) => ({ type: 'image', attrs: { imageId: id } })) };
  assert.throws(() => docToMarkdown(missing, { missingImageIds: new Set(ids) }), /maximum size limit/);
  const links = { type: 'doc', content: [...ids, ...ids].map((id) => ({ type: 'pageLink', attrs: { pageId: id } })) };
  assert.throws(() => docToMarkdown(links), /maximum size limit/);
});

test('a markdown export of many missing images is refused with 413 through the route (run-5, review)', async () => {
  const owner = await registerOn(app, 'missing');
  const pageId = await createPage(app, owner, 'Missing');
  const node = (i: number) => ({ type: 'image', attrs: { imageId: `11111111-2222-4333-8444-${i.toString(16).padStart(12, '0')}` } });
  await insertDoc(owner, pageId, { type: 'doc', content: Array.from({ length: 400_000 }, (_, i) => node(i)) });
  const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(res.statusCode, 413, res.body.slice(0, 120));
});
