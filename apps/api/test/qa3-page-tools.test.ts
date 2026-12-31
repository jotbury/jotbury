// Jotbury — Stream QA3 adversarial integration tests for Sidebar & Page Tools.
//
// Probes:
//   - Duplicate of a subtree containing another user's private child (excluded, never leaked)
//   - Hard cap: exact 500 succeeds; 501 refused (413) atomically (nothing created)
//   - Cross-workspace image references: image rows/files never copied, cross-workspace access stays 404,
//     and foreign imageId reference in duplicated block check (BUG)
//   - Cycle on move (self, direct child, deep descendant) refused 422 without mutating tree
//   - Favourites & visits isolation per user AND per workspace (HTTP + raw RLS)
//   - Ancestors stops at first unreadable ancestor and leaks no IDs or titles
//   - Duplicate concurrent idempotency under parallel requests (BUG)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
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

const BOUNDARY = 'qa3ptboundary99';

function multipartBody(filename: string, fileBytes: Buffer): Buffer {
  const head = Buffer.from(
    `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  return Buffer.concat([head, fileBytes, tail]);
}

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(targetApp: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `qa3pt-${label}-${uniq}@example.com`;
  const reg = await targetApp.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `QA3PT ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await targetApp.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  targetApp: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await targetApp.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await targetApp.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, acc.body);
}

async function createPage(
  targetApp: App,
  actor: Actor,
  workspaceId: string,
  opts: {
    title: string;
    parentId?: string | null;
    visibility?: 'workspace' | 'teamspace' | 'private';
    teamspaceId?: string | null;
  },
): Promise<{ id: string; title: string; parentId: string | null }> {
  const res = await targetApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(actor.token),
    payload: opts,
  });
  assert.equal(res.statusCode, 200, `createPage ${opts.title}: ${res.body}`);
  return JSON.parse(res.body) as { id: string; title: string; parentId: string | null };
}

let app: App;
let superC: pg.Client;
let tempImageDir: string;
let savedImageDir: string | undefined;
let pngBytes: Buffer;

before(async () => {
  savedImageDir = process.env.IMAGE_DIR;
  tempImageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-qa3-pt-'));
  process.env.IMAGE_DIR = tempImageDir;
  pngBytes = await sharp({
    create: { width: 4, height: 4, channels: 4, background: { r: 10, g: 120, b: 220, alpha: 1 } },
  })
    .png()
    .toBuffer();

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = savedImageDir;
  fs.rmSync(tempImageDir, { recursive: true, force: true });
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('duplicate of a subtree containing another user private child excludes the private child completely', async () => {
  const owner = await registerActor(app, 'privchild-owner');
  const editor = await registerActor(app, 'privchild-editor');
  const wsId = owner.workspaceId;
  await inviteAndAccept(app, owner, wsId, editor, 'editor');

  const root = await createPage(app, owner, wsId, { title: 'Shared Root', visibility: 'workspace' });
  const visibleChild = await createPage(app, owner, wsId, {
    title: 'Shared Child',
    parentId: root.id,
    visibility: 'workspace',
  });

  // Editor has a private child nested under root (via editor's own identity).
  const privateChildId = crypto.randomUUID();
  await withIdentity(editor.userId, async (tx) => {
    await tx.page.create({
      data: {
        id: privateChildId,
        workspaceId: wsId,
        parentId: root.id,
        visibility: 'private',
        teamspaceId: null,
        title: 'EDITOR_PRIVATE_SECRET_CHILD',
        position: 'Z',
        createdBy: editor.userId,
        updatedBy: editor.userId,
      },
    });
    await tx.block.create({
      data: {
        pageId: privateChildId,
        workspaceId: wsId,
        position: 'V',
        type: 'doc',
        content: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'PRIVATE_BODY_DO_NOT_COPY' }] }],
        }),
        props: {},
        createdBy: editor.userId,
        updatedBy: editor.userId,
      },
    });
  });

  // Owner duplicates root: must copy ONLY root + visibleChild (pageCount === 2), never the private child.
  const dupRes = await app.inject({
    method: 'POST',
    url: `/pages/${root.id}/duplicate`,
    headers: auth(owner.token),
  });
  assert.equal(dupRes.statusCode, 200, dupRes.body);
  const dup = JSON.parse(dupRes.body) as { page: { id: string }; pageCount: number };
  assert.equal(dup.pageCount, 2, 'private child of another user must not be duplicated');

  // Verify via superuser SQL that no page or block in the duplicated subtree contains the private secret.
  const copiedChildren = await superC.query<{ id: string; title: string }>(
    `SELECT id, title FROM pages WHERE parent_id = $1`,
    [dup.page.id],
  );
  assert.equal(copiedChildren.rows.length, 1);
  assert.equal(copiedChildren.rows[0].title, visibleChild.title);
  assert.equal(JSON.stringify(copiedChildren.rows).includes('EDITOR_PRIVATE_SECRET_CHILD'), false);

  const leakedBlocks = await superC.query(
    `SELECT id FROM blocks WHERE workspace_id = $1 AND page_id <> $2 AND content LIKE '%PRIVATE_BODY_DO_NOT_COPY%'`,
    [wsId, privateChildId],
  );
  assert.equal(leakedBlocks.rows.length, 0, 'private child block content must never be copied');
});

