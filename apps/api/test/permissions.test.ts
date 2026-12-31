// Jotbury — Stream S2 workspace role enforcement tests.
//
// Proves role enforcement at BOTH layers:
//   1. API layer: generated role x action matrix (200 vs 403 {error:'forbidden'} vs 404 for outsider),
//      plus owner-only / last-owner rules, immediate role-change effect, and AI workspace checks.
//   2. Database layer (RLS): direct Prisma transactions via withIdentity proving Postgres itself
//      refuses unauthorized writes on pages, blocks, images, page_shares, invites, and
//      workspace_members even if a route forgot its middleware check.
//   3. Regression: anonymous share flows (view, edit, share_upsert_block, share_get_image) still
//      work with RLS enabled on page_shares.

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
import { ACTIONS, ROLES, can, type Action, type Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  personalWorkspaceId: string;
}

const BOUNDARY = 'jotburypermsboundary99';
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

function startMockHelix(response = 'AI-OK'): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: response } }] }));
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
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `perm-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Perm ${label}` },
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
    personalWorkspaceId: workspaces[0].id,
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

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-perms-images-'));
const prevImageDir = process.env.IMAGE_DIR;
const prevHelixUrl = process.env.HELIX_URL;

let app: App;
let helix: { url: string; close: () => void };
let PNG_BYTES: Buffer;

let wsA: string;
let wsB: string;
let actors: Record<Role, Actor>;
let outsider: Actor;
let seedPageA: string;
let seedBlockA: string;
let seedImageA: string;
let seedPageB: string;

