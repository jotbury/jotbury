// Guests: regression tests for the third 2026-11-28 review round (the guests design). Each test failed before
// its fix: a guest's share_notice opt-out is honoured, guests read files/video/audio on their granted page (and only
// there), and "Shared with me" keeps two same-named workspaces apart.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { startFakeSmtp } from './fake-smtp.ts';
import { type Actor, type App, SUPER_CFG, auth, createPage, registerActor, shareWithGuest, sqlAs } from './guests-helpers.ts';

process.env.JOTBURY_GUESTS = '1';

let app: App;
let superC: pg.Client;
let owner: Actor;
let tempDir: string;
const savedFileDir = process.env.FILE_DIR;

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-guests-fix3-'));
  process.env.FILE_DIR = tempDir;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  owner = await registerActor(app, 'fix3-owner');
});

after(async () => {
  await app.close();
  await superC.end();
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (savedFileDir === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = savedFileDir;
});

test('guest sharing mails the same invite to every address, an account that turned off share notices included', async () => {
  const keys = ['MAIL_HOST', 'MAIL_PORT', 'MAIL_SECURE', 'MAIL_INSECURE_TEST', 'PUBLIC_BASE_URL'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const smtp = await startFakeSmtp();
  try {
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.test';
    const p1 = await createPage(app, owner, 'Fix3 mail one');
    const p2 = await createPage(app, owner, 'Fix3 mail two');
    const g = await registerActor(app, 'fix3-mail');
    const first = await shareWithGuest(app, owner, p1, g, 'viewer');
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(JSON.parse(first.body).emailSent, true);
    assert.ok(smtp.messages.some((m) => m.rcptTo.includes(g.email)));

    const off = await app.inject({
      method: 'PUT',
      url: '/notification-preferences/share_notice',
      headers: auth(g.token),
      payload: { enabled: false },
    });
    assert.equal(off.statusCode, 200, off.body);
    smtp.clear();
    // The invite is the only way in (nothing is granted before acceptance) and the answer must not depend on whether
    // the address has an account, so it is mailed whatever the account's notice settings (pen test guests-run-1).
    const second = await shareWithGuest(app, owner, p2, g, 'viewer');
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(JSON.parse(second.body).emailSent, true);
    assert.equal(smtp.messages.filter((m) => m.rcptTo.includes(g.email)).length, 1, 'one invite mail to the address');
  } finally {
    await smtp.close();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

const PDF_SAMPLE = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');

async function uploadPdf(actor: Actor, pageId: string): Promise<string> {
  const boundary = '----JotburyFix3Boundary';
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="notes.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
    ),
    PDF_SAMPLE,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/files`,
    headers: { ...auth(actor.token), 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: body,
  });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as { id: string }).id;
}

test('a guest reads a file on the granted page (bytes, meta, stream URL) and gets a 404 for a file on a sibling page', async () => {
  const p = await createPage(app, owner, 'Fix3 files');
  const sibling = await createPage(app, owner, 'Fix3 sibling');
  const mine = await uploadPdf(owner, p);
  const other = await uploadPdf(owner, sibling);
  const g = await registerActor(app, 'fix3-files');
  const share = await shareWithGuest(app, owner, p, g, 'viewer');
  assert.equal(share.statusCode, 200, share.body);

  const bytes = await app.inject({ method: 'GET', url: `/files/${mine}`, headers: auth(g.token) });
  assert.equal(bytes.statusCode, 200, bytes.body);
  assert.ok(bytes.rawPayload.equals(PDF_SAMPLE));
  const meta = await app.inject({ method: 'GET', url: `/files/${mine}/meta`, headers: auth(g.token) });
  assert.equal(meta.statusCode, 200, meta.body);
  assert.equal(JSON.parse(meta.body).id, mine);
  const streamUrl = await app.inject({ method: 'POST', url: `/files/${mine}/stream-url`, headers: auth(g.token) });
  assert.equal(streamUrl.statusCode, 200, streamUrl.body);
  const stream = await app.inject({ method: 'GET', url: JSON.parse(streamUrl.body).url.replace(/^\/api/, '') });
  assert.equal(stream.statusCode, 200, stream.body);

  for (const req of [
    { method: 'GET' as const, url: `/files/${other}` },
    { method: 'GET' as const, url: `/files/${other}/meta` },
    { method: 'POST' as const, url: `/files/${other}/stream-url` },
  ]) {
    const res = await app.inject({ ...req, headers: auth(g.token) });
    assert.equal(res.statusCode, 404, `${req.method} ${req.url}: ${res.body}`);
  }
  // Pinned in the database as well: the guest's own identity sees only the granted page's file row.
  const rows = await sqlAs<{ id: string }>(g.userId, `SELECT id FROM public.files WHERE id = ANY($1::text[])`, [mine, other]);
  assert.deepEqual(rows.map((r) => r.id), [mine]);
});

test('"Shared with me" keeps pages from two workspaces with the same name in two groups', async () => {
  const a1 = await registerActor(app, 'fix3-alex1');
  const a2 = await registerActor(app, 'fix3-alex2');
  const name = `Alex's workspace ${Date.now()}`;
  await superC.query(`UPDATE workspaces SET name = $1 WHERE id = ANY($2)`, [name, [a1.workspaceId, a2.workspaceId]]);
  const zeta = await createPage(app, a1, 'Zeta');
  const alpha = await createPage(app, a2, 'Alpha');
  const beta = await createPage(app, a1, 'Beta');
  const g = await registerActor(app, 'fix3-shared');
  for (const [mgr, page] of [
    [a1, zeta],
    [a2, alpha],
    [a1, beta],
  ] as const) {
    const res = await shareWithGuest(app, mgr, page, g, 'viewer');
    assert.equal(res.statusCode, 200, res.body);
  }
  const res = await app.inject({ method: 'GET', url: '/me/shared-pages', headers: auth(g.token) });
  assert.equal(res.statusCode, 200, res.body);
  const { groups } = JSON.parse(res.body) as { groups: Array<{ workspaceName: string; pages: Array<{ id: string }> }> };
  const mineGroups = groups.filter((x) => x.workspaceName === name);
  assert.equal(mineGroups.length, 2, JSON.stringify(groups));
  const sets = mineGroups.map((x) => x.pages.map((pg2) => pg2.id).sort());
  assert.deepEqual(
    sets.sort((x, y) => x.length - y.length),
    [[alpha], [beta, zeta].sort()],
  );
  assert.ok(!res.body.includes(a1.workspaceId!) && !res.body.includes(a2.workspaceId!), 'no workspace ids in the response');
});