test('duplicate hard cap: exact 500 pages succeeds, 501 pages refused 413 atomically with nothing created', async () => {
  const owner = await registerActor(app, 'cap500');
  const wsId = owner.workspaceId;

  // 1. Exact 500 pages (1 root + 499 children) -> succeeds (200).
  const root500 = await createPage(app, owner, wsId, { title: 'Exact 500 Root', visibility: 'workspace' });
  await withIdentity(owner.userId, async (tx) => {
    const children = Array.from({ length: 499 }, (_, i) => ({
      id: crypto.randomUUID(),
      workspaceId: wsId,
      parentId: root500.id,
      visibility: 'workspace',
      title: `Child500-${i}`,
      position: `V${String(i).padStart(4, '0')}`,
      createdBy: owner.userId,
      updatedBy: owner.userId,
    }));
    await tx.page.createMany({ data: children });
  });

  const ok500 = await app.inject({
    method: 'POST',
    url: `/pages/${root500.id}/duplicate`,
    headers: auth(owner.token),
  });
  assert.equal(ok500.statusCode, 200, `exact 500-page subtree must succeed: ${ok500.body}`);
  assert.equal((JSON.parse(ok500.body) as { pageCount: number }).pageCount, 500);

  // 2. Add 1 more child to root500 -> now 501 pages -> must return 413 AND create 0 pages/blocks.
  await createPage(app, owner, wsId, { title: 'Child501-Overflow', parentId: root500.id });

  const beforeCounts = await superC.query<{ pages: string; blocks: string }>(
    `SELECT
       (SELECT count(*) FROM pages WHERE workspace_id = $1)::text AS pages,
       (SELECT count(*) FROM blocks WHERE workspace_id = $1)::text AS blocks`,
    [wsId],
  );

  const fail501 = await app.inject({
    method: 'POST',
    url: `/pages/${root500.id}/duplicate`,
    headers: auth(owner.token),
  });
  assert.equal(fail501.statusCode, 413, `501-page subtree must return 413, got ${fail501.statusCode}: ${fail501.body}`);

  const afterCounts = await superC.query<{ pages: string; blocks: string }>(
    `SELECT
       (SELECT count(*) FROM pages WHERE workspace_id = $1)::text AS pages,
       (SELECT count(*) FROM blocks WHERE workspace_id = $1)::text AS blocks`,
    [wsId],
  );
  assert.equal(afterCounts.rows[0].pages, beforeCounts.rows[0].pages, '501 refusal must be atomic (0 pages created)');
  assert.equal(afterCounts.rows[0].blocks, beforeCounts.rows[0].blocks, '501 refusal must be atomic (0 blocks created)');
});

