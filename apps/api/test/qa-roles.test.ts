// Jotbury — QA1 adversarial integration tests: roles & RLS enforcement.
//
// Probes role boundaries at both the HTTP API layer and the Postgres RLS layer.
// Tests titled with "BUG:" assert the intended security invariant and are
// expected to FAIL against the current codebase until the underlying hole is fixed.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

const BOUNDARY = 'jotburyqarolesboundary42';
function multipartBody(filename: string, fileBytes: Buffer): Buffer {
  const head = Buffer.from(
    `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  return Buffer.concat([head, fileBytes, tail]);
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function startMockHelix(): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'AI-OK' } }] }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const email = `qaroles-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123!', name: `QA ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200, `list workspaces ${label}: ${wsRes.body}`);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  app: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

async function createPageAs(app: App, actor: Actor, workspaceId: string, title: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actor.token),
    payload: { workspaceId, title },
  });
  assert.equal(res.statusCode, 200, `createPage ${title}: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

async function createBlockAs(app: App, actor: Actor, pageId: string, content: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(actor.token),
    payload: { pageId, type: 'text', content },
  });
  assert.equal(res.statusCode, 200, `createBlock: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-qa-roles-img-'));
const prevImageDir = process.env.IMAGE_DIR;
const prevHelixUrl = process.env.HELIX_URL;

let app: App;
let superC: pg.Client;
let helix: { url: string; close: () => void };
let PNG_BYTES: Buffer;

before(async () => {
  process.env.IMAGE_DIR = IMAGE_DIR;
  helix = await startMockHelix();
  process.env.HELIX_URL = helix.url;

  PNG_BYTES = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 40, g: 90, b: 160 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  app = buildApp();
  await app.ready();
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await app?.close();
  helix?.close();
  await superC?.end();
  if (prevImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = prevImageDir;
  if (prevHelixUrl === undefined) delete process.env.HELIX_URL;
  else process.env.HELIX_URL = prevHelixUrl;
  fs.rmSync(IMAGE_DIR, { recursive: true, force: true });
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('viewer and commenter get 403/404 on every write route (pages, blocks, images, shares, invites, AI)', async () => {
  const owner = await registerActor(app, 'w-owner');
  const viewer = await registerActor(app, 'w-viewer');
  const commenter = await registerActor(app, 'w-commenter');
  const ws = owner.workspaceId;

  await inviteAndAccept(app, owner, ws, viewer, 'viewer');
  await inviteAndAccept(app, owner, ws, commenter, 'commenter');

  const pageId = await createPageAs(app, owner, ws, 'Protected Page');
  const blockId = await createBlockAs(app, owner, pageId, 'Protected Block');

  const shareCreate = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'view' },
  });
  assert.equal(shareCreate.statusCode, 200, shareCreate.body);

  for (const [label, actor] of [
    ['viewer', viewer],
    ['commenter', commenter],
  ] as const) {
    const checks: Array<{ name: string; res: { statusCode: number; body: string } }> = [
      {
        name: 'POST /pages',
        res: await app.inject({
          method: 'POST',
          url: '/pages',
          headers: auth(actor.token),
          payload: { workspaceId: ws, title: `Illegal ${label}` },
        }),
      },
      {
        name: 'PATCH /pages/:id',
        res: await app.inject({
          method: 'PATCH',
          url: `/pages/${pageId}`,
          headers: auth(actor.token),
          payload: { title: `Tampered ${label}` },
        }),
      },
      {
        name: 'DELETE /pages/:id',
        res: await app.inject({
          method: 'DELETE',
          url: `/pages/${pageId}`,
          headers: auth(actor.token),
        }),
      },
      {
        name: 'POST /blocks',
        res: await app.inject({
          method: 'POST',
          url: '/blocks',
          headers: auth(actor.token),
          payload: { pageId, type: 'text', content: `Illegal block ${label}` },
        }),
      },
      {
        name: 'PATCH /blocks/:id',
        res: await app.inject({
          method: 'PATCH',
          url: `/blocks/${blockId}`,
          headers: auth(actor.token),
          payload: { content: `Tampered block ${label}` },
        }),
      },
      {
        name: 'DELETE /blocks/:id',
        res: await app.inject({
          method: 'DELETE',
          url: `/blocks/${blockId}`,
          headers: auth(actor.token),
        }),
      },
      {
        name: 'POST /pages/:pageId/images',
        res: await app.inject({
          method: 'POST',
          url: `/pages/${pageId}/images`,
          headers: {
            ...auth(actor.token),
            'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
          },
          payload: multipartBody(`${label}.png`, PNG_BYTES),
        }),
      },
      {
        name: 'POST /pages/:id/share',
        res: await app.inject({
          method: 'POST',
          url: `/pages/${pageId}/share`,
          headers: auth(actor.token),
          payload: { permission: 'edit' },
        }),
      },
      {
        name: 'DELETE /pages/:id/share',
        res: await app.inject({
          method: 'DELETE',
          url: `/pages/${pageId}/share`,
          headers: auth(actor.token),
        }),
      },
      {
        name: 'POST /invites',
        res: await app.inject({
          method: 'POST',
          url: '/invites',
          headers: auth(actor.token),
          payload: { workspaceId: ws, email: `illegal-${label}@example.com`, role: 'viewer' },
        }),
      },
      {
        name: 'PUT /workspaces/:id/members/:memberUserId/role',
        res: await app.inject({
          method: 'PUT',
          url: `/workspaces/${ws}/members/${actor.userId}/role`,
          headers: auth(actor.token),
          payload: { role: 'editor' },
        }),
      },
      {
        name: 'DELETE /workspaces/:id/members/:memberUserId',
        res: await app.inject({
          method: 'DELETE',
          url: `/workspaces/${ws}/members/${owner.userId}`,
          headers: auth(actor.token),
        }),
      },
      {
        name: 'POST /ai/generate',
        res: await app.inject({
          method: 'POST',
          url: '/ai/generate',
          headers: auth(actor.token),
          payload: { action: 'summarize', text: 'Should be refused', workspaceId: ws },
        }),
      },
    ];

    for (const c of checks) {
      assert.ok(
        c.res.statusCode === 403 || c.res.statusCode === 404,
        `${label} ${c.name} expected 403/404, got ${c.res.statusCode}: ${c.res.body}`,
      );
    }
  }
});

test('viewer and commenter cannot write via raw withIdentity SQL on pages, blocks, images, page_shares, invites', async () => {
  const owner = await registerActor(app, 'rls-owner');
  const viewer = await registerActor(app, 'rls-viewer');
  const commenter = await registerActor(app, 'rls-commenter');
  const ws = owner.workspaceId;

  await inviteAndAccept(app, owner, ws, viewer, 'viewer');
  await inviteAndAccept(app, owner, ws, commenter, 'commenter');

  const pageId = await createPageAs(app, owner, ws, 'RLS Seed Page');
  const blockId = await createBlockAs(app, owner, pageId, 'RLS Seed Block');
  const imgRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/images`,
    headers: {
      ...auth(owner.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('rls-seed.png', PNG_BYTES),
  });
  assert.equal(imgRes.statusCode, 200, imgRes.body);
  const imageId = (JSON.parse(imgRes.body) as { id: string }).id;

  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'view' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);

  const invRes = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.token),
    payload: { workspaceId: ws, email: `pending-${Date.now().toString(36)}@example.com`, role: 'viewer' },
  });
  assert.equal(invRes.statusCode, 200, invRes.body);
  const inviteId = (JSON.parse(invRes.body) as { id: string }).id;

  const shareRow = await superC.query<{ id: string }>(`SELECT id FROM page_shares WHERE page_id = $1`, [pageId]);
  const shareId = shareRow.rows[0].id;

  const extraPageForShare = await createPageAs(app, owner, ws, 'Unshared Page');

  for (const [label, actor] of [
    ['viewer', viewer],
    ['commenter', commenter],
  ] as const) {
    // --- INSERTs must fail with RLS violation (42501) ---
    await assert.rejects(
      () =>
        withIdentity(actor.userId, (tx) =>
          tx.$executeRawUnsafe(
            `INSERT INTO pages (id, workspace_id, title, position, created_by)
             VALUES ($1, $2, 'forged', 'Z', $3)`,
            crypto.randomUUID(),
            ws,
            actor.userId,
          ),
        ),
      /row-level security|permission denied|42501/i,
      `${label} raw INSERT into pages must be rejected by RLS`,
    );

    await assert.rejects(
      () =>
        withIdentity(actor.userId, (tx) =>
          tx.$executeRawUnsafe(
            `INSERT INTO blocks (id, page_id, workspace_id, position, type, content, created_by)
             VALUES ($1, $2, $3, 'Z', 'text', 'forged', $4)`,
            crypto.randomUUID(),
            pageId,
            ws,
            actor.userId,
          ),
        ),
      /row-level security|permission denied|42501/i,
      `${label} raw INSERT into blocks must be rejected by RLS`,
    );

    await assert.rejects(
      () =>
        withIdentity(actor.userId, (tx) =>
          tx.$executeRawUnsafe(
            `INSERT INTO images (id, workspace_id, page_id, mime, ext, size_bytes, sha256, created_by)
             VALUES ($1, $2, $3, 'image/png', 'png', 10, $4, $5)`,
            crypto.randomUUID(),
            ws,
            pageId,
            '0'.repeat(64),
            actor.userId,
          ),
        ),
      /row-level security|permission denied|42501/i,
      `${label} raw INSERT into images must be rejected by RLS`,
    );

    await assert.rejects(
      () =>
        withIdentity(actor.userId, (tx) =>
          tx.$executeRawUnsafe(
            `INSERT INTO page_shares (id, page_id, token, permission, created_by)
             VALUES ($1, $2, $3, 'edit', $4)`,
            crypto.randomUUID(),
            extraPageForShare,
            crypto.randomBytes(24).toString('base64url'),
            actor.userId,
          ),
        ),
      /row-level security|permission denied|42501/i,
      `${label} raw INSERT into page_shares must be rejected by RLS`,
    );

    await assert.rejects(
      () =>
        withIdentity(actor.userId, (tx) =>
          tx.$executeRawUnsafe(
            `INSERT INTO invites (id, workspace_id, email, role, token, expires_at, created_by)
             VALUES ($1, $2, 'forged@example.com', 'editor'::"Role", $3, now() + interval '1 day', $4)`,
            crypto.randomUUID(),
            ws,
            crypto.randomBytes(24).toString('base64url'),
            actor.userId,
          ),
        ),
      /row-level security|permission denied|42501/i,
      `${label} raw INSERT into invites must be rejected by RLS`,
    );

    // --- UPDATEs and DELETEs must affect 0 rows (or throw 42501) ---
    const mutators: Array<{ name: string; sql: string; args: unknown[] }> = [
      { name: 'UPDATE pages', sql: `UPDATE pages SET title = 'hacked' WHERE id = $1`, args: [pageId] },
      { name: 'DELETE pages', sql: `DELETE FROM pages WHERE id = $1`, args: [pageId] },
      { name: 'UPDATE blocks', sql: `UPDATE blocks SET content = 'hacked' WHERE id = $1`, args: [blockId] },
      { name: 'DELETE blocks', sql: `DELETE FROM blocks WHERE id = $1`, args: [blockId] },
      { name: 'UPDATE images', sql: `UPDATE images SET mime = 'text/plain' WHERE id = $1`, args: [imageId] },
      { name: 'DELETE images', sql: `DELETE FROM images WHERE id = $1`, args: [imageId] },
      { name: 'UPDATE page_shares', sql: `UPDATE page_shares SET permission = 'edit' WHERE id = $1`, args: [shareId] },
      { name: 'DELETE page_shares', sql: `DELETE FROM page_shares WHERE id = $1`, args: [shareId] },
      { name: 'UPDATE invites', sql: `UPDATE invites SET role = 'owner'::"Role" WHERE id = $1`, args: [inviteId] },
      { name: 'DELETE invites', sql: `DELETE FROM invites WHERE id = $1`, args: [inviteId] },
    ];

    for (const m of mutators) {
      let affected = 0;
      try {
        affected = await withIdentity(actor.userId, (tx) => tx.$executeRawUnsafe(m.sql, ...m.args));
      } catch (err) {
        assert.match(String(err), /row-level security|permission denied|42501/i, `${label} ${m.name}`);
        continue;
      }
      assert.equal(affected, 0, `${label} raw ${m.name} must affect 0 rows under RLS`);
    }
  }
});

test('BUG: viewer cannot read edit-share token via GET /pages/:id/share and escalate via anonymous share write', async () => {
  const owner = await registerActor(app, 'sh-api-owner');
  const viewer = await registerActor(app, 'sh-api-viewer');
  const ws = owner.workspaceId;
  await inviteAndAccept(app, owner, ws, viewer, 'viewer');

  const pageId = await createPageAs(app, owner, ws, 'Shared Edit Page');
  const blockId = await createBlockAs(app, owner, pageId, 'Original Content');

  const createShare = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(createShare.statusCode, 200, createShare.body);

  // Viewer must NOT receive the edit-share token from GET /pages/:id/share.
  const viewerShareRes = await app.inject({
    method: 'GET',
    url: `/pages/${pageId}/share`,
    headers: auth(viewer.token),
  });

  if (viewerShareRes.statusCode === 200) {
    const body = JSON.parse(viewerShareRes.body) as { shared?: boolean; token?: string };
    if (body.token) {
      // Prove the escalation: using the leaked token, the viewer can overwrite the page via anonymous write.
      const escalate = await app.inject({
        method: 'POST',
        url: `/share/${body.token}/blocks`,
        payload: {
          blockId,
          position: 'V',
          type: 'text',
          content: 'PWNED BY VIEWER',
        },
      });
      assert.fail(
        `BUG confirmed: viewer read edit-share token via GET /pages/:id/share and escalated via POST /share/:token/blocks (status ${escalate.statusCode})`,
      );
    }
  }
  assert.equal(viewerShareRes.statusCode, 403, `viewer GET /pages/:id/share should be 403, got ${viewerShareRes.statusCode}`);
});

test('BUG: viewer cannot read edit-share token via raw withIdentity SQL on page_shares', async () => {
  const owner = await registerActor(app, 'sh-sql-owner');
  const viewer = await registerActor(app, 'sh-sql-viewer');
  const ws = owner.workspaceId;
  await inviteAndAccept(app, owner, ws, viewer, 'viewer');

  const pageId = await createPageAs(app, owner, ws, 'SQL Shared Edit Page');
  const createShare = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(createShare.statusCode, 200, createShare.body);

  const rows = await withIdentity(viewer.userId, (tx) =>
    tx.$queryRawUnsafe<{ token: string; permission: string }[]>(
      `SELECT token, permission FROM page_shares WHERE page_id = $1`,
      pageId,
    ),
  );
  assert.equal(
    rows.length,
    0,
    `viewer must see 0 rows in page_shares via RLS, saw ${rows.length} (leaks edit-share token)`,
  );
});

test('BUG: admin cannot promote self to owner via raw withIdentity SQL on workspace_members', async () => {
  const owner = await registerActor(app, 'adm-self-owner');
  const admin = await registerActor(app, 'adm-self-admin');
  const ws = owner.workspaceId;
  await inviteAndAccept(app, owner, ws, admin, 'admin');

  let affected = 0;
  let rejected = false;
  try {
    affected = await withIdentity(admin.userId, (tx) =>
      tx.$executeRawUnsafe(
        `UPDATE workspace_members SET role = 'owner'::"Role" WHERE workspace_id = $1 AND user_id = $2`,
        ws,
        admin.userId,
      ),
    );
  } catch (err) {
    assert.match(String(err), /row-level security|permission denied|42501/i);
    rejected = true;
  }

  assert.ok(
    rejected || affected === 0,
    `admin promoted self to owner via raw SQL (affected=${affected}); RLS must refuse role='owner' writes by non-owners`,
  );
});

test('BUG: admin cannot demote an owner or insert an owner via raw withIdentity SQL on workspace_members', async () => {
  const owner = await registerActor(app, 'adm-dem-owner');
  const admin = await registerActor(app, 'adm-dem-admin');
  const accomplice = await registerActor(app, 'adm-dem-acc');
  const ws = owner.workspaceId;
  await inviteAndAccept(app, owner, ws, admin, 'admin');

  // 1) Admin attempts to demote the owner via raw SQL.
  let demoteAffected = 0;
  let demoteRejected = false;
  try {
    demoteAffected = await withIdentity(admin.userId, (tx) =>
      tx.$executeRawUnsafe(
        `UPDATE workspace_members SET role = 'viewer'::"Role" WHERE workspace_id = $1 AND user_id = $2`,
        ws,
        owner.userId,
      ),
    );
  } catch (err) {
    assert.match(String(err), /row-level security|permission denied|42501/i);
    demoteRejected = true;
  }
  assert.ok(
    demoteRejected || demoteAffected === 0,
    `admin demoted an owner via raw SQL (affected=${demoteAffected}); RLS must protect owner rows`,
  );

  // 2) Admin attempts to INSERT a new owner row via raw SQL.
  await assert.rejects(
    () =>
      withIdentity(admin.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner'::"Role")`,
          ws,
          accomplice.userId,
        ),
      ),
    /row-level security|permission denied|42501/i,
    'admin must not be able to INSERT an owner row into workspace_members via raw SQL',
  );
});

