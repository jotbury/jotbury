// Jotbury — QA1 adversarial integration tests: multi-tenant isolation & sessions.
//
// Proves cross-workspace isolation (404, never 403, never data), anonymous share
// scoping, cross-workspace FK injection under RLS, and removed-member refresh
// token invalidation. Tests titled "BUG:" assert the intended security invariant
// and are expected to FAIL today.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  refreshToken: string;
  workspaceId: string;
}

const BOUNDARY = 'jotburyqatenancyboundary42';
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
  const email = `qaten-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123!', name: `Ten ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as {
    accessToken: string;
    refreshToken: string;
    user: { id: string };
  };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200, `list workspaces ${label}: ${wsRes.body}`);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    refreshToken: body.refreshToken,
    workspaceId: workspaces[0].id,
  };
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

async function uploadImageAs(app: App, actor: Actor, pageId: string, pngBytes: Buffer): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/images`,
    headers: {
      ...auth(actor.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('img.png', pngBytes),
  });
  assert.equal(res.statusCode, 200, `uploadImage: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-qa-tenancy-img-'));
const prevImageDir = process.env.IMAGE_DIR;
const prevHelixUrl = process.env.HELIX_URL;

let app: App;
let helix: { url: string; close: () => void };
let PNG_BYTES: Buffer;

