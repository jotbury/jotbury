// Jotbury — Stream S18 sidebar and page tools integration & RLS tests:
// favourites, deep duplicate (500 cap, db refusal, idempotency, audit),
// breadcrumbs (readable + restricted ancestor stop), server-side recent visits
// (50 cap + 90-day retention), and tree move cycle prevention.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

// Duplicates copy image files, so the image store is a per-run temp dir.
const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-pagetools-images-'));
process.env.IMAGE_DIR = IMAGE_DIR;

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  personalWorkspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `pt-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `PT ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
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

async function createPage(
  app: App,
  actor: Actor,
  workspaceId: string,
  opts: {
    title: string;
    parentId?: string | null;
    visibility?: 'workspace' | 'teamspace' | 'private';
    teamspaceId?: string | null;
  },
): Promise<{ id: string; title: string; parentId: string | null; visibility: string; teamspaceId: string | null }> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(actor.token),
    payload: opts,
  });
  assert.equal(res.statusCode, 200, `createPage ${opts.title}: ${res.body}`);
  return JSON.parse(res.body);
}

let app: App;
let wsA: string;
let owner: Actor;
let editor: Actor;
let commenter: Actor;
let viewer: Actor;
let outsider: Actor;

before(async () => {
  app = buildApp();
  owner = await registerActor(app, 'owner');
  editor = await registerActor(app, 'editor');
  commenter = await registerActor(app, 'commenter');
  viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  wsA = owner.personalWorkspaceId;
  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('favourites: per-user isolation, reorder by position/anchors, private page and cross-tenant guards', async () => {
  const p1 = await createPage(app, owner, wsA, { title: 'Fav One', visibility: 'workspace' });
  const p2 = await createPage(app, owner, wsA, { title: 'Fav Two', visibility: 'workspace' });
  const p3 = await createPage(app, owner, wsA, { title: 'Fav Three', visibility: 'workspace' });
  const priv = await createPage(app, editor, wsA, { title: 'Editor Secret', visibility: 'private' });

  // Viewer can favourite readable workspace pages.
  for (const p of [p1, p2, p3]) {
    const res = await app.inject({
      method: 'POST',
      url: `/pages/${p.id}/favorite`,
      headers: auth(viewer.token),
    });
    assert.equal(res.statusCode, 200, res.body);
  }

  // Per-user isolation: editor does NOT see viewer's favourites.
  const editorList = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/favorites`,
    headers: auth(editor.token),
  });
  assert.equal(editorList.statusCode, 200);
  const editorFavs = (JSON.parse(editorList.body) as { items: Array<{ pageId: string }> }).items;
  assert.equal(editorFavs.length, 0);

  // Viewer sees all 3 in order.
  const viewerList1 = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/favorites`,
    headers: auth(viewer.token),
  });
  assert.equal(viewerList1.statusCode, 200);
  assert.deepEqual(
    (JSON.parse(viewerList1.body) as { items: Array<{ pageId: string }> }).items.map((x) => x.pageId),
    [p1.id, p2.id, p3.id],
  );

  // Reorder: move p3 before p1 via PATCH /pages/:id/favorite.
  const reorderRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${p3.id}/favorite`,
    headers: auth(viewer.token),
    payload: { afterId: p1.id },
  });
  assert.equal(reorderRes.statusCode, 200, reorderRes.body);

  const viewerList2 = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/favorites`,
    headers: auth(viewer.token),
  });
  assert.deepEqual(
    (JSON.parse(viewerList2.body) as { items: Array<{ pageId: string }> }).items.map((x) => x.pageId),
    [p3.id, p1.id, p2.id],
  );

  // Editor cannot reorder or delete viewer's favourite.
  const crossReorder = await app.inject({
    method: 'PATCH',
    url: `/pages/${p3.id}/favorite`,
    headers: auth(editor.token),
    payload: { position: 'A' },
  });
  assert.equal(crossReorder.statusCode, 404);

  // Private page guard: workspace owner CANNOT favourite editor's private page (404).
  const ownerFavPriv = await app.inject({
    method: 'POST',
    url: `/pages/${priv.id}/favorite`,
    headers: auth(owner.token),
  });
  assert.equal(ownerFavPriv.statusCode, 404);

  // Raw RLS check: direct INSERT into page_favorites for another user's private page fails RLS.
  await assert.rejects(
    withIdentity(owner.userId, async (tx) => {
      await tx.$executeRaw`
        INSERT INTO page_favorites (user_id, page_id, workspace_id, position)
        VALUES (${owner.userId}, ${priv.id}, ${wsA}, 'V')
      `;
    }),
    /row-level security|42501/i,
  );

  // Outsider gets 404 on workspace favourites list and page favourite.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/workspaces/${wsA}/favorites`, headers: auth(outsider.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: `/pages/${p1.id}/favorite`, headers: auth(outsider.token) })).statusCode,
    404,
  );

  // Unfavourite removes only for the caller.
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/pages/${p1.id}/favorite`,
    headers: auth(viewer.token),
  });
  assert.equal(delRes.statusCode, 200);
  const viewerList3 = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/favorites`,
    headers: auth(viewer.token),
  });
  assert.deepEqual(
    (JSON.parse(viewerList3.body) as { items: Array<{ pageId: string }> }).items.map((x) => x.pageId),
    [p3.id, p2.id],
  );
});