test('BUG: admin cannot delete the last owner via raw withIdentity SQL on workspace_members', async () => {
  const owner = await registerActor(app, 'adm-del-owner');
  const admin = await registerActor(app, 'adm-del-admin');
  const ws = owner.workspaceId;
  await inviteAndAccept(app, owner, ws, admin, 'admin');

  let affected = 0;
  let rejected = false;
  try {
    affected = await withIdentity(admin.userId, (tx) =>
      tx.$executeRawUnsafe(
        `DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
        ws,
        owner.userId,
      ),
    );
  } catch (err) {
    assert.match(String(err), /row-level security|permission denied|42501/i);
    rejected = true;
  }

  assert.ok(
    rejected || affected === 0,
    `admin deleted the last owner via raw SQL (affected=${affected}); RLS must refuse deleting owner rows`,
  );
});

test('BUG: concurrent demotion of two owners via Promise.all must never leave zero owners', async () => {
  // Run multiple fresh workspaces to reliably catch the non-atomic ownerCount TOCTOU race.
  for (let round = 0; round < 5; round++) {
    const owner1 = await registerActor(app, `race-dem-o1-${round}`);
    const owner2 = await registerActor(app, `race-dem-o2-${round}`);
    const ws = owner1.workspaceId;
    await inviteAndAccept(app, owner1, ws, owner2, 'owner');

    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'PUT',
        url: `/workspaces/${ws}/members/${owner2.userId}/role`,
        headers: auth(owner1.token),
        payload: { role: 'editor' },
      }),
      app.inject({
        method: 'PUT',
        url: `/workspaces/${ws}/members/${owner1.userId}/role`,
        headers: auth(owner2.token),
        payload: { role: 'editor' },
      }),
    ]);

    const res = await superC.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1 AND role = 'owner'`,
      [ws],
    );
    const remainingOwners = res.rows[0].n;
    assert.ok(
      remainingOwners >= 1,
      `round ${round}: concurrent demotion left ${remainingOwners} owners (statuses: ${r1.statusCode}, ${r2.statusCode})`,
    );
  }
});

test('BUG: concurrent removal of two owners via Promise.all must never leave zero owners', async () => {
  for (let round = 0; round < 5; round++) {
    const owner1 = await registerActor(app, `race-rem-o1-${round}`);
    const owner2 = await registerActor(app, `race-rem-o2-${round}`);
    const ws = owner1.workspaceId;
    await inviteAndAccept(app, owner1, ws, owner2, 'owner');

    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/workspaces/${ws}/members/${owner2.userId}`,
        headers: auth(owner1.token),
      }),
      app.inject({
        method: 'DELETE',
        url: `/workspaces/${ws}/members/${owner1.userId}`,
        headers: auth(owner2.token),
      }),
    ]);

    const res = await superC.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1 AND role = 'owner'`,
      [ws],
    );
    const remainingOwners = res.rows[0].n;
    assert.ok(
      remainingOwners >= 1,
      `round ${round}: concurrent removal left ${remainingOwners} owners (statuses: ${r1.statusCode}, ${r2.statusCode})`,
    );
  }
});

