// Guests: the confirmation-pass findings (2026-11-28).
//   C1 MEDIUM  pass-through routes (collab ticket, images, files, mention candidates) answer a real but ungranted
//              resource in the guest's workspace exactly like an unknown id (section 10, item 7)
//   C2 LOW     the web app learns the guests capability from /auth/me (`guests: true` only with the flag on), so a
//              server with JOTBURY_GUESTS off sees no /me/shared-pages probe; the flag-off /auth/me body is unchanged

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { type Actor, type App, SUPER_CFG, auth, createPage, registerActor, shareWithGuest } from './guests-helpers.ts';
import { withoutFunction } from './helpers/without-function.ts';

process.env.JOTBURY_GUESTS = '1';

let app: App;
let superC: pg.Client;
let owner: Actor;
// Uploads go to a private temp FILE_DIR, never the default ./data/files: that path is in the checkout, which the staging
// gate's box check cannot write (a 500 "internal error" from mkdir, box gate 2026-11-28).
let tempDir: string;
let savedFileDir: string | undefined;

const PDF_SAMPLE = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');

async function uploadPdf(actor: Actor, pageId: string): Promise<string> {
  const boundary = '----JotburySol2Boundary';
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
  assert.ok(Object.is(res.statusCode, 200), `upload pdf: ${said(res)}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

// The C1 checks below compare exactly as assert.strict.equal does (Object.is) but fail through assert.ok, whose message
// is used as given. assert.equal appends a multi-line diff to a custom message, so the TAP block starts "error: |-" and
// the staging gate, which keeps only that first line (cut at 200 characters), showed nothing (box gate, 2026-11-28).
// Each message is one short line naming both sides' status code and the start of their bodies.

/** "<status> <first 50 body characters, whitespace and control characters folded to one space>". */
function said(res: { statusCode: number; body: string }): string {
  return `${res.statusCode} ${res.body.slice(0, 50).replace(/[\s\x00-\x1f\x7f]+/g, ' ')}`;
}

/** "GET /files/:id" for "GET /files/<id>": ids are long, and the gate masks them anyway. */
function route(req: { method: string; url: string }): string {
  return `${req.method} ${req.url.replace(/[A-Za-z0-9_-]{20,}/g, ':id')}`;
}

before(async () => {
  savedFileDir = process.env.FILE_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-guests-sol2-'));
  process.env.FILE_DIR = tempDir;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  owner = await registerActor(app, 'sol2-owner');
});

after(async () => {
  process.env.JOTBURY_GUESTS = '1';
  await app.close();
  await superC.end();
  if (savedFileDir === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = savedFileDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('C1: a real but ungranted page, image or file answers a guest exactly like an unknown id', async () => {
  const granted = await createPage(app, owner, 'Sol2 granted');
  const hidden = await createPage(app, owner, 'Sol2 hidden');
  const hiddenFile = await uploadPdf(owner, hidden);
  const grantedFile = await uploadPdf(owner, granted);
  const hiddenImg = randomUUID();
  const grantedImg = randomUUID();
  await superC.query(
    `INSERT INTO images (id, workspace_id, page_id, mime, ext, size_bytes, sha256, created_by)
     VALUES ($1, $3, $2, 'image/png', 'png', 1, 'x', $4), ($5, $3, $6, 'image/png', 'png', 1, 'x', $4)`,
    [hiddenImg, hidden, owner.workspaceId, owner.userId, grantedImg, granted],
  );
  const g = await registerActor(app, 'sol2-guest');
  const share = await shareWithGuest(app, owner, granted, g, 'editor');
  assert.ok(Object.is(share.statusCode, 200), `share granted page: ${said(share)}`);

  const unknown = randomUUID();
  const probes = (id: { page: string; image: string; file: string }) => [
    { method: 'POST' as const, url: '/collab/ticket', payload: { pageId: id.page } },
    { method: 'GET' as const, url: `/pages/${id.page}/mention-candidates` },
    { method: 'GET' as const, url: `/images/${id.image}` },
    { method: 'GET' as const, url: `/files/${id.file}` },
    { method: 'GET' as const, url: `/files/${id.file}/meta` },
    { method: 'POST' as const, url: `/files/${id.file}/stream-url` },
  ];
  const real = probes({ page: hidden, image: hiddenImg, file: hiddenFile });
  const fake = probes({ page: unknown, image: unknown, file: unknown });
  for (let i = 0; i < real.length; i++) {
    const a = await app.inject({ ...real[i], headers: auth(g.token) });
    const b = await app.inject({ ...fake[i], headers: auth(g.token) });
    const both = `${route(real[i])} real ${said(a)} | unknown ${said(b)}`;
    assert.ok(Object.is(a.statusCode, 404), `[real!=404] ${both}`);
    assert.ok(Object.is(b.statusCode, 404), `[unknown!=404] ${both}`);
    assert.ok(Object.is(a.body, b.body), `[bodies differ] ${both}`);
  }

  // Control: the same routes still pass through for the granted page's own assets.
  for (const req of probes({ page: granted, image: grantedImg, file: grantedFile })) {
    if (req.url.startsWith('/images/')) continue; // the seeded image row has no bytes on disk
    const res = await app.inject({ ...req, headers: auth(g.token) });
    assert.ok(Object.is(res.statusCode, 200), `[granted!=200] ${route(req)} ${said(res)}`);
  }
  const img = await app.inject({ method: 'GET', url: `/images/${grantedImg}`, headers: auth(g.token) });
  assert.ok(!Object.is(img.body, JSON.stringify({ error: 'not found' })), `[granted image got the gate body] ${said(img)}`);

  // A revoked grant closes the pass-through too, with the gate's body (the guest stays a guest through another page).
  const other = await createPage(app, owner, 'Sol2 other');
  const otherShare = await shareWithGuest(app, owner, other, g, 'viewer');
  assert.ok(Object.is(otherShare.statusCode, 200), `share other page: ${said(otherShare)}`);
  const del = await app.inject({ method: 'DELETE', url: `/pages/${granted}/access/grants/${g.userId}`, headers: auth(owner.token) });
  assert.ok(del.statusCode < 300, `revoke grant: ${said(del)}`);
  const revoked = await app.inject({ method: 'GET', url: `/files/${grantedFile}/meta`, headers: auth(g.token) });
  const missing = await app.inject({ method: 'GET', url: `/files/${unknown}/meta`, headers: auth(g.token) });
  const pair = `GET /files/:id/meta revoked ${said(revoked)} | unknown ${said(missing)}`;
  assert.ok(Object.is(revoked.statusCode, 404), `[revoked!=404] ${pair}`);
  assert.ok(Object.is(revoked.body, missing.body), `[revoked bodies differ] ${pair}`);
});

test('C1: a database error in the grant check is not turned into a 404', async () => {
  const p = await createPage(app, owner, 'Sol2 err');
  const g = await registerActor(app, 'sol2-err');
  assert.equal((await shareWithGuest(app, owner, p, g, 'viewer')).statusCode, 200);
  const candidates = () => app.inject({ method: 'GET', url: `/pages/${p}/mention-candidates`, headers: auth(g.token) });
  const res = await withoutFunction('guest_get_page', 'refused', candidates);
  assert.equal(res.statusCode, 500, res.body);
  assert.equal((await candidates()).statusCode, 200);
});

test('C2: /auth/me carries guests: true only while JOTBURY_GUESTS is on; flag off the body is unchanged', async () => {
  const u = await registerActor(app, 'sol2-me');
  process.env.JOTBURY_GUESTS = '1';
  const on = await app.inject({ method: 'GET', url: '/auth/me', headers: auth(u.token) });
  assert.equal(on.statusCode, 200, on.body);
  const onBody = JSON.parse(on.body) as Record<string, unknown>;
  assert.equal(onBody.guests, true);

  delete process.env.JOTBURY_GUESTS;
  try {
    const off = await app.inject({ method: 'GET', url: '/auth/me', headers: auth(u.token) });
    assert.equal(off.statusCode, 200, off.body);
    const offBody = JSON.parse(off.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(offBody), ['user']);
    assert.deepEqual(offBody.user, onBody.user);
  } finally {
    process.env.JOTBURY_GUESTS = '1';
  }
});
