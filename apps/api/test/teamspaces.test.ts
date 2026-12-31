// Jotbury — Stream S7 teamspaces, private pages, subtree moves, and raw RLS privacy tests.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { ROLES, type Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  personalWorkspaceId: string;
}

const BOUNDARY = 'jotburyteamspacesboundary77';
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

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `ts-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `TS ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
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
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, acc.body);
}

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-ts-images-'));
const prevImageDir = process.env.IMAGE_DIR;

let app: App;
let PNG_BYTES: Buffer;
let wsA: string;
let wsB: string;
let actors: Record<Role, Actor>;
let editor2: Actor;
let outsider: Actor;

before(async () => {
  process.env.IMAGE_DIR = IMAGE_DIR;
  PNG_BYTES = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 30, g: 120, b: 90 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  app = buildApp();
  const owner = await registerActor(app, 'owner');
  const admin = await registerActor(app, 'admin');
  const editor = await registerActor(app, 'editor');
  const commenter = await registerActor(app, 'commenter');
  const viewer = await registerActor(app, 'viewer');
  editor2 = await registerActor(app, 'editor2');
  outsider = await registerActor(app, 'outsider');

  wsA = owner.personalWorkspaceId;
  wsB = outsider.personalWorkspaceId;
  actors = { owner, admin, editor, commenter, viewer };

  await inviteAndAccept(app, owner, wsA, admin, 'admin');
  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');
  await inviteAndAccept(app, owner, wsA, editor2, 'editor');
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  if (prevImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = prevImageDir;
  fs.rmSync(IMAGE_DIR, { recursive: true, force: true });
});

test('role matrix: teamspace CRUD, non-empty delete 409, workspace-member-only guard, cross-workspace 404', async () => {
  // POST /workspaces/:id/teamspaces -> owner/admin 200, editor/commenter/viewer 403, outsider 404
  for (const role of ['editor', 'commenter', 'viewer'] as const) {
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${wsA}/teamspaces`,
      headers: auth(actors[role].token),
      payload: { name: `Blocked ${role}` },
    });
    assert.equal(res.statusCode, 403, `POST teamspace as ${role}`);
  }
  const outCreate = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/teamspaces`,
    headers: auth(outsider.token),
    payload: { name: 'Outsider Space' },
  });
  assert.equal(outCreate.statusCode, 404);

  // Admin creates a teamspace
  const createRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/teamspaces`,
    headers: auth(actors.admin.token),
    payload: { name: 'Engineering', defaultRole: 'editor' },
  });
  assert.equal(createRes.statusCode, 200, createRes.body);
  const eng = JSON.parse(createRes.body) as { id: string; myRole: string };
  assert.equal(eng.myRole, 'owner');

  // GET /workspaces/:id/teamspaces -> all 5 roles 200, outsider 404
  for (const role of ROLES) {
    const res = await app.inject({
      method: 'GET',
      url: `/workspaces/${wsA}/teamspaces`,
      headers: auth(actors[role].token),
    });
    assert.equal(res.statusCode, 200, `GET teamspaces as ${role}`);
  }
  const outList = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/teamspaces`,
    headers: auth(outsider.token),
  });
  assert.equal(outList.statusCode, 404);

  // PATCH /teamspaces/:id -> editor/commenter/viewer 403, outsider 404, owner/admin 200
  for (const role of ['editor', 'commenter', 'viewer'] as const) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/teamspaces/${eng.id}`,
      headers: auth(actors[role].token),
      payload: { name: 'Hacked' },
    });
    assert.equal(res.statusCode, 403);
  }
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/teamspaces/${eng.id}`,
        headers: auth(outsider.token),
        payload: { name: 'Cross' },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/teamspaces/${eng.id}`,
        headers: auth(actors.owner.token),
        payload: { name: 'Engineering Core' },
      })
    ).statusCode,
    200,
  );

  // Cannot add a non-workspace-member to a teamspace -> 400
  const badMember = await app.inject({
    method: 'POST',
    url: `/teamspaces/${eng.id}/members`,
    headers: auth(actors.admin.token),
    payload: { userId: outsider.userId, role: 'editor' },
  });
  assert.equal(badMember.statusCode, 400);

  // Create a page inside the teamspace as admin (who is teamspace owner)
  const pageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/pages`,
    headers: auth(actors.admin.token),
    payload: { title: 'Eng Spec', visibility: 'teamspace', teamspaceId: eng.id },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const engPage = JSON.parse(pageRes.body) as { id: string; visibility: string; teamspaceId: string };
  assert.equal(engPage.visibility, 'teamspace');
  assert.equal(engPage.teamspaceId, eng.id);

  // DELETE non-empty teamspace -> 409
  const delNonEmpty = await app.inject({
    method: 'DELETE',
    url: `/teamspaces/${eng.id}`,
    headers: auth(actors.owner.token),
  });
  assert.equal(delNonEmpty.statusCode, 409, delNonEmpty.body);

  // Delete the page, then delete the now-empty teamspace -> 200
  const delPage = await app.inject({
    method: 'DELETE',
    url: `/pages/${engPage.id}`,
    headers: auth(actors.admin.token),
  });
  assert.equal(delPage.statusCode, 200, delPage.body);

  const delEmpty = await app.inject({
    method: 'DELETE',
    url: `/teamspaces/${eng.id}`,
    headers: auth(actors.owner.token),
  });
  assert.equal(delEmpty.statusCode, 200, delEmpty.body);
});