test('editor cannot grant roles via member role update or invites', async () => {
  const owner = await registerActor(app, 'ed-grant-owner');
  const editor = await registerActor(app, 'ed-grant-editor');
  const viewer = await registerActor(app, 'ed-grant-viewer');
  const ws = owner.workspaceId;

  await inviteAndAccept(app, owner, ws, editor, 'editor');
  await inviteAndAccept(app, owner, ws, viewer, 'viewer');

  for (const role of ['viewer', 'commenter', 'editor', 'admin', 'owner'] as const) {
    const roleRes = await app.inject({
      method: 'PUT',
      url: `/workspaces/${ws}/members/${viewer.userId}/role`,
      headers: auth(editor.token),
      payload: { role },
    });
    assert.equal(roleRes.statusCode, 403, `editor PUT role=${role} expected 403, got ${roleRes.statusCode}`);
    assert.deepEqual(JSON.parse(roleRes.body), { error: 'forbidden' });

    const invRes = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: auth(editor.token),
      payload: { workspaceId: ws, email: `ed-inv-${role}@example.com`, role },
    });
    assert.equal(invRes.statusCode, 403, `editor POST /invites role=${role} expected 403, got ${invRes.statusCode}`);
    assert.deepEqual(JSON.parse(invRes.body), { error: 'forbidden' });
  }
});