before(async () => {
  process.env.IMAGE_DIR = IMAGE_DIR;
  helix = await startMockHelix();
  process.env.HELIX_URL = helix.url;

  PNG_BYTES = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 20, g: 80, b: 140 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  app = buildApp();
  await app.ready();

  const owner = await registerActor(app, 'owner');
  const admin = await registerActor(app, 'admin');
  const editor = await registerActor(app, 'editor');
  const commenter = await registerActor(app, 'commenter');
  const viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  wsA = owner.personalWorkspaceId;
  wsB = outsider.personalWorkspaceId;

  await inviteAndAccept(app, owner, wsA, admin, 'admin');
  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');

  actors = { owner, admin, editor, commenter, viewer };

  seedPageA = await createPageAs(app, owner, wsA, 'Seed Page A');
  seedBlockA = await createBlockAs(app, owner, seedPageA, 'Seed Block A');

  const imgRes = await app.inject({
    method: 'POST',
    url: `/pages/${seedPageA}/images`,
    headers: {
      ...auth(owner.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('seed.png', PNG_BYTES),
  });
  assert.equal(imgRes.statusCode, 200, `seed image: ${imgRes.body}`);
  seedImageA = (JSON.parse(imgRes.body) as { id: string }).id;

  seedPageB = await createPageAs(app, outsider, wsB, 'Seed Page B');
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

test('can() capability table matches the exact role specification', () => {
  const expected: Record<Action, Record<Role, boolean>> = {
    'content.write': { owner: true, admin: true, editor: true, commenter: false, viewer: false },
    'comment.write': { owner: true, admin: true, editor: true, commenter: true, viewer: false },
    'share.manage': { owner: true, admin: true, editor: true, commenter: false, viewer: false },
    'ai.use': { owner: true, admin: true, editor: true, commenter: false, viewer: false },
    'members.manage': { owner: true, admin: true, editor: false, commenter: false, viewer: false },
    'owner.grant': { owner: true, admin: false, editor: false, commenter: false, viewer: false },
    'workspace.delete': { owner: true, admin: false, editor: false, commenter: false, viewer: false },
  };
  for (const action of ACTIONS) {
    assert.equal(can(null, action), false, `null role must be denied ${action}`);
    for (const role of ROLES) {
      assert.equal(can(role, action), expected[action][role], `can(${role}, ${action})`);
    }
  }
});

type ActorKey = Role | 'outsider';
const ALL_ACTORS: ActorKey[] = [...ROLES, 'outsider'];

function actorFor(key: ActorKey): Actor {
  return key === 'outsider' ? outsider : actors[key];
}

function assertExpectedStatus(
  res: { statusCode: number; body: string },
  actorKey: ActorKey,
  allowedRoles: ReadonlySet<Role>,
  label: string,
) {
  if (actorKey === 'outsider') {
    assert.equal(res.statusCode, 404, `${label} [outsider] expected 404, got ${res.statusCode}: ${res.body}`);
    return;
  }
  if (allowedRoles.has(actorKey)) {
    assert.ok(
      res.statusCode >= 200 && res.statusCode < 300,
      `${label} [${actorKey}] expected 2xx, got ${res.statusCode}: ${res.body}`,
    );
  } else {
    assert.equal(res.statusCode, 403, `${label} [${actorKey}] expected 403, got ${res.statusCode}: ${res.body}`);
    assert.deepEqual(JSON.parse(res.body), { error: 'forbidden' }, `${label} [${actorKey}] 403 body`);
  }
}

const ALL_MEMBERS = new Set<Role>(['owner', 'admin', 'editor', 'commenter', 'viewer']);
const WRITERS = new Set<Role>(['owner', 'admin', 'editor']);
const MANAGERS = new Set<Role>(['owner', 'admin']);
const OWNERS = new Set<Role>(['owner']);

interface MatrixCase {
  name: string;
  allowed: ReadonlySet<Role>;
  run: (actor: Actor, key: ActorKey) => Promise<{ statusCode: number; body: string }>;
}

const MATRIX: MatrixCase[] = [
  {
    name: 'GET /pages (list pages)',
    allowed: ALL_MEMBERS,
    run: (actor) => app.inject({ method: 'GET', url: `/pages?workspaceId=${wsA}`, headers: auth(actor.token) }),
  },
  {
    name: 'GET /pages/:id (read page)',
    allowed: ALL_MEMBERS,
    run: (actor) => app.inject({ method: 'GET', url: `/pages/${seedPageA}`, headers: auth(actor.token) }),
  },
  {
    name: 'GET /pages/:pageId/blocks (read blocks)',
    allowed: ALL_MEMBERS,
    run: (actor) => app.inject({ method: 'GET', url: `/pages/${seedPageA}/blocks`, headers: auth(actor.token) }),
  },
  {
    name: 'GET /images/:id (read image)',
    allowed: ALL_MEMBERS,
    run: (actor) => app.inject({ method: 'GET', url: `/images/${seedImageA}`, headers: auth(actor.token) }),
  },
  {
    name: 'GET /workspaces/:id/members (list members)',
    allowed: ALL_MEMBERS,
    run: (actor) => app.inject({ method: 'GET', url: `/workspaces/${wsA}/members`, headers: auth(actor.token) }),
  },
  {
    name: 'POST /pages (create page)',
    allowed: WRITERS,
    run: (actor, key) =>
      app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(actor.token),
        payload: { workspaceId: wsA, title: `Matrix page by ${key}` },
      }),
  },
  {
    name: 'PATCH /pages/:id (update page)',
    allowed: WRITERS,
    run: (actor, key) =>
      app.inject({
        method: 'PATCH',
        url: `/pages/${seedPageA}`,
        headers: auth(actor.token),
        payload: { title: `Updated by ${key}` },
      }),
  },
  {
    name: 'DELETE /pages/:id (delete page)',
    allowed: WRITERS,
    run: async (actor, key) => {
      const disposable = await createPageAs(app, actors.owner, wsA, `Del target ${key}`);
      return app.inject({ method: 'DELETE', url: `/pages/${disposable}`, headers: auth(actor.token) });
    },
  },
  {
    name: 'POST /blocks (create block)',
    allowed: WRITERS,
    run: (actor, key) =>
      app.inject({
        method: 'POST',
        url: '/blocks',
        headers: auth(actor.token),
        payload: { pageId: seedPageA, type: 'text', content: `Block by ${key}` },
      }),
  },
  {
    name: 'PATCH /blocks/:id (update block)',
    allowed: WRITERS,
    run: (actor, key) =>
      app.inject({
        method: 'PATCH',
        url: `/blocks/${seedBlockA}`,
        headers: auth(actor.token),
        payload: { content: `Edited by ${key}` },
      }),
  },
  {
    name: 'DELETE /blocks/:id (delete block)',
    allowed: WRITERS,
    run: async (actor, key) => {
      const disposable = await createBlockAs(app, actors.owner, seedPageA, `Del block ${key}`);
      return app.inject({ method: 'DELETE', url: `/blocks/${disposable}`, headers: auth(actor.token) });
    },
  },
  {
    name: 'POST /pages/:pageId/images (upload image)',
    allowed: WRITERS,
    run: (actor, key) =>
      app.inject({
        method: 'POST',
        url: `/pages/${seedPageA}/images`,
        headers: {
          ...auth(actor.token),
          'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
        },
        payload: multipartBody(`matrix-${key}.png`, PNG_BYTES),
      }),
  },
  {
    name: 'POST /pages/:id/share (create/change share)',
    allowed: WRITERS,
    run: (actor) =>
      app.inject({
        method: 'POST',
        url: `/pages/${seedPageA}/share`,
        headers: auth(actor.token),
        payload: { permission: 'view' },
      }),
  },
  {
    name: 'DELETE /pages/:id/share (revoke share)',
    allowed: WRITERS,
    run: async (actor, key) => {
      const disposable = await createPageAs(app, actors.owner, wsA, `Share revoke ${key}`);
      await app.inject({
        method: 'POST',
        url: `/pages/${disposable}/share`,
        headers: auth(actors.owner.token),
        payload: { permission: 'view' },
      });
      return app.inject({ method: 'DELETE', url: `/pages/${disposable}/share`, headers: auth(actor.token) });
    },
  },
  {
    name: 'POST /ai/generate (with workspaceId)',
    allowed: WRITERS,
    run: (actor) =>
      app.inject({
        method: 'POST',
        url: '/ai/generate',
        headers: auth(actor.token),
        payload: { action: 'summarize', text: 'Short note', workspaceId: wsA },
      }),
  },
  {
    name: 'POST /invites (invite editor)',
    allowed: MANAGERS,
    run: (actor, key) =>
      app.inject({
        method: 'POST',
        url: '/invites',
        headers: auth(actor.token),
        payload: { workspaceId: wsA, email: `inv-${key}-${Date.now()}@example.com`, role: 'editor' },
      }),
  },
  {
    name: 'PUT /workspaces/:id/members/:memberUserId/role (change non-owner role)',
    allowed: MANAGERS,
    run: async (actor, key) => {
      const temp = await registerActor(app, `role-target-${key}`);
      await inviteAndAccept(app, actors.owner, wsA, temp, 'viewer');
      return app.inject({
        method: 'PUT',
        url: `/workspaces/${wsA}/members/${temp.userId}/role`,
        headers: auth(actor.token),
        payload: { role: 'commenter' },
      });
    },
  },
  {
    name: 'DELETE /workspaces/:id/members/:memberUserId (remove non-owner)',
    allowed: MANAGERS,
    run: async (actor, key) => {
      const temp = await registerActor(app, `rem-target-${key}`);
      await inviteAndAccept(app, actors.owner, wsA, temp, 'viewer');
      return app.inject({
        method: 'DELETE',
        url: `/workspaces/${wsA}/members/${temp.userId}`,
        headers: auth(actor.token),
      });
    },
  },
  {
    name: 'POST /invites with role=owner (grant owner)',
    allowed: OWNERS,
    run: (actor, key) =>
      app.inject({
        method: 'POST',
        url: '/invites',
        headers: auth(actor.token),
        payload: { workspaceId: wsA, email: `inv-own-${key}-${Date.now()}@example.com`, role: 'owner' },
      }),
  },
  {
    name: 'PUT /workspaces/:id/members/:memberUserId/role with role=owner (grant owner)',
    allowed: OWNERS,
    run: async (actor, key) => {
      const temp = await registerActor(app, `grant-own-${key}`);
      await inviteAndAccept(app, actors.owner, wsA, temp, 'editor');
      const res = await app.inject({
        method: 'PUT',
        url: `/workspaces/${wsA}/members/${temp.userId}/role`,
        headers: auth(actor.token),
        payload: { role: 'owner' },
      });
      if (res.statusCode === 200) {
        // Clean up extra owner so workspace state stays clean.
        await app.inject({
          method: 'DELETE',
          url: `/workspaces/${wsA}/members/${temp.userId}`,
          headers: auth(actors.owner.token),
        });
      }
      return res;
    },
  },
];

for (const c of MATRIX) {
  test(`HTTP matrix: ${c.name}`, async () => {
    for (const key of ALL_ACTORS) {
      const res = await c.run(actorFor(key), key);
      assertExpectedStatus(res, key, c.allowed, c.name);
    }
  });
}

test('AI requires workspaceId (400 when omitted) and checks write access in that workspace only', async () => {
  // Omitting workspaceId is always 400 — even for an owner/editor.
  const omittedEditor = await app.inject({
    method: 'POST',
    url: '/ai/generate',
    headers: auth(actors.editor.token),
    payload: { action: 'summarize', text: 'Missing workspaceId' },
  });
  assert.equal(omittedEditor.statusCode, 400, `editor AI without workspaceId: ${omittedEditor.body}`);

  const omittedViewer = await app.inject({
    method: 'POST',
    url: '/ai/generate',
    headers: auth(actors.viewer.token),
    payload: { action: 'summarize', text: 'Missing workspaceId' },
  });
  assert.equal(omittedViewer.statusCode, 400, `viewer AI without workspaceId: ${omittedViewer.body}`);

  // actors.viewer owns their personal workspace, so they CAN use AI there,
  // but CANNOT use AI on wsA where they are only a viewer.
  const allowedOwn = await app.inject({
    method: 'POST',
    url: '/ai/generate',
    headers: auth(actors.viewer.token),
    payload: { action: 'summarize', text: 'Allowed in own workspace', workspaceId: actors.viewer.personalWorkspaceId },
  });
  assert.equal(allowedOwn.statusCode, 200, `viewer AI on own workspace: ${allowedOwn.body}`);

  const deniedViewerWs = await app.inject({
    method: 'POST',
    url: '/ai/generate',
    headers: auth(actors.viewer.token),
    payload: { action: 'summarize', text: 'Blocked in viewer workspace', workspaceId: wsA },
  });
  assert.equal(deniedViewerWs.statusCode, 403, `viewer AI on wsA: ${deniedViewerWs.body}`);
  assert.deepEqual(JSON.parse(deniedViewerWs.body), { error: 'forbidden' });
});

test('owner protection: last-owner cannot be demoted or removed; admin cannot demote or remove any owner', async () => {
  // 1) Last-owner protection on solo workspace.
  const solo = await registerActor(app, 'solo');
  const selfDemote = await app.inject({
    method: 'PUT',
    url: `/workspaces/${solo.personalWorkspaceId}/members/${solo.userId}/role`,
    headers: auth(solo.token),
    payload: { role: 'admin' },
  });
  assert.equal(selfDemote.statusCode, 403);
  assert.deepEqual(JSON.parse(selfDemote.body), { error: 'forbidden' });

  const selfRemove = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${solo.personalWorkspaceId}/members/${solo.userId}`,
    headers: auth(solo.token),
  });
  assert.equal(selfRemove.statusCode, 403);
  assert.deepEqual(JSON.parse(selfRemove.body), { error: 'forbidden' });

  // 2) Even with TWO owners, an admin cannot demote or remove an owner.
  const owner2 = await registerActor(app, 'owner2');
  await inviteAndAccept(app, actors.owner, wsA, owner2, 'owner');

  const adminDemoteOwner = await app.inject({
    method: 'PUT',
    url: `/workspaces/${wsA}/members/${owner2.userId}/role`,
    headers: auth(actors.admin.token),
    payload: { role: 'editor' },
  });
  assert.equal(adminDemoteOwner.statusCode, 403, 'admin cannot demote an owner');
  assert.deepEqual(JSON.parse(adminDemoteOwner.body), { error: 'forbidden' });

  const adminRemoveOwner = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${wsA}/members/${owner2.userId}`,
    headers: auth(actors.admin.token),
  });
  assert.equal(adminRemoveOwner.statusCode, 403, 'admin cannot remove an owner');
  assert.deepEqual(JSON.parse(adminRemoveOwner.body), { error: 'forbidden' });

  // 3) An owner CAN demote and remove the second owner.
  const ownerDemote = await app.inject({
    method: 'PUT',
    url: `/workspaces/${wsA}/members/${owner2.userId}/role`,
    headers: auth(actors.owner.token),
    payload: { role: 'editor' },
  });
  assert.equal(ownerDemote.statusCode, 200, ownerDemote.body);

  const ownerRemove = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${wsA}/members/${owner2.userId}`,
    headers: auth(actors.owner.token),
  });
  assert.equal(ownerRemove.statusCode, 200, ownerRemove.body);
});

test('role demotion takes effect immediately on the next request with the same Bearer token', async () => {
  const user = await registerActor(app, 'demote-live');
  await inviteAndAccept(app, actors.owner, wsA, user, 'editor');

  // Allowed as editor.
  const ok1 = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(user.token),
    payload: { workspaceId: wsA, title: 'Before demotion' },
  });
  assert.equal(ok1.statusCode, 200, ok1.body);

  // Demote to viewer.
  const demote = await app.inject({
    method: 'PUT',
    url: `/workspaces/${wsA}/members/${user.userId}/role`,
    headers: auth(actors.owner.token),
    payload: { role: 'viewer' },
  });
  assert.equal(demote.statusCode, 200, demote.body);

  // Same token is immediately refused on every write surface.
  const deniedPage = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(user.token),
    payload: { workspaceId: wsA, title: 'After demotion' },
  });
  assert.equal(deniedPage.statusCode, 403);
  assert.deepEqual(JSON.parse(deniedPage.body), { error: 'forbidden' });

  const deniedBlock = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(user.token),
    payload: { pageId: seedPageA, type: 'text', content: 'After demotion' },
  });
  assert.equal(deniedBlock.statusCode, 403);

  const deniedShare = await app.inject({
    method: 'POST',
    url: `/pages/${seedPageA}/share`,
    headers: auth(user.token),
    payload: { permission: 'view' },
  });
  assert.equal(deniedShare.statusCode, 403);

  const deniedAi = await app.inject({
    method: 'POST',
    url: '/ai/generate',
    headers: auth(user.token),
    payload: { action: 'summarize', text: 'After demotion', workspaceId: wsA },
  });
  assert.equal(deniedAi.statusCode, 403);

  // Promote back to editor: same token works again immediately.
  const promote = await app.inject({
    method: 'PUT',
    url: `/workspaces/${wsA}/members/${user.userId}/role`,
    headers: auth(actors.owner.token),
    payload: { role: 'editor' },
  });
  assert.equal(promote.statusCode, 200);

  const ok2 = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(user.token),
    payload: { workspaceId: wsA, title: 'After promotion' },
  });
  assert.equal(ok2.statusCode, 200, ok2.body);
});

test('DB layer (RLS): viewer and commenter writes are refused directly by Postgres', async () => {
  for (const role of ['viewer', 'commenter'] as const) {
    const u = actors[role];

    // pages INSERT
    await assert.rejects(
      () =>
        withIdentity(u.userId, (tx) =>
          tx.page.create({
            data: { workspaceId: wsA, title: `RLS bypass ${role}`, position: 'Z', createdBy: u.userId },
          }),
        ),
      /row-level security|42501/i,
      `${role} page.create must fail RLS`,
    );

    // pages UPDATE (updateMany affects 0 rows; update throws)
    const updCount = await withIdentity(u.userId, (tx) =>
      tx.page.updateMany({ where: { id: seedPageA }, data: { title: 'Tampered' } }),
    );
    assert.equal(updCount.count, 0, `${role} page.updateMany must affect 0 rows`);
    await assert.rejects(
      () => withIdentity(u.userId, (tx) => tx.page.update({ where: { id: seedPageA }, data: { title: 'Tampered' } })),
      `${role} page.update must fail RLS`,
    );

    // pages DELETE
    const delCount = await withIdentity(u.userId, (tx) => tx.page.deleteMany({ where: { id: seedPageA } }));
    assert.equal(delCount.count, 0, `${role} page.deleteMany must affect 0 rows`);

    // blocks INSERT
    await assert.rejects(
      () =>
        withIdentity(u.userId, (tx) =>
          tx.block.create({
            data: {
              pageId: seedPageA,
              workspaceId: wsA,
              position: 'Z',
              type: 'text',
              content: 'sneaky',
              createdBy: u.userId,
            },
          }),
        ),
      /row-level security|42501/i,
      `${role} block.create must fail RLS`,
    );

    // images INSERT
    await assert.rejects(
      () =>
        withIdentity(u.userId, (tx) =>
          tx.image.create({
            data: {
              id: crypto.randomUUID(),
              workspaceId: wsA,
              pageId: seedPageA,
              mime: 'image/png',
              ext: 'png',
              sizeBytes: 10,
              sha256: '0'.repeat(64),
              createdBy: u.userId,
            },
          }),
        ),
      /row-level security|42501/i,
      `${role} image.create must fail RLS`,
    );

    // page_shares INSERT
    const shareTarget = await createPageAs(app, actors.owner, wsA, `RLS share target ${role}`);
    await assert.rejects(
      () =>
        withIdentity(u.userId, (tx) =>
          tx.pageShare.create({
            data: {
              pageId: shareTarget,
              token: crypto.randomBytes(24).toString('base64url'),
              permission: 'view',
              createdBy: u.userId,
            },
          }),
        ),
      /row-level security|42501/i,
      `${role} pageShare.create must fail RLS`,
    );

    // invites SELECT & INSERT (managers only)
    const invRows = await withIdentity(u.userId, (tx) => tx.invite.findMany({ where: { workspaceId: wsA } }));
    assert.equal(invRows.length, 0, `${role} must see 0 invites via RLS`);
    await assert.rejects(
      () =>
        withIdentity(u.userId, (tx) =>
          tx.invite.create({
            data: {
              workspaceId: wsA,
              email: `rls-${role}@example.com`,
              role: 'editor',
              token: crypto.randomBytes(24).toString('base64url'),
              expiresAt: new Date(Date.now() + 60_000),
              createdBy: u.userId,
            },
          }),
        ),
      /row-level security|42501/i,
      `${role} invite.create must fail RLS`,
    );

    // workspace_members direct writes are revoked from the app role
    await assert.rejects(
      () =>
        withIdentity(u.userId, (tx) =>
          tx.workspaceMember.updateMany({ where: { workspaceId: wsA, userId: u.userId }, data: { role: 'owner' } }),
        ),
      /permission denied|42501/i,
      `${role} cannot self-promote in workspace_members directly`,
    );
  }
});

test('DB layer (RLS): editor can write content/page_shares but cannot manage invites or members', async () => {
  const ed = actors.editor;
  const created = await withIdentity(ed.userId, (tx) =>
    tx.page.create({
      data: { workspaceId: wsA, title: 'RLS editor page', position: 'Z', createdBy: ed.userId },
    }),
  );
  assert.ok(created.id);

  const blk = await withIdentity(ed.userId, (tx) =>
    tx.block.create({
      data: {
        pageId: created.id,
        workspaceId: wsA,
        position: 'V',
        type: 'text',
        content: 'Editor block',
        createdBy: ed.userId,
      },
    }),
  );
  assert.ok(blk.id);

  const sh = await withIdentity(ed.userId, (tx) =>
    tx.pageShare.create({
      data: {
        pageId: created.id,
        token: crypto.randomBytes(24).toString('base64url'),
        permission: 'view',
        createdBy: ed.userId,
      },
    }),
  );
  assert.ok(sh.id);

  // Editor cannot read or create invites, nor edit workspace_members.
  const invRows = await withIdentity(ed.userId, (tx) => tx.invite.findMany({ where: { workspaceId: wsA } }));
  assert.equal(invRows.length, 0, 'editor must see 0 invites via RLS');

  await assert.rejects(
    () =>
      withIdentity(ed.userId, (tx) =>
        tx.invite.create({
          data: {
            workspaceId: wsA,
            email: 'ed-bypass@example.com',
            role: 'editor',
            token: crypto.randomBytes(24).toString('base64url'),
            expiresAt: new Date(Date.now() + 60_000),
            createdBy: ed.userId,
          },
        }),
      ),
    /row-level security|42501/i,
    'editor invite.create must fail RLS',
  );

  await assert.rejects(
    () =>
      withIdentity(ed.userId, (tx) =>
        tx.workspaceMember.updateMany({ where: { workspaceId: wsA, userId: ed.userId }, data: { role: 'owner' } }),
      ),
    /permission denied|42501/i,
    'editor cannot self-promote via direct workspace_members UPDATE',
  );
});

test('DB layer (RLS): member of workspace A (even owner) cannot touch workspace B rows', async () => {
  for (const role of ROLES) {
    const u = actors[role];

    await assert.rejects(
      () =>
        withIdentity(u.userId, (tx) =>
          tx.page.create({
            data: { workspaceId: wsB, title: `Cross-tenant ${role}`, position: 'Z', createdBy: u.userId },
          }),
        ),
      /row-level security|42501/i,
      `wsA ${role} cannot insert page in wsB`,
    );

    const upd = await withIdentity(u.userId, (tx) =>
      tx.page.updateMany({ where: { id: seedPageB }, data: { title: 'Cross-tenant' } }),
    );
    assert.equal(upd.count, 0, `wsA ${role} cannot update wsB page`);

    const del = await withIdentity(u.userId, (tx) => tx.page.deleteMany({ where: { id: seedPageB } }));
    assert.equal(del.count, 0, `wsA ${role} cannot delete wsB page`);

    await assert.rejects(
      () =>
        withIdentity(u.userId, (tx) =>
          tx.pageShare.create({
            data: {
              pageId: seedPageB,
              token: crypto.randomBytes(24).toString('base64url'),
              permission: 'edit',
              createdBy: u.userId,
            },
          }),
        ),
      /row-level security|42501/i,
      `wsA ${role} cannot create page_share on wsB page`,
    );
  }
});

test('anonymous share flows (view, edit, share_upsert_block, share_get_image) still work with page_shares RLS', async () => {
  const pageId = await createPageAs(app, actors.owner, wsA, 'Anon Share Regression');
  const up = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/images`,
    headers: {
      ...auth(actors.owner.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('anon.png', PNG_BYTES),
  });
  assert.equal(up.statusCode, 200, up.body);
  const { id: imgId } = JSON.parse(up.body) as { id: string };

  // View share: anonymous read succeeds, anonymous write returns 403.
  const viewShare = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(actors.owner.token),
    payload: { permission: 'view' },
  });
  assert.equal(viewShare.statusCode, 200, viewShare.body);
  const { token } = JSON.parse(viewShare.body) as { token: string };

  const pubRead = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(pubRead.statusCode, 200, pubRead.body);
  assert.equal((JSON.parse(pubRead.body) as { permission: string }).permission, 'view');

  const pubImg = await app.inject({ method: 'GET', url: `/p/${token}/images/${imgId}` });
  assert.equal(pubImg.statusCode, 200);

  const roWrite = await app.inject({
    method: 'POST',
    url: `/share/${token}/blocks`,
    payload: { blockId: crypto.randomUUID(), position: 'V', type: 'text', content: 'blocked' },
  });
  assert.equal(roWrite.statusCode, 403);

  // Edit share: anonymous block upsert and delete succeed through SECURITY DEFINER functions.
  const editShare = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(actors.owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(editShare.statusCode, 200, editShare.body);

  const blockId = crypto.randomUUID();
  const rwWrite = await app.inject({
    method: 'POST',
    url: `/share/${token}/blocks`,
    payload: { blockId, position: 'V', type: 'doc', content: '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"anonymous edit"}]}]}' },
  });
  assert.equal(rwWrite.statusCode, 200, rwWrite.body);
  // Pen test 2026-11-29 L4: a share create returns a server-chosen id, not the requested one.
  const createdBlockId = (JSON.parse(rwWrite.body) as { id: string }).id;
  assert.notEqual(createdBlockId, blockId, 'a share-created block must not take the requested id');

  const pubReadAfter = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(pubReadAfter.statusCode, 200);
  const blocks = (JSON.parse(pubReadAfter.body) as { blocks: { id: string; content: string | null }[] }).blocks;
  assert.ok(blocks.some((b) => b.id === createdBlockId && b.content?.includes('anonymous edit')));

  const rwDel = await app.inject({ method: 'DELETE', url: `/share/${token}/blocks/${createdBlockId}` });
  assert.equal(rwDel.statusCode, 200, rwDel.body);
});