test('duplicate page: role guards, private guard, deep copy with blocks & children, audit, idempotency', async () => {
  const root = await createPage(app, editor, wsA, { title: 'Spec Root', visibility: 'workspace' });
  const child = await createPage(app, editor, wsA, { title: 'Child Section', parentId: root.id });
  const priv = await createPage(app, editor, wsA, { title: 'Private Draft', visibility: 'private' });

  // Add doc blocks referencing an image. The image must be a real image of this workspace (a row and a file):
  // duplicate drops image nodes that point outside the workspace, and copies each image to one the copy owns.
  const IMAGE_ID = crypto.randomUUID();
  await withIdentity(editor.userId, (tx) =>
    tx.image.create({
      data: {
        id: IMAGE_ID,
        workspaceId: wsA,
        pageId: root.id,
        mime: 'image/png',
        ext: 'png',
        sizeBytes: 10,
        sha256: 'a'.repeat(64),
        createdBy: editor.userId,
      },
    }),
  );
  fs.writeFileSync(path.join(IMAGE_DIR, `${IMAGE_ID}.png`), 'png-bytes');
  const docJson = JSON.stringify({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Hello spec' }] },
      { type: 'image', attrs: { imageId: IMAGE_ID } },
    ],
  });
  const bRoot = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editor.token),
    payload: { pageId: root.id, type: 'doc', content: docJson },
  });
  assert.equal(bRoot.statusCode, 200, bRoot.body);
  const bChild = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editor.token),
    payload: { pageId: child.id, type: 'doc', content: JSON.stringify({ type: 'doc', content: [] }) },
  });
  assert.equal(bChild.statusCode, 200, bChild.body);

  // Viewer and commenter cannot duplicate (403).
  for (const actor of [viewer, commenter]) {
    const res = await app.inject({
      method: 'POST',
      url: `/pages/${root.id}/duplicate`,
      headers: auth(actor.token),
    });
    assert.equal(res.statusCode, 403, `expected 403 for duplicate: ${res.body}`);
  }

  // Owner cannot duplicate editor's private page (404).
  const ownerDupPriv = await app.inject({
    method: 'POST',
    url: `/pages/${priv.id}/duplicate`,
    headers: auth(owner.token),
  });
  assert.equal(ownerDupPriv.statusCode, 404);

  // Editor duplicates own private page -> copy preserves visibility='private'.
  const editorDupPriv = await app.inject({
    method: 'POST',
    url: `/pages/${priv.id}/duplicate`,
    headers: auth(editor.token),
  });
  assert.equal(editorDupPriv.statusCode, 200, editorDupPriv.body);
  const privCopy = (JSON.parse(editorDupPriv.body) as { page: { id: string; title: string; visibility: string } }).page;
  assert.equal(privCopy.title, 'Copy of Private Draft');
  assert.equal(privCopy.visibility, 'private');
  assert.notEqual(privCopy.id, priv.id);

  // Deep copy with idempotency key.
  const idemKey = `dup-${crypto.randomUUID()}`;
  const dup1 = await app.inject({
    method: 'POST',
    url: `/pages/${root.id}/duplicate`,
    headers: { ...auth(editor.token), 'idempotency-key': idemKey },
  });
  assert.equal(dup1.statusCode, 200, dup1.body);
  const res1 = JSON.parse(dup1.body) as {
    page: { id: string; title: string; visibility: string };
    pageCount: number;
    blockCount: number;
  };
  assert.equal(res1.page.title, 'Copy of Spec Root');
  assert.equal(res1.pageCount, 2);
  assert.equal(res1.blockCount, 2);
  assert.notEqual(res1.page.id, root.id);

  // Replay with same idempotency key returns identical page ID.
  const dup2 = await app.inject({
    method: 'POST',
    url: `/pages/${root.id}/duplicate`,
    headers: { ...auth(editor.token), 'idempotency-key': idemKey },
  });
  assert.equal(dup2.statusCode, 200);
  const res2 = JSON.parse(dup2.body) as { page: { id: string } };
  assert.equal(res2.page.id, res1.page.id);

  // Verify copied blocks have new IDs and the same content (the image is a copy owned by the new page).
  const copiedBlocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${res1.page.id}/blocks`,
    headers: auth(editor.token),
  });
  assert.equal(copiedBlocksRes.statusCode, 200);
  const copiedBlocks = JSON.parse(copiedBlocksRes.body) as Array<{ id: string; content: string }>;
  assert.equal(copiedBlocks.length, 1);
  // The copy goes through the normal doc sanitiser (which fills image attribute defaults), so compare
  // the meaningful parts: the text is preserved and the image points at the copy, nothing else is injected.
  const copiedDoc = JSON.parse(copiedBlocks[0].content) as {
    content: Array<{ type: string; content?: Array<{ text?: string }>; attrs?: { imageId?: string } }>;
  };
  assert.equal(copiedDoc.content[0]?.content?.[0]?.text, 'Hello spec');
  assert.equal(copiedDoc.content[1]?.type, 'image');
  const copiedImageId = copiedDoc.content[1]?.attrs?.imageId;
  assert.ok(copiedImageId && copiedImageId !== IMAGE_ID, 'the copy points at its own image, not the source image');
  const copiedRow = await withIdentity(editor.userId, (tx) => tx.image.findUnique({ where: { id: copiedImageId } }));
  assert.equal(copiedRow?.pageId, res1.page.id, 'the copied image is owned by the copied page');
  assert.ok(fs.existsSync(path.join(IMAGE_DIR, `${copiedImageId}.png`)), 'the copied image has its own file');

  // Verify copied child page exists under the new root with a new ID.
  const copiedChildrenRes = await app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${wsA}&parentId=${res1.page.id}`,
    headers: auth(editor.token),
  });
  assert.equal(copiedChildrenRes.statusCode, 200);
  const copiedChildren = JSON.parse(copiedChildrenRes.body) as Array<{ id: string; title: string }>;
  assert.equal(copiedChildren.length, 1);
  assert.equal(copiedChildren[0].title, 'Child Section');
  assert.notEqual(copiedChildren[0].id, child.id);

  // Verify page.create audit entry was recorded for the duplicated root.
  const auditRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/audit?action=page.create&limit=20`,
    headers: auth(owner.token),
  });
  assert.equal(auditRes.statusCode, 200);
  const auditItems = (JSON.parse(auditRes.body) as { items: Array<{ targetId: string; meta: Record<string, unknown> }> }).items;
  const dupAudit = auditItems.find((a) => a.targetId === res1.page.id);
  assert.ok(dupAudit, 'expected page.create audit entry for duplicated root');
  assert.equal(dupAudit.meta.duplicatedFrom, root.id);
});

test('duplicate page: refuses row pages (422) and subtrees > 500 pages (413)', async () => {
  const folder = await createPage(app, owner, wsA, { title: 'Folder With DB', visibility: 'workspace' });
  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/databases`,
    headers: auth(owner.token),
    payload: { name: 'Tasks DB', parentId: folder.id },
  });
  assert.equal(dbRes.statusCode, 200, dbRes.body);
  const db = JSON.parse(dbRes.body) as { id: string; pageId: string };

  const rowRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/rows`,
    headers: auth(owner.token),
    payload: { title: 'Task 1' },
  });
  assert.equal(rowRes.statusCode, 200, rowRes.body);
  const row = JSON.parse(rowRes.body) as { id: string };

  // Refuses duplicating a database row page (422).
  assert.equal(
    (await app.inject({ method: 'POST', url: `/pages/${row.id}/duplicate`, headers: auth(owner.token) })).statusCode,
    422,
  );

  // Hard cap: 501-page subtree returns 413.
  const bigRoot = await createPage(app, owner, wsA, { title: 'Big Root', visibility: 'workspace' });
  await withIdentity(owner.userId, async (tx) => {
    const bulk = Array.from({ length: 500 }, (_, i) => ({
      id: crypto.randomUUID(),
      workspaceId: wsA,
      parentId: bigRoot.id,
      visibility: 'workspace',
      title: `Child ${i}`,
      position: `V${String(i).padStart(4, '0')}`,
      createdBy: owner.userId,
      updatedBy: owner.userId,
    }));
    await tx.page.createMany({ data: bulk });
  });

  const capRes = await app.inject({
    method: 'POST',
    url: `/pages/${bigRoot.id}/duplicate`,
    headers: auth(owner.token),
  });
  assert.equal(capRes.statusCode, 413, capRes.body);
});

test('breadcrumbs: readable ancestors order, private page 404, and stop at first restricted ancestor', async () => {
  const gp = await createPage(app, owner, wsA, { title: 'Grandparent', visibility: 'workspace' });
  const parent = await createPage(app, owner, wsA, { title: 'Parent', parentId: gp.id });
  const leaf = await createPage(app, owner, wsA, { title: 'Leaf', parentId: parent.id });

  const ancRes = await app.inject({
    method: 'GET',
    url: `/pages/${leaf.id}/ancestors`,
    headers: auth(viewer.token),
  });
  assert.equal(ancRes.statusCode, 200, ancRes.body);
  const body = JSON.parse(ancRes.body) as {
    ancestors: Array<{ id: string | null; title: string; restricted: boolean }>;
  };
  assert.deepEqual(
    body.ancestors.map((a) => ({ id: a.id, title: a.title, restricted: a.restricted })),
    [
      { id: gp.id, title: 'Grandparent', restricted: false },
      { id: parent.id, title: 'Parent', restricted: false },
    ],
  );

  // Private page of editor -> owner gets 404 on /ancestors.
  const priv = await createPage(app, editor, wsA, { title: 'Secret Note', visibility: 'private' });
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${priv.id}/ancestors`, headers: auth(owner.token) })).statusCode,
    404,
  );

  // Create a restricted ancestor chain: owner creates a teamspace (viewer is NOT a member),
  // creates tsRoot -> tsParent -> wsLeaf (where wsLeaf is workspace-visible, simulating a child
  // whose parent is restricted from viewer).
  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/teamspaces`,
    headers: auth(owner.token),
    payload: { name: 'Restricted Space' },
  });
  assert.equal(tsRes.statusCode, 200, tsRes.body);
  const ts = JSON.parse(tsRes.body) as { id: string };
  const tsTop = await createPage(app, owner, wsA, {
    title: 'Top Secret TS',
    visibility: 'teamspace',
    teamspaceId: ts.id,
  });
  const tsMid = await createPage(app, owner, wsA, {
    title: 'Mid Secret TS',
    parentId: tsTop.id,
  });
  // Create a workspace-visible child pointing to tsMid via owner's identity.
  const publicChildId = crypto.randomUUID();
  await withIdentity(owner.userId, async (tx) => {
    await tx.page.create({
      data: {
        id: publicChildId,
        workspaceId: wsA,
        parentId: tsMid.id,
        visibility: 'workspace',
        teamspaceId: null,
        title: 'Readable Child',
        position: 'V',
        createdBy: owner.userId,
        updatedBy: owner.userId,
      },
    });
  });

  // Viewer queries ancestors of publicChildId: must stop at tsMid, mark it restricted, and NEVER leak tsMid/tsTop ids or titles.
  const restrictedRes = await app.inject({
    method: 'GET',
    url: `/pages/${publicChildId}/ancestors`,
    headers: auth(viewer.token),
  });
  assert.equal(restrictedRes.statusCode, 200, restrictedRes.body);
  const restrictedBody = JSON.parse(restrictedRes.body) as {
    ancestors: Array<{ id: string | null; title: string; icon: string | null; restricted: boolean }>;
  };
  assert.equal(restrictedBody.ancestors.length, 1);
  assert.deepEqual(restrictedBody.ancestors[0], {
    id: null,
    title: 'Restricted',
    icon: null,
    restricted: true,
  });
  assert.ok(!restrictedRes.body.includes('Mid Secret TS'));
  assert.ok(!restrictedRes.body.includes('Top Secret TS'));
  assert.ok(!restrictedRes.body.includes(tsMid.id));
});

test('recent pages: upsert order, per-user isolation, private guard, max 50 cap, and 90-day retention', async () => {
  const freshUser = await registerActor(app, 'recents');
  await inviteAndAccept(app, owner, wsA, freshUser, 'viewer');

  const priv = await createPage(app, editor, wsA, { title: 'Private Visit Guard', visibility: 'private' });
  assert.equal(
    (await app.inject({ method: 'POST', url: `/pages/${priv.id}/visit`, headers: auth(freshUser.token) })).statusCode,
    404,
  );

  // Create 52 workspace pages in bulk and visit all 52 -> capped at 50!
  const pageIds: string[] = [];
  await withIdentity(owner.userId, async (tx) => {
    const bulk = Array.from({ length: 52 }, (_, i) => {
      const id = crypto.randomUUID();
      pageIds.push(id);
      return {
        id,
        workspaceId: wsA,
        parentId: null,
        visibility: 'workspace',
        title: `Recent Page ${i}`,
        position: `V${String(i).padStart(4, '0')}`,
        createdBy: owner.userId,
        updatedBy: owner.userId,
      };
    });
    await tx.page.createMany({ data: bulk });
  });

  for (const id of pageIds) {
    const v = await app.inject({
      method: 'POST',
      url: `/pages/${id}/visit`,
      headers: auth(freshUser.token),
    });
    assert.equal(v.statusCode, 200, v.body);
  }

  const recentRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/recent?limit=50`,
    headers: auth(freshUser.token),
  });
  assert.equal(recentRes.statusCode, 200);
  const recentItems = (JSON.parse(recentRes.body) as { items: Array<{ pageId: string }> }).items;
  assert.equal(recentItems.length, 50, 'should enforce max 50 recent visits per user');
  assert.equal(recentItems[0].pageId, pageIds[51], 'most recently visited page must be first');

  // Per-user isolation: viewer does not see freshUser's visits.
  const otherRecent = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/recent`,
    headers: auth(viewer.token),
  });
  assert.equal(otherRecent.statusCode, 200);
  const otherIds = (JSON.parse(otherRecent.body) as { items: Array<{ pageId: string }> }).items.map(
    (i) => i.pageId,
  );
  assert.ok(!otherIds.includes(pageIds[51]));

  // 90-day retention: backdate one visit to 91 days ago -> excluded from GET /recent and pruned on next visit.
  const agedPageId = pageIds[50];
  await withIdentity(freshUser.userId, async (tx) => {
    await tx.$executeRaw`
      UPDATE page_visits
      SET last_visited_at = now() - interval '91 days'
      WHERE user_id = ${freshUser.userId} AND page_id = ${agedPageId}
    `;
  });

  const afterAge = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/recent?limit=50`,
    headers: auth(freshUser.token),
  });
  const afterAgeIds = (JSON.parse(afterAge.body) as { items: Array<{ pageId: string }> }).items.map(
    (i) => i.pageId,
  );
  assert.ok(!afterAgeIds.includes(agedPageId), 'visits older than 90 days must not be returned');

  // Next visit prunes the 91-day-old row from the table.
  await app.inject({
    method: 'POST',
    url: `/pages/${pageIds[51]}/visit`,
    headers: auth(freshUser.token),
  });
  const remainingAged = await withIdentity(freshUser.userId, async (tx) =>
    tx.pageVisit.findUnique({ where: { userId_pageId: { userId: freshUser.userId, pageId: agedPageId } } }),
  );
  assert.equal(remainingAged, null, '91-day-old visit should be pruned on next visit');
});