test('cross-workspace image upload is never copied into target workspace images table or made readable by duplicate', async () => {
  const ownerA = await registerActor(app, 'img-ws-a');
  const ownerB = await registerActor(app, 'img-ws-b');

  const pageB = await createPage(app, ownerB, ownerB.workspaceId, { title: 'WS B Image Host' });
  const uploadRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageB.id}/images`,
    headers: {
      ...auth(ownerB.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('secret.png', pngBytes),
  });
  assert.equal(uploadRes.statusCode, 200, uploadRes.body);
  const imgB = JSON.parse(uploadRes.body) as { id: string };

  // Owner A puts wsB's imageId into a doc block in wsA and duplicates the page.
  const pageA = await createPage(app, ownerA, ownerA.workspaceId, { title: 'WS A Page' });
  const blkRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(ownerA.token),
    payload: {
      pageId: pageA.id,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Ref test' }] },
          { type: 'image', attrs: { imageId: imgB.id } },
        ],
      }),
    },
  });
  assert.equal(blkRes.statusCode, 200, blkRes.body);

  const dupRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA.id}/duplicate`,
    headers: auth(ownerA.token),
  });
  assert.equal(dupRes.statusCode, 200, dupRes.body);

  // Zero image rows exist in wsA, and ownerA still gets 404 fetching imgB.
  const wsAImages = await superC.query(`SELECT id FROM images WHERE workspace_id = $1`, [ownerA.workspaceId]);
  assert.equal(wsAImages.rows.length, 0, 'duplicate must never copy image rows across workspaces');

  const fetchImgB = await app.inject({
    method: 'GET',
    url: `/images/${imgB.id}`,
    headers: auth(ownerA.token),
  });
  assert.equal(fetchImgB.statusCode, 404, 'ownerA must never gain access to wsB image');
});

test('BUG: duplicate should not copy cross-workspace imageId references into duplicated block content', async () => {
  const ownerA = await registerActor(app, 'imgref-a');
  const ownerB = await registerActor(app, 'imgref-b');

  const pageB = await createPage(app, ownerB, ownerB.workspaceId, { title: 'Foreign Img Host' });
  const uploadRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageB.id}/images`,
    headers: {
      ...auth(ownerB.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('foreign.png', pngBytes),
  });
  assert.equal(uploadRes.statusCode, 200, uploadRes.body);
  const imgB = JSON.parse(uploadRes.body) as { id: string };

  const pageA = await createPage(app, ownerA, ownerA.workspaceId, { title: 'WS A Ref Source' });
  const blkRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(ownerA.token),
    payload: {
      pageId: pageA.id,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'image', attrs: { imageId: imgB.id } }],
      }),
    },
  });
  assert.equal(blkRes.statusCode, 200, blkRes.body);

  const dupRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA.id}/duplicate`,
    headers: auth(ownerA.token),
  });
  assert.equal(dupRes.statusCode, 200, dupRes.body);
  const copyId = (JSON.parse(dupRes.body) as { page: { id: string } }).page.id;

  const copiedBlocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${copyId}/blocks`,
    headers: auth(ownerA.token),
  });
  assert.equal(copiedBlocksRes.statusCode, 200);
  assert.equal(
    copiedBlocksRes.body.includes(imgB.id),
    false,
    'duplicated block must not copy an imageId belonging to another workspace',
  );
});

test('cycle on move refuses self, direct child, and deep descendant with 422 without mutating tree', async () => {
  const owner = await registerActor(app, 'cycle');
  const wsId = owner.workspaceId;

  const a = await createPage(app, owner, wsId, { title: 'Cycle A' });
  const b = await createPage(app, owner, wsId, { title: 'Cycle B', parentId: a.id });
  const c = await createPage(app, owner, wsId, { title: 'Cycle C', parentId: b.id });
  const d = await createPage(app, owner, wsId, { title: 'Cycle D', parentId: c.id });

  for (const targetParent of [a.id, b.id, d.id]) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/pages/${a.id}`,
      headers: auth(owner.token),
      payload: { parentId: targetParent },
    });
    assert.equal(res.statusCode, 422, `moving A under ${targetParent} must return 422, got ${res.statusCode}`);
  }

  // Verify parent pointers remained completely intact.
  const checkA = await app.inject({ method: 'GET', url: `/pages/${a.id}`, headers: auth(owner.token) });
  const checkD = await app.inject({ method: 'GET', url: `/pages/${d.id}`, headers: auth(owner.token) });
  assert.equal((JSON.parse(checkA.body) as { parentId: string | null }).parentId, null);
  assert.equal((JSON.parse(checkD.body) as { parentId: string | null }).parentId, c.id);
});