before(async () => {
  process.env.IMAGE_DIR = IMAGE_DIR;
  helix = await startMockHelix();
  process.env.HELIX_URL = helix.url;

  PNG_BYTES = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 100, g: 50, b: 180 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  app = buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
  helix?.close();
  if (prevImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = prevImageDir;
  if (prevHelixUrl === undefined) delete process.env.HELIX_URL;
  else process.env.HELIX_URL = prevHelixUrl;
  fs.rmSync(IMAGE_DIR, { recursive: true, force: true });
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('user from workspace B gets 404 (never 403, never data) on every route taking a workspace A id', async () => {
  const ownerA = await registerActor(app, 'a-owner');
  const memberA = await registerActor(app, 'a-member');
  const attackerB = await registerActor(app, 'b-attacker');

  const wsA = ownerA.workspaceId;
  const secretTitle = 'TOPSECRET_WORKSPACE_A_TITLE';
  const secretContent = 'TOPSECRET_WORKSPACE_A_BODY';

  // Add memberA to wsA.
  const invMember = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(ownerA.token),
    payload: { workspaceId: wsA, email: memberA.email, role: 'editor' },
  });
  assert.equal(invMember.statusCode, 200, invMember.body);
  const memberInviteToken = await mailedInviteToken(invMember);
  const accMember = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(memberA.token),
    payload: { token: memberInviteToken },
  });
  assert.equal(accMember.statusCode, 200, accMember.body);

  // Create a pending invite in wsA for someone else.
  const pendingInv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(ownerA.token),
    payload: { workspaceId: wsA, email: `third-${Date.now().toString(36)}@example.com`, role: 'viewer' },
  });
  assert.equal(pendingInv.statusCode, 200, pendingInv.body);
  // The link of an invite for a new address is emailed, never returned: read the token the way the mailbox would hold it.
  const pendingInviteId = (JSON.parse(pendingInv.body) as { id: string }).id;
  const pendingToken = (
    await withIdentity(ownerA.userId, (tx) =>
      tx.invite.findUniqueOrThrow({ where: { id: pendingInviteId }, select: { token: true } }),
    )
  ).token;

  const pageA = await createPageAs(app, ownerA, wsA, secretTitle);
  const blockA = await createBlockAs(app, ownerA, pageA, secretContent);
  const imageA = await uploadImageAs(app, ownerA, pageA, PNG_BYTES);

  const shareA = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/share`,
    headers: auth(ownerA.token),
    payload: { permission: 'view' },
  });
  assert.equal(shareA.statusCode, 200, shareA.body);
  const shareTokenA = (JSON.parse(shareA.body) as { token: string }).token;

  const probes: Array<{ name: string; res: { statusCode: number; body: string } }> = [
    // Pages
    {
      name: 'GET /pages?workspaceId=wsA',
      res: await app.inject({ method: 'GET', url: `/pages?workspaceId=${wsA}`, headers: auth(attackerB.token) }),
    },
    {
      name: 'POST /pages (wsA)',
      res: await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(attackerB.token),
        payload: { workspaceId: wsA, title: 'Cross-tenant create' },
      }),
    },
    {
      name: 'GET /pages/:pageA',
      res: await app.inject({ method: 'GET', url: `/pages/${pageA}`, headers: auth(attackerB.token) }),
    },
    {
      name: 'PATCH /pages/:pageA',
      res: await app.inject({
        method: 'PATCH',
        url: `/pages/${pageA}`,
        headers: auth(attackerB.token),
        payload: { title: 'Cross-tenant patch' },
      }),
    },
    {
      name: 'DELETE /pages/:pageA',
      res: await app.inject({ method: 'DELETE', url: `/pages/${pageA}`, headers: auth(attackerB.token) }),
    },
    // Blocks
    {
      name: 'GET /pages/:pageA/blocks',
      res: await app.inject({ method: 'GET', url: `/pages/${pageA}/blocks`, headers: auth(attackerB.token) }),
    },
    {
      name: 'POST /blocks (pageA)',
      res: await app.inject({
        method: 'POST',
        url: '/blocks',
        headers: auth(attackerB.token),
        payload: { pageId: pageA, type: 'text', content: 'Cross-tenant block' },
      }),
    },
    {
      name: 'GET /blocks/:blockA/version',
      res: await app.inject({ method: 'GET', url: `/blocks/${blockA}/version`, headers: auth(attackerB.token) }),
    },
    {
      name: 'PATCH /blocks/:blockA',
      res: await app.inject({
        method: 'PATCH',
        url: `/blocks/${blockA}`,
        headers: auth(attackerB.token),
        payload: { content: 'Cross-tenant edit' },
      }),
    },
    {
      name: 'DELETE /blocks/:blockA',
      res: await app.inject({ method: 'DELETE', url: `/blocks/${blockA}`, headers: auth(attackerB.token) }),
    },
    // Images
    {
      name: 'POST /pages/:pageA/images',
      res: await app.inject({
        method: 'POST',
        url: `/pages/${pageA}/images`,
        headers: {
          ...auth(attackerB.token),
          'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
        },
        payload: multipartBody('cross.png', PNG_BYTES),
      }),
    },
    {
      name: 'GET /images/:imageA',
      res: await app.inject({ method: 'GET', url: `/images/${imageA}`, headers: auth(attackerB.token) }),
    },
    // Authenticated shares
    {
      name: 'GET /pages/:pageA/share',
      res: await app.inject({ method: 'GET', url: `/pages/${pageA}/share`, headers: auth(attackerB.token) }),
    },
    {
      name: 'POST /pages/:pageA/share',
      res: await app.inject({
        method: 'POST',
        url: `/pages/${pageA}/share`,
        headers: auth(attackerB.token),
        payload: { permission: 'edit' },
      }),
    },
    {
      name: 'DELETE /pages/:pageA/share',
      res: await app.inject({ method: 'DELETE', url: `/pages/${pageA}/share`, headers: auth(attackerB.token) }),
    },
    // Search
    {
      name: 'GET /search?workspaceId=wsA',
      res: await app.inject({
        method: 'GET',
        url: `/search?workspaceId=${wsA}&q=TOPSECRET`,
        headers: auth(attackerB.token),
      }),
    },
    // Audit
    {
      name: 'GET /workspaces/:wsA/audit',
      res: await app.inject({ method: 'GET', url: `/workspaces/${wsA}/audit`, headers: auth(attackerB.token) }),
    },
    // AI
    {
      name: 'POST /ai/generate (workspaceId=wsA)',
      res: await app.inject({
        method: 'POST',
        url: '/ai/generate',
        headers: auth(attackerB.token),
        payload: { action: 'summarize', text: 'cross-tenant ai', workspaceId: wsA },
      }),
    },
    // Members & invites
    {
      name: 'GET /workspaces/:wsA/members',
      res: await app.inject({ method: 'GET', url: `/workspaces/${wsA}/members`, headers: auth(attackerB.token) }),
    },
    {
      name: 'PUT /workspaces/:wsA/members/:memberA/role',
      res: await app.inject({
        method: 'PUT',
        url: `/workspaces/${wsA}/members/${memberA.userId}/role`,
        headers: auth(attackerB.token),
        payload: { role: 'viewer' },
      }),
    },
    {
      name: 'DELETE /workspaces/:wsA/members/:memberA',
      res: await app.inject({
        method: 'DELETE',
        url: `/workspaces/${wsA}/members/${memberA.userId}`,
        headers: auth(attackerB.token),
      }),
    },
    {
      name: 'POST /invites (wsA)',
      res: await app.inject({
        method: 'POST',
        url: '/invites',
        headers: auth(attackerB.token),
        payload: { workspaceId: wsA, email: attackerB.email, role: 'owner' },
      }),
    },
    {
      name: 'POST /invites/accept (wrong recipient)',
      res: await app.inject({
        method: 'POST',
        url: '/invites/accept',
        headers: auth(attackerB.token),
        payload: { token: pendingToken },
      }),
    },
  ];

  for (const p of probes) {
    assert.equal(p.res.statusCode, 404, `${p.name} must return 404 (never 403), got ${p.res.statusCode}: ${p.res.body}`);
    assert.equal(p.res.body.includes(secretTitle), false, `${p.name} must never leak title`);
    assert.equal(p.res.body.includes(secretContent), false, `${p.name} must never leak content`);
    assert.equal(p.res.body.includes(shareTokenA), false, `${p.name} must never leak share token`);
  }
});

test('BUG: raw withIdentity SQL INSERT into blocks with attacker workspace_id and victim page_id must be rejected', async () => {
  const victim = await registerActor(app, 'fk-blk-victim');
  const attacker = await registerActor(app, 'fk-blk-attacker');

  const victimPageId = await createPageAs(app, victim, victim.workspaceId, 'Victim Shared Page');
  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${victimPageId}/share`,
    headers: auth(victim.token),
    payload: { permission: 'view' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token } = JSON.parse(shareRes.body) as { token: string };

  // Attacker learns victim's page_id through the public share endpoint.
  const pubRes = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(pubRes.statusCode, 200, pubRes.body);
  const leakedPageId = (JSON.parse(pubRes.body) as { page: { id: string } }).page.id;
  assert.equal(leakedPageId, victimPageId);

  // Attacker attempts to insert a block pointing to victim's page_id with attacker's own workspace_id.
  await assert.rejects(
    () =>
      withIdentity(attacker.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO blocks (id, page_id, workspace_id, position, type, content, created_by)
           VALUES ($1, $2, $3, 'Z', 'text', 'cross-workspace injected block', $4)`,
          crypto.randomUUID(),
          leakedPageId,
          attacker.workspaceId,
          attacker.userId,
        ),
      ),
    /row-level security|foreign key|violates|42501|23503/i,
    'Postgres must reject inserting a block whose page_id belongs to another workspace',
  );
});

test('BUG: raw withIdentity SQL INSERT into images with attacker workspace_id and victim page_id must be rejected', async () => {
  const victim = await registerActor(app, 'fk-img-victim');
  const attacker = await registerActor(app, 'fk-img-attacker');

  const victimPageId = await createPageAs(app, victim, victim.workspaceId, 'Victim Image Page');

  await assert.rejects(
    () =>
      withIdentity(attacker.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO images (id, workspace_id, page_id, mime, ext, size_bytes, sha256, created_by)
           VALUES ($1, $2, $3, 'image/png', 'png', 10, $4, $5)`,
          crypto.randomUUID(),
          attacker.workspaceId,
          victimPageId,
          '0'.repeat(64),
          attacker.userId,
        ),
      ),
    /row-level security|foreign key|violates|42501|23503/i,
    'Postgres must reject inserting an image whose page_id belongs to another workspace',
  );
});