test('role demotion takes effect immediately on the next request with the same Bearer token', async () => {
  const owner = await registerActor(app, 'imm-owner');
  const member = await registerActor(app, 'imm-member');
  const ws = owner.workspaceId;

  await inviteAndAccept(app, owner, ws, member, 'editor');
  const pageId = await createPageAs(app, member, ws, 'Before Demotion');
  const blockId = await createBlockAs(app, member, pageId, 'Initial text');

  // Demote editor -> viewer.
  const demote = await app.inject({
    method: 'PUT',
    url: `/workspaces/${ws}/members/${member.userId}/role`,
    headers: auth(owner.token),
    payload: { role: 'viewer' },
  });
  assert.equal(demote.statusCode, 200, demote.body);

  // Immediately on the very next request with the SAME token, all write actions fail with 403.
  const writePage = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(member.token),
    payload: { workspaceId: ws, title: 'After Demotion' },
  });
  assert.equal(writePage.statusCode, 403, writePage.body);

  const patchBlock = await app.inject({
    method: 'PATCH',
    url: `/blocks/${blockId}`,
    headers: auth(member.token),
    payload: { content: 'After Demotion' },
  });
  assert.equal(patchBlock.statusCode, 403, patchBlock.body);

  const sharePage = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(member.token),
    payload: { permission: 'view' },
  });
  assert.equal(sharePage.statusCode, 403, sharePage.body);

  const aiCall = await app.inject({
    method: 'POST',
    url: '/ai/generate',
    headers: auth(member.token),
    payload: { action: 'summarize', text: 'After Demotion', workspaceId: ws },
  });
  assert.equal(aiCall.statusCode, 403, aiCall.body);

  // Read still works as viewer.
  const readPage = await app.inject({
    method: 'GET',
    url: `/pages/${pageId}`,
    headers: auth(member.token),
  });
  assert.equal(readPage.statusCode, 200, readPage.body);
});