test('tree move: drag-to-move re-parenting, reorder, role guard, and cycle prevention', async () => {
  const a = await createPage(app, editor, wsA, { title: 'Tree A', visibility: 'workspace' });
  const b = await createPage(app, editor, wsA, { title: 'Tree B', parentId: a.id });
  const c = await createPage(app, editor, wsA, { title: 'Tree C', parentId: b.id });
  const sibling = await createPage(app, editor, wsA, { title: 'Tree Sibling', visibility: 'workspace' });

  // Viewer cannot move pages (403).
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/pages/${c.id}`,
        headers: auth(viewer.token),
        payload: { parentId: null },
      })
    ).statusCode,
    403,
  );

  // Cycle prevention: moving A into itself (422).
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/pages/${a.id}`,
        headers: auth(editor.token),
        payload: { parentId: a.id },
      })
    ).statusCode,
    422,
  );

  // Cycle prevention: moving A into its own descendant C (422).
  const cycleRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${a.id}`,
    headers: auth(editor.token),
    payload: { parentId: c.id },
  });
  assert.equal(cycleRes.statusCode, 422, cycleRes.body);

  // Valid move: move C to be a child of sibling.
  const moveRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${c.id}`,
    headers: auth(editor.token),
    payload: { parentId: sibling.id },
  });
  assert.equal(moveRes.statusCode, 200, moveRes.body);
  const moved = JSON.parse(moveRes.body) as { parentId: string | null };
  assert.equal(moved.parentId, sibling.id);

  // Valid reorder: move A before sibling at root level.
  const reorderRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${a.id}`,
    headers: auth(editor.token),
    payload: { parentId: null, afterId: sibling.id },
  });
  assert.equal(reorderRes.statusCode, 200, reorderRes.body);
});