test('favourites and visits are strictly isolated per user and per workspace (HTTP and raw RLS)', async () => {
  const userA = await registerActor(app, 'iso-user-a');
  const userB = await registerActor(app, 'iso-user-b');
  const wsA = userA.workspaceId;
  const wsB = userB.workspaceId;

  // userA is a member of BOTH wsA (owner) and wsB (editor).
  await inviteAndAccept(app, userB, wsB, userA, 'editor');
  await inviteAndAccept(app, userA, wsA, userB, 'editor');

  const pageA = await createPage(app, userA, wsA, { title: 'WS A Page' });
  const pageB = await createPage(app, userB, wsB, { title: 'WS B Page' });

  // userA favourites & visits both pageA (in wsA) and pageB (in wsB).
  assert.equal((await app.inject({ method: 'POST', url: `/pages/${pageA.id}/favorite`, headers: auth(userA.token) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/pages/${pageB.id}/favorite`, headers: auth(userA.token) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/pages/${pageA.id}/visit`, headers: auth(userA.token) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/pages/${pageB.id}/visit`, headers: auth(userA.token) })).statusCode, 200);

  // Per-workspace isolation for userA.
  const favWsA = (JSON.parse((await app.inject({ method: 'GET', url: `/workspaces/${wsA}/favorites`, headers: auth(userA.token) })).body) as { items: Array<{ pageId: string }> }).items;
  const favWsB = (JSON.parse((await app.inject({ method: 'GET', url: `/workspaces/${wsB}/favorites`, headers: auth(userA.token) })).body) as { items: Array<{ pageId: string }> }).items;
  assert.deepEqual(favWsA.map((i) => i.pageId), [pageA.id]);
  assert.deepEqual(favWsB.map((i) => i.pageId), [pageB.id]);

  const recWsA = (JSON.parse((await app.inject({ method: 'GET', url: `/workspaces/${wsA}/recent`, headers: auth(userA.token) })).body) as { items: Array<{ pageId: string }> }).items;
  const recWsB = (JSON.parse((await app.inject({ method: 'GET', url: `/workspaces/${wsB}/recent`, headers: auth(userA.token) })).body) as { items: Array<{ pageId: string }> }).items;
  assert.deepEqual(recWsA.map((i) => i.pageId), [pageA.id]);
  assert.deepEqual(recWsB.map((i) => i.pageId), [pageB.id]);

  // Per-user isolation: userB sees 0 of userA's favourites or visits (HTTP + raw RLS).
  const bFavWsA = (JSON.parse((await app.inject({ method: 'GET', url: `/workspaces/${wsA}/favorites`, headers: auth(userB.token) })).body) as { items: unknown[] }).items;
  const bRecWsA = (JSON.parse((await app.inject({ method: 'GET', url: `/workspaces/${wsA}/recent`, headers: auth(userB.token) })).body) as { items: unknown[] }).items;
  assert.equal(bFavWsA.length, 0);
  assert.equal(bRecWsA.length, 0);

  const [rlsFavs, rlsVisits] = await withIdentity(userB.userId, (tx) =>
    Promise.all([
      tx.pageFavorite.findMany({ where: { userId: userA.userId } }),
      tx.pageVisit.findMany({ where: { userId: userA.userId } }),
    ]),
  );
  assert.equal(rlsFavs.length, 0, 'RLS must hide other user favourites');
  assert.equal(rlsVisits.length, 0, 'RLS must hide other user visits');
});

test('ancestors stops at first unreadable ancestor and leaks neither restricted nor higher ancestor titles or IDs', async () => {
  const owner = await registerActor(app, 'anc-owner');
  const viewer = await registerActor(app, 'anc-viewer');
  const wsId = owner.workspaceId;
  await inviteAndAccept(app, owner, wsId, viewer, 'viewer');

  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/teamspaces`,
    headers: auth(owner.token),
    payload: { name: 'Secret Ancestor Space' },
  });
  assert.equal(tsRes.statusCode, 200, tsRes.body);
  const ts = JSON.parse(tsRes.body) as { id: string };

  const wsTop = await createPage(app, owner, wsId, { title: 'TOP_ABOVE_RESTRICTED', visibility: 'workspace' });
  const restrictedMidId = crypto.randomUUID();
  const readableMidId = crypto.randomUUID();
  const readableLeafId = crypto.randomUUID();

  // Chain: wsTop (workspace) -> restrictedMid (teamspace, viewer not member) -> readableMid (workspace) -> readableLeaf (workspace)
  await withIdentity(owner.userId, async (tx) => {
    await tx.page.create({
      data: {
        id: restrictedMidId,
        workspaceId: wsId,
        parentId: wsTop.id,
        visibility: 'teamspace',
        teamspaceId: ts.id,
        title: 'RESTRICTED_SECRET_TITLE_XYZ',
        position: 'V',
        createdBy: owner.userId,
        updatedBy: owner.userId,
      },
    });
    await tx.page.create({
      data: {
        id: readableMidId,
        workspaceId: wsId,
        parentId: restrictedMidId,
        visibility: 'workspace',
        teamspaceId: null,
        title: 'Readable Mid',
        position: 'V',
        createdBy: owner.userId,
        updatedBy: owner.userId,
      },
    });
    await tx.page.create({
      data: {
        id: readableLeafId,
        workspaceId: wsId,
        parentId: readableMidId,
        visibility: 'workspace',
        teamspaceId: null,
        title: 'Readable Leaf',
        position: 'V',
        createdBy: owner.userId,
        updatedBy: owner.userId,
      },
    });
  });

  const res = await app.inject({
    method: 'GET',
    url: `/pages/${readableLeafId}/ancestors`,
    headers: auth(viewer.token),
  });
  assert.equal(res.statusCode, 200, res.body);
  const parsed = JSON.parse(res.body) as {
    ancestors: Array<{ id: string | null; title: string; icon: string | null; restricted: boolean }>;
  };

  assert.deepEqual(parsed.ancestors, [
    { id: null, title: 'Restricted', icon: null, restricted: true },
    { id: readableMidId, title: 'Readable Mid', icon: null, restricted: false },
  ]);
  assert.equal(res.body.includes('RESTRICTED_SECRET_TITLE_XYZ'), false, 'must not leak restricted ancestor title');
  assert.equal(res.body.includes(restrictedMidId), false, 'must not leak restricted ancestor id');
  assert.equal(res.body.includes('TOP_ABOVE_RESTRICTED'), false, 'must stop at restricted ancestor and not leak above');
  assert.equal(res.body.includes(wsTop.id), false, 'must not leak ancestor id above restricted boundary');
});

test('BUG: duplicate concurrent idempotency creates exactly one copy under 5-way parallel requests', async () => {
  const owner = await registerActor(app, 'idem-race');
  const wsId = owner.workspaceId;

  const root = await createPage(app, owner, wsId, { title: 'Concurrent Dup Source', visibility: 'workspace' });
  await createPage(app, owner, wsId, { title: 'Child', parentId: root.id });

  const idemKey = `qa3-dup-race-${crypto.randomUUID()}`;
  const responses = await Promise.all(
    Array.from({ length: 5 }, () =>
      app.inject({
        method: 'POST',
        url: `/pages/${root.id}/duplicate`,
        headers: { ...auth(owner.token), 'idempotency-key': idemKey },
      }),
    ),
  );

  for (const r of responses) {
    assert.equal(r.statusCode, 200, `every concurrent idempotent duplicate must return 200, got ${r.statusCode}: ${r.body}`);
  }
  const returnedIds = new Set(
    responses.map((r) => (JSON.parse(r.body) as { page: { id: string } }).page.id),
  );
  assert.equal(
    returnedIds.size,
    1,
    `5 concurrent duplicates with same Idempotency-Key must return 1 identical page id, got ${returnedIds.size}`,
  );

  const dbCopies = await superC.query(
    `SELECT id FROM pages WHERE workspace_id = $1 AND title = 'Copy of Concurrent Dup Source'`,
    [wsId],
  );
  assert.equal(
    dbCopies.rows.length,
    1,
    `exactly 1 duplicate root must exist in DB, found ${dbCopies.rows.length}`,
  );
});