test('anonymous share endpoints never return or mutate data of another page than the token page', async () => {
  const ownerA = await registerActor(app, 'anon-owner-a');
  const ownerB = await registerActor(app, 'anon-owner-b');

  const sharedPage = await createPageAs(app, ownerA, ownerA.workspaceId, 'Public Shared Page');
  const sharedBlock = await createBlockAs(app, ownerA, sharedPage, 'Public Block Content');
  const sharedImage = await uploadImageAs(app, ownerA, sharedPage, PNG_BYTES);

  const siblingPage = await createPageAs(app, ownerA, ownerA.workspaceId, 'PRIVATE_SIBLING_PAGE');
  const siblingBlock = await createBlockAs(app, ownerA, siblingPage, 'PRIVATE_SIBLING_BLOCK');
  const siblingImage = await uploadImageAs(app, ownerA, siblingPage, PNG_BYTES);

  const otherWsPage = await createPageAs(app, ownerB, ownerB.workspaceId, 'OTHER_WORKSPACE_PAGE');
  const otherWsBlock = await createBlockAs(app, ownerB, otherWsPage, 'OTHER_WORKSPACE_BLOCK');
  const otherWsImage = await uploadImageAs(app, ownerB, otherWsPage, PNG_BYTES);

  const shRes = await app.inject({
    method: 'POST',
    url: `/pages/${sharedPage}/share`,
    headers: auth(ownerA.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shRes.statusCode, 200, shRes.body);
  const { token } = JSON.parse(shRes.body) as { token: string };

  // 1) GET /share/:token returns ONLY sharedPage and sharedBlock.
  const pub = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(pub.statusCode, 200, pub.body);
  const pubBody = JSON.parse(pub.body) as { page: { id: string }; blocks: { id: string }[] };
  assert.equal(pubBody.page.id, sharedPage);
  assert.deepEqual(
    pubBody.blocks.map((b) => b.id),
    [sharedBlock],
  );
  assert.equal(pub.body.includes('PRIVATE_SIBLING'), false);
  assert.equal(pub.body.includes('OTHER_WORKSPACE'), false);

  // 2) GET /p/:token/images/:id serves sharedImage, 404s siblingImage and otherWsImage.
  const okImg = await app.inject({ method: 'GET', url: `/p/${token}/images/${sharedImage}` });
  assert.equal(okImg.statusCode, 200);
  const sibImg = await app.inject({ method: 'GET', url: `/p/${token}/images/${siblingImage}` });
  assert.equal(sibImg.statusCode, 404, `sibling image via token must 404, got ${sibImg.statusCode}`);
  const othImg = await app.inject({ method: 'GET', url: `/p/${token}/images/${otherWsImage}` });
  assert.equal(othImg.statusCode, 404, `other-workspace image via token must 404, got ${othImg.statusCode}`);

  // 3) POST /share/:token/blocks with another page's blockId must leave it untouched.
  //    Pen test 2026-11-29 L4: foreign and unknown ids answer identically (no oracle).
  for (const targetBlock of [siblingBlock, otherWsBlock, 'unknown']) {
    const overwrite = await app.inject({
      method: 'POST',
      url: `/share/${token}/blocks`,
      payload: {
        blockId: targetBlock,
        position: 'V',
        type: 'text',
        content: 'OVERWRITTEN_VIA_OTHER_SHARE',
      },
    });
    assert.deepEqual([overwrite.statusCode, overwrite.body], [409, '{"error":"conflict","stored":null}'], targetBlock);
  }

  // 4) DELETE /share/:token/blocks/:blockId for another page's block must leave it intact.
  await app.inject({ method: 'DELETE', url: `/share/${token}/blocks/${siblingBlock}` });
  await app.inject({ method: 'DELETE', url: `/share/${token}/blocks/${otherWsBlock}` });

  const sibBlocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${siblingPage}/blocks`,
    headers: auth(ownerA.token),
  });
  assert.equal(sibBlocksRes.statusCode, 200);
  const sibBlocks = JSON.parse(sibBlocksRes.body) as { id: string; content: string }[];
  assert.equal(sibBlocks.length, 1);
  assert.equal(sibBlocks[0].content, 'PRIVATE_SIBLING_BLOCK');

  const othBlocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${otherWsPage}/blocks`,
    headers: auth(ownerB.token),
  });
  assert.equal(othBlocksRes.statusCode, 200);
  const othBlocks = JSON.parse(othBlocksRes.body) as { id: string; content: string }[];
  assert.equal(othBlocks.length, 1);
  assert.equal(othBlocks[0].content, 'OTHER_WORKSPACE_BLOCK');
});

test('BUG: refresh token fails after a member is removed from a workspace', async () => {
  const owner = await registerActor(app, 'rem-ref-owner');
  const member = await registerActor(app, 'rem-ref-member');
  const ws = owner.workspaceId;

  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.token),
    payload: { workspaceId: ws, email: member.email, role: 'editor' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(member.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, acc.body);

  // Remove the member from the workspace.
  const rem = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${ws}/members/${member.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(rem.statusCode, 200, rem.body);

  // Member's existing refresh token must no longer be accepted.
  const refRes = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    payload: { refreshToken: member.refreshToken },
  });
  assert.equal(
    refRes.statusCode,
    401,
    `removed member's refresh token should fail with 401, got ${refRes.statusCode}: ${refRes.body}`,
  );
});