test('privacy matrix: private page invisible to other members AND workspace owners in list, get, search, blocks, images', async () => {
  const secretToken = `zxqprivate${Date.now().toString(36)}`;
  const privRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/pages`,
    headers: auth(actors.editor.token),
    payload: { title: `Diary ${secretToken}`, visibility: 'private' },
  });
  assert.equal(privRes.statusCode, 200, privRes.body);
  const privPage = JSON.parse(privRes.body) as { id: string; visibility: string; teamspaceId: string | null };
  assert.equal(privPage.visibility, 'private');
  assert.equal(privPage.teamspaceId, null);

  // Add a doc block with searchable text and upload an image to the private page
  const docContent = JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: `body ${secretToken}` }] }],
  });
  const blkRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(actors.editor.token),
    payload: { pageId: privPage.id, type: 'doc', content: docContent },
  });
  assert.equal(blkRes.statusCode, 200, blkRes.body);

  const imgRes = await app.inject({
    method: 'POST',
    url: `/pages/${privPage.id}/images`,
    headers: {
      ...auth(actors.editor.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('secret.png', PNG_BYTES),
  });
  assert.equal(imgRes.statusCode, 200, imgRes.body);
  const { id: imgId } = JSON.parse(imgRes.body) as { id: string };

  // Creator CAN see it in list, get, search, blocks, images
  const creatorList = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages?workspaceId=${wsA}&all=1`, headers: auth(actors.editor.token) })).body,
  ) as { id: string }[];
  assert.ok(creatorList.some((p) => p.id === privPage.id), 'creator sees own private page');
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${privPage.id}`, headers: auth(actors.editor.token) })).statusCode, 200);
  const creatorSearch = JSON.parse(
    (await app.inject({ method: 'GET', url: `/search?workspaceId=${wsA}&q=${secretToken}`, headers: auth(actors.editor.token) })).body,
  ) as { items: { id: string }[] };
  assert.ok(creatorSearch.items.some((i) => i.id === privPage.id));
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${privPage.id}/blocks`, headers: auth(actors.editor.token) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/images/${imgId}`, headers: auth(actors.editor.token) })).statusCode, 200);

  // Workspace OWNER, ADMIN, and ANOTHER EDITOR must NOT see it anywhere!
  for (const spy of [actors.owner, actors.admin, editor2, actors.viewer]) {
    const spyList = JSON.parse(
      (await app.inject({ method: 'GET', url: `/pages?workspaceId=${wsA}&all=1`, headers: auth(spy.token) })).body,
    ) as { id: string }[];
    assert.equal(spyList.some((p) => p.id === privPage.id), false, 'private page must be hidden from list');

    const spyGet = await app.inject({ method: 'GET', url: `/pages/${privPage.id}`, headers: auth(spy.token) });
    assert.equal(spyGet.statusCode, 404, 'private page GET must be 404');

    const spySearch = JSON.parse(
      (await app.inject({ method: 'GET', url: `/search?workspaceId=${wsA}&q=${secretToken}`, headers: auth(spy.token) })).body,
    ) as { items: { id: string }[] };
    assert.equal(spySearch.items.length, 0, 'private page must not appear in search');

    const spyBlocks = await app.inject({ method: 'GET', url: `/pages/${privPage.id}/blocks`, headers: auth(spy.token) });
    assert.equal(spyBlocks.statusCode, 404, 'private page blocks must be 404');

    const spyImg = await app.inject({ method: 'GET', url: `/images/${imgId}`, headers: auth(spy.token) });
    assert.equal(spyImg.statusCode, 404, 'private page image must be 404');
  }

  // Raw RLS check with withIdentity: workspace OWNER cannot read or insert a block into editor's private page
  const ownerRawPages = await withIdentity(actors.owner.userId, (tx) =>
    tx.page.findMany({ where: { id: privPage.id } }),
  );
  assert.equal(ownerRawPages.length, 0, 'RLS must hide private page from workspace owner');

  const ownerRawBlocks = await withIdentity(actors.owner.userId, (tx) =>
    tx.block.findMany({ where: { pageId: privPage.id } }),
  );
  assert.equal(ownerRawBlocks.length, 0, 'RLS must hide private page blocks from workspace owner');

  await assert.rejects(
    () =>
      withIdentity(actors.owner.userId, (tx) =>
        tx.block.create({
          data: {
            pageId: privPage.id,
            workspaceId: wsA,
            position: 'Z',
            type: 'text',
            content: 'owner snooping',
            createdBy: actors.owner.userId,
          },
        }),
      ),
    /row-level security|42501/i,
    'RLS must refuse workspace owner inserting block into another user private page',
  );
});

test('teamspace visibility, legacy workspace page regression, and atomic subtree move', async () => {
  // Legacy workspace page remains visible to all workspace members
  const legacyRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actors.owner.token),
    payload: { workspaceId: wsA, title: 'Legacy Workspace Page' },
  });
  assert.equal(legacyRes.statusCode, 200);
  const legacy = JSON.parse(legacyRes.body) as { id: string; visibility: string };
  assert.equal(legacy.visibility, 'workspace');

  for (const role of ROLES) {
    const getLegacy = await app.inject({
      method: 'GET',
      url: `/pages/${legacy.id}`,
      headers: auth(actors[role].token),
    });
    assert.equal(getLegacy.statusCode, 200, `legacy workspace page visible to ${role}`);
  }

  // Admin creates a teamspace (owner is NOT a member yet!)
  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/teamspaces`,
    headers: auth(actors.admin.token),
    payload: { name: 'Product', defaultRole: 'editor' },
  });
  assert.equal(tsRes.statusCode, 200);
  const ts = JSON.parse(tsRes.body) as { id: string };

  // Add editor as teamspace viewer (cannot create pages in space), editor2 as teamspace editor (can)
  await app.inject({
    method: 'POST',
    url: `/teamspaces/${ts.id}/members`,
    headers: auth(actors.admin.token),
    payload: { userId: actors.editor.userId, role: 'viewer' },
  });
  await app.inject({
    method: 'POST',
    url: `/teamspaces/${ts.id}/members`,
    headers: auth(actors.admin.token),
    payload: { userId: editor2.userId, role: 'editor' },
  });

  // Teamspace viewer cannot create a page in the teamspace (403)
  const viewerCreate = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/pages`,
    headers: auth(actors.editor.token),
    payload: { title: 'Denied', visibility: 'teamspace', teamspaceId: ts.id },
  });
  assert.equal(viewerCreate.statusCode, 403);

  // Teamspace editor CAN create a page + child page (child inherits visibility & teamspaceId)
  const tsPageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/pages`,
    headers: auth(editor2.token),
    payload: { title: 'Roadmap', visibility: 'teamspace', teamspaceId: ts.id },
  });
  assert.equal(tsPageRes.statusCode, 200, tsPageRes.body);
  const tsPage = JSON.parse(tsPageRes.body) as { id: string; visibility: string; teamspaceId: string };

  const childRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(editor2.token),
    payload: { workspaceId: wsA, parentId: tsPage.id, title: 'Q1 Child' },
  });
  assert.equal(childRes.statusCode, 200, childRes.body);
  const child = JSON.parse(childRes.body) as { id: string; visibility: string; teamspaceId: string };
  assert.equal(child.visibility, 'teamspace', 'child inherits teamspace visibility');
  assert.equal(child.teamspaceId, ts.id, 'child inherits teamspaceId');

  // Non-member (workspace owner AND workspace viewer) cannot see the teamspace page!
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${tsPage.id}`, headers: auth(actors.owner.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${tsPage.id}`, headers: auth(actors.viewer.token) })).statusCode,
    404,
  );

  // Raw RLS: non-member cannot insert block into teamspace page; teamspace viewer cannot insert block
  await assert.rejects(
    () =>
      withIdentity(actors.owner.userId, (tx) =>
        tx.block.create({
          data: {
            pageId: tsPage.id,
            workspaceId: wsA,
            position: 'Z',
            type: 'text',
            content: 'non-member write',
            createdBy: actors.owner.userId,
          },
        }),
      ),
    /row-level security|42501/i,
  );

  await assert.rejects(
    () =>
      withIdentity(actors.editor.userId, (tx) =>
        tx.block.create({
          data: {
            pageId: tsPage.id,
            workspaceId: wsA,
            position: 'Z',
            type: 'text',
            content: 'ts-viewer write',
            createdBy: actors.editor.userId,
          },
        }),
      ),
    /row-level security|42501/i,
  );

  // Atomic subtree move: create workspace root -> child -> grandchild, move root to teamspace
  const rootRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actors.admin.token),
    payload: { workspaceId: wsA, title: 'Move Root' },
  });
  const root = JSON.parse(rootRes.body) as { id: string };
  const subRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actors.admin.token),
    payload: { workspaceId: wsA, parentId: root.id, title: 'Move Child' },
  });
  const sub = JSON.parse(subRes.body) as { id: string };
  const grandRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actors.admin.token),
    payload: { workspaceId: wsA, parentId: sub.id, title: 'Move Grandchild' },
  });
  const grand = JSON.parse(grandRes.body) as { id: string };

  const moveRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${root.id}/move-space`,
    headers: auth(actors.admin.token),
    payload: { visibility: 'teamspace', teamspaceId: ts.id },
  });
  assert.equal(moveRes.statusCode, 200, moveRes.body);
  const moveBody = JSON.parse(moveRes.body) as { moved: number; movedIds: string[] };
  assert.equal(moveBody.moved, 3);
  assert.ok(moveBody.movedIds.includes(root.id));
  assert.ok(moveBody.movedIds.includes(sub.id));
  assert.ok(moveBody.movedIds.includes(grand.id));

  // Verify all 3 descendants updated and are now hidden from non-member (actors.viewer)
  for (const pid of [root.id, sub.id, grand.id]) {
    const asMember = await app.inject({ method: 'GET', url: `/pages/${pid}`, headers: auth(actors.admin.token) });
    assert.equal(asMember.statusCode, 200);
    const p = JSON.parse(asMember.body) as { visibility: string; teamspaceId: string };
    assert.equal(p.visibility, 'teamspace');
    assert.equal(p.teamspaceId, ts.id);

    const asNonMember = await app.inject({ method: 'GET', url: `/pages/${pid}`, headers: auth(actors.viewer.token) });
    assert.equal(asNonMember.statusCode, 404, 'moved descendant must be hidden from non-members');
  }

  // Non-creator cannot move another user's page to private (403)
  const illegalPrivate = await app.inject({
    method: 'PATCH',
    url: `/pages/${root.id}/move-space`,
    headers: auth(editor2.token),
    payload: { visibility: 'private' },
  });
  assert.equal(illegalPrivate.statusCode, 403);

  // Cross-workspace RLS check: wsA owner cannot insert teamspace in wsB
  await assert.rejects(
    () =>
      withIdentity(actors.owner.userId, (tx) =>
        tx.teamspace.create({
          data: {
            id: crypto.randomUUID(),
            workspaceId: wsB,
            name: 'Cross-tenant',
            createdBy: actors.owner.userId,
          },
        }),
      ),
    /row-level security|42501/i,
  );
});
