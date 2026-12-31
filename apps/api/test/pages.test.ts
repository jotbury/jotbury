import test, { mock } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { emojiForTitle } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { imagePath } from '../src/images/service.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { SUPER_CFG } from './guests-helpers.ts';

process.env.IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-pages-images-'));

const BOUNDARY = 'jotburypagesimgboundary42';

function multipartBody(filename: string, fileBytes: Buffer): Buffer {
  const head = Buffer.from(
    `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  return Buffer.concat([head, fileBytes, tail]);
}

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function setup(name: string): Promise<{ app: App; token: string; userId: string; workspaceId: string }> {
  const app = buildApp();
  const email = `pg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200);
  const { accessToken, user } = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) });
  const workspaces = JSON.parse(wsRes.body);
  return { app, token: accessToken, userId: user.id, workspaceId: workspaces[0].id };
}

test('page CRUD: create, list, get, update, delete', async () => {
  const { app, token, workspaceId } = await setup('Page User');

  const c = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId, title: 'My First Page' },
  });
  assert.equal(c.statusCode, 200);
  const page = JSON.parse(c.body);
  assert.equal(page.title, 'My First Page');
  assert.ok(page.id && page.position);

  const l = await app.inject({ method: 'GET', url: `/pages?workspaceId=${workspaceId}`, headers: auth(token) });
  assert.equal(l.statusCode, 200);
  assert.ok(JSON.parse(l.body).length >= 1);

  const g = await app.inject({ method: 'GET', url: `/pages/${page.id}`, headers: auth(token) });
  assert.equal(g.statusCode, 200);
  assert.equal(JSON.parse(g.body).title, 'My First Page');

  const u = await app.inject({
    method: 'PATCH',
    url: `/pages/${page.id}`,
    headers: auth(token),
    payload: { title: 'Renamed' },
  });
  assert.equal(u.statusCode, 200);
  assert.equal(JSON.parse(u.body).title, 'Renamed');

  const d = await app.inject({ method: 'DELETE', url: `/pages/${page.id}`, headers: auth(token) });
  assert.equal(d.statusCode, 200);

  const g2 = await app.inject({ method: 'GET', url: `/pages/${page.id}`, headers: auth(token) });
  assert.equal(g2.statusCode, 404, 'deleted page is gone');
  await app.close();
});

test('pages append in order (fractional positions)', async () => {
  const { app, token, workspaceId } = await setup('Order User');
  for (const t of ['A', 'B', 'C']) {
    await app.inject({ method: 'POST', url: '/pages', headers: auth(token), payload: { workspaceId, title: t } });
  }
  const l = await app.inject({ method: 'GET', url: `/pages?workspaceId=${workspaceId}`, headers: auth(token) });
  const titles = JSON.parse(l.body)
    .map((p: { title: string }) => p.title)
    .filter((t: string) => t !== 'Getting started'); // onboarding page seeded into every new workspace
  assert.deepEqual(titles, ['A', 'B', 'C'], 'pages come back in creation order');
  await app.close();
});

test('cross-tenant isolation: a page in another workspace is invisible', async () => {
  const a = await setup('User A');
  const b = await setup('User B');

  const c = await a.app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(a.token),
    payload: { workspaceId: a.workspaceId, title: 'A private page' },
  });
  const page = JSON.parse(c.body);

  // B cannot GET A's page by id.
  const g = await b.app.inject({ method: 'GET', url: `/pages/${page.id}`, headers: auth(b.token) });
  assert.equal(g.statusCode, 404, 'B cannot read A page by id');

  // B listing their own workspace sees no A pages.
  const l = await b.app.inject({ method: 'GET', url: `/pages?workspaceId=${b.workspaceId}`, headers: auth(b.token) });
  const bTitles = (JSON.parse(l.body) as Array<{ title: string }>).map((p) => p.title);
  assert.deepEqual(bTitles, ['Getting started'], 'B sees only their own onboarding page, none of A');

  // B cannot delete A's page.
  const d = await b.app.inject({ method: 'DELETE', url: `/pages/${page.id}`, headers: auth(b.token) });
  assert.equal(d.statusCode, 404, 'B cannot delete A page');

  await a.app.close();
  await b.app.close();
});

test('creating a page in a workspace you are not a member of is rejected', async () => {
  const { app, token } = await setup('Loner');
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId: '00000000-0000-0000-0000-000000000000', title: 'nope' },
  });
  assert.equal(res.statusCode, 404, 'foreign workspace -> 404, not 500');
  await app.close();
});

test('DELETE /pages/:id with content-type: application/json and empty body succeeds', async () => {
  const { app, token, workspaceId } = await setup('Delete Header User');
  const c = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId, title: 'To Delete' },
  });
  assert.equal(c.statusCode, 200);
  const page = JSON.parse(c.body) as { id: string };

  const d = await app.inject({
    method: 'DELETE',
    url: `/pages/${page.id}`,
    headers: { ...auth(token), 'content-type': 'application/json' },
  });
  assert.equal(d.statusCode, 200);
  assert.deepEqual(JSON.parse(d.body), { ok: true, deleted: 1, deletedIds: [page.id] });

  const g = await app.inject({ method: 'GET', url: `/pages/${page.id}`, headers: auth(token) });
  assert.equal(g.statusCode, 404, 'deleted page is gone');
  await app.close();
});

test('POST with content-type: application/json and malformed JSON body returns 400', async () => {
  const { app, token } = await setup('Malformed JSON User');
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: { ...auth(token), 'content-type': 'application/json' },
    payload: '{"workspaceId":',
  });
  assert.equal(res.statusCode, 400);
  await app.close();
});

test('JSON body with __proto__ poisoning is still rejected with 400', async () => {
  const { app, token, workspaceId } = await setup('Proto Poison User');
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: { ...auth(token), 'content-type': 'application/json' },
    payload: `{"workspaceId":"${workspaceId}","title":"x","__proto__":{"polluted":true}}`,
  });
  assert.equal(res.statusCode, 400);
  await app.close();
});

test('GET /pages?all=1 returns root, sub-page, and sub-sub-page in one list and enforces tenancy', async () => {
  const a = await setup('Tree Owner');
  const b = await setup('Tree Stranger');

  const p1 = JSON.parse((await a.app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(a.token),
    payload: { workspaceId: a.workspaceId, title: 'Root' },
  })).body) as { id: string };

  const p2 = JSON.parse((await a.app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(a.token),
    payload: { workspaceId: a.workspaceId, parentId: p1.id, title: 'Child' },
  })).body) as { id: string };

  const p3 = JSON.parse((await a.app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(a.token),
    payload: { workspaceId: a.workspaceId, parentId: p2.id, title: 'Grandchild' },
  })).body) as { id: string };

  const listAll = await a.app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${a.workspaceId}&all=1`,
    headers: auth(a.token),
  });
  assert.equal(listAll.statusCode, 200);
  const ids = (JSON.parse(listAll.body) as Array<{ id: string }>).map((p) => p.id);
  assert.ok(ids.includes(p1.id));
  assert.ok(ids.includes(p2.id));
  assert.ok(ids.includes(p3.id));

  // Default without all=1 still returns only root pages.
  const listRoot = await a.app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${a.workspaceId}`,
    headers: auth(a.token),
  });
  const rootIds = (JSON.parse(listRoot.body) as Array<{ id: string }>).map((p) => p.id);
  const nonOnboardingRoots = (JSON.parse(listRoot.body) as Array<{ id: string; title: string }>)
    .filter((p) => p.title !== 'Getting started')
    .map((p) => p.id);
  assert.deepStrictEqual(nonOnboardingRoots, [p1.id]);
  assert.equal(rootIds.length, 2, 'only the root page plus the seeded onboarding page');

  // Another user cannot list A's workspace pages with all=1.
  const bForeign = await b.app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${a.workspaceId}&all=1`,
    headers: auth(b.token),
  });
  assert.equal(bForeign.statusCode, 404);

  const bOwn = await b.app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${b.workspaceId}&all=1`,
    headers: auth(b.token),
  });
  assert.equal(bOwn.statusCode, 200);
  assert.deepEqual(
    (JSON.parse(bOwn.body) as Array<{ title: string }>).map((p) => p.title),
    ['Getting started'],
    'B sees only their own onboarding page, none of A',
  );

  await a.app.close();
  await b.app.close();
});

test('DELETE /pages/:id deletes descendants, unlinks image files, and preserves other files on 404/cross-tenant', async () => {
  const a = await setup('Delete Tree Owner');
  const b = await setup('Delete Tree Stranger');

  const p1 = JSON.parse((await a.app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(a.token),
    payload: { workspaceId: a.workspaceId, title: 'Root' },
  })).body) as { id: string };

  const p2 = JSON.parse((await a.app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(a.token),
    payload: { workspaceId: a.workspaceId, parentId: p1.id, title: 'Child' },
  })).body) as { id: string };

  const p3 = JSON.parse((await a.app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(a.token),
    payload: { workspaceId: a.workspaceId, parentId: p2.id, title: 'Grandchild' },
  })).body) as { id: string };

  // Another user's delete attempt -> 404, and child survives.
  const foreignDel = await b.app.inject({
    method: 'DELETE',
    url: `/pages/${p1.id}`,
    headers: auth(b.token),
  });
  assert.equal(foreignDel.statusCode, 404);
  const afterForeign = await a.app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${a.workspaceId}&all=1`,
    headers: auth(a.token),
  });
  const idsAfterForeign = (JSON.parse(afterForeign.body) as Array<{ id: string }>).map((p) => p.id);
  assert.ok(idsAfterForeign.includes(p1.id) && idsAfterForeign.includes(p2.id) && idsAfterForeign.includes(p3.id));

  // Upload an image to the child page and verify it is on disk.
  const pngBytes = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
  const up = await a.app.inject({
    method: 'POST',
    url: `/api/pages/${p2.id}/images`,
    headers: {
      ...auth(a.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('photo.png', pngBytes),
  });
  assert.equal(up.statusCode, 200);
  const imageId = (JSON.parse(up.body) as { id: string }).id;
  const imgFile = imagePath({ id: imageId, ext: 'png' });
  assert.equal(fs.existsSync(imgFile), true, 'uploaded image exists on disk');

  // Non-existent page delete -> 404 and touches no files.
  const missingDel = await a.app.inject({
    method: 'DELETE',
    url: '/pages/00000000-0000-0000-0000-000000000000',
    headers: auth(a.token),
  });
  assert.equal(missingDel.statusCode, 404);
  assert.equal(fs.existsSync(imgFile), true, 'failed delete leaves image file untouched');

  // Deleting the root removes root, child, grandchild, and unlinks the image file.
  const del = await a.app.inject({
    method: 'DELETE',
    url: `/pages/${p1.id}`,
    headers: auth(a.token),
  });
  assert.equal(del.statusCode, 200);
  const delBody = JSON.parse(del.body) as { ok: boolean; deleted: number; deletedIds: string[] };
  assert.equal(delBody.ok, true);
  assert.equal(delBody.deleted, 3);
  assert.deepEqual(new Set(delBody.deletedIds), new Set([p1.id, p2.id, p3.id]));

  const afterDel = await a.app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${a.workspaceId}&all=1`,
    headers: auth(a.token),
  });
  const idsAfterDel = (JSON.parse(afterDel.body) as Array<{ id: string }>).map((p) => p.id);
  assert.equal(idsAfterDel.includes(p1.id), false);
  assert.equal(idsAfterDel.includes(p2.id), false);
  assert.equal(idsAfterDel.includes(p3.id), false);
  // Delete now moves the tree to trash: the image file survives until the page is permanently deleted.
  assert.equal(fs.existsSync(imgFile), true, 'image file is kept while the page tree is in the trash');
  const perm = await a.app.inject({
    method: 'DELETE',
    url: `/pages/${p1.id}/permanent`,
    headers: auth(a.token),
  });
  assert.equal(perm.statusCode, 200, perm.body);
  assert.equal(fs.existsSync(imgFile), false, 'image file is unlinked after permanent delete of the page tree');

  await a.app.close();
  await b.app.close();
});

test('page icon: auto-assigned on first non-empty title, preserved when removed or already set, max 16 chars', async () => {
  const { app, token, workspaceId } = await setup('Icon User');

  const c1 = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId, title: '' },
  });
  assert.equal(c1.statusCode, 200);
  const page1 = JSON.parse(c1.body) as { id: string; icon: string | null };
  assert.equal(page1.icon, null);

  // First non-empty title PATCH assigns an emoji icon matching emojiForTitle.
  const u1 = await app.inject({
    method: 'PATCH',
    url: `/pages/${page1.id}`,
    headers: auth(token),
    payload: { title: 'API Design Notes' },
  });
  assert.equal(u1.statusCode, 200);
  assert.equal((JSON.parse(u1.body) as { icon: string | null }).icon, emojiForTitle('API Design Notes'));

  // Explicitly removing icon ('') keeps '' on subsequent title edits.
  const u2 = await app.inject({
    method: 'PATCH',
    url: `/pages/${page1.id}`,
    headers: auth(token),
    payload: { icon: '' },
  });
  assert.equal(u2.statusCode, 200);
  assert.equal((JSON.parse(u2.body) as { icon: string | null }).icon, '');

  const u3 = await app.inject({
    method: 'PATCH',
    url: `/pages/${page1.id}`,
    headers: auth(token),
    payload: { title: 'Lisbon travel plan' },
  });
  assert.equal(u3.statusCode, 200);
  assert.equal((JSON.parse(u3.body) as { icon: string | null }).icon, '');

  // Explicit icon set with a title in the same PATCH is kept (no overwrite).
  const c2 = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId, title: '' },
  });
  assert.equal(c2.statusCode, 200);
  const page2 = JSON.parse(c2.body) as { id: string };

  const u4 = await app.inject({
    method: 'PATCH',
    url: `/pages/${page2.id}`,
    headers: auth(token),
    payload: { title: 'Lisbon travel plan', icon: '🚀' },
  });
  assert.equal(u4.statusCode, 200);
  assert.equal((JSON.parse(u4.body) as { icon: string | null }).icon, '🚀');

  // A page with a non-null icon keeps it when the title changes.
  const u5 = await app.inject({
    method: 'PATCH',
    url: `/pages/${page2.id}`,
    headers: auth(token),
    payload: { title: 'Coffee notes' },
  });
  assert.equal(u5.statusCode, 200);
  assert.equal((JSON.parse(u5.body) as { icon: string | null }).icon, '🚀');

  // Icon longer than 16 chars is rejected with 400.
  const bad = await app.inject({
    method: 'PATCH',
    url: `/pages/${page2.id}`,
    headers: auth(token),
    payload: { icon: 'a'.repeat(17) },
  });
  assert.equal(bad.statusCode, 400);

  await app.close();
});

test('DELETE /pages/:id does not traverse into a second workspace even if parentId points across workspaces', async () => {
  const { app, token, userId, workspaceId: ws1 } = await setup('Cross WS Delete');
  await appAuthPrisma.$queryRawUnsafe(`SELECT public.bootstrap_user_workspace($1, $2)`, userId, 'Second');
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(token) });
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  const ws2 = workspaces.find((w) => w.id !== ws1)!.id;

  const p1 = JSON.parse((await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId: ws1, title: 'WS1 Root' },
  })).body) as { id: string };

  const p2 = JSON.parse((await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId: ws2, title: 'WS2 Foreign Child' },
  })).body) as { id: string };

  await withIdentity(userId, (tx) =>
    tx.page.update({ where: { id: p2.id }, data: { parentId: p1.id } }),
  );

  const del = await app.inject({ method: 'DELETE', url: `/pages/${p1.id}`, headers: auth(token) });
  assert.equal(del.statusCode, 200);
  assert.deepEqual(JSON.parse(del.body), { ok: true, deleted: 1, deletedIds: [p1.id] });

  const survivor = await app.inject({ method: 'GET', url: `/pages/${p2.id}`, headers: auth(token) });
  assert.equal(survivor.statusCode, 200, 'page in second workspace must survive deleting first workspace page');

  await app.close();
});

test('DELETE /pages/:id handles a parent cycle without hanging and deletes both pages', async () => {
  const { app, token, workspaceId } = await setup('Cycle Delete');
  const a = JSON.parse((await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId, title: 'Cycle A' },
  })).body) as { id: string };
  const b = JSON.parse((await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId, title: 'Cycle B' },
  })).body) as { id: string };

  // As an older version could store it: the database refuses a new loop (page_loop_guard in rls.sql).
  const superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await superC.query('SET session_replication_role = replica');
  await superC.query('UPDATE pages SET parent_id = CASE id WHEN $1 THEN $2 ELSE $1 END WHERE id IN ($1, $2)', [a.id, b.id]);
  await superC.end();

  const del = await app.inject({ method: 'DELETE', url: `/pages/${a.id}`, headers: auth(token) });
  assert.equal(del.statusCode, 200);
  const body = JSON.parse(del.body) as { ok: boolean; deleted: number; deletedIds: string[] };
  assert.equal(body.ok, true);
  assert.equal(body.deleted, 2);
  assert.deepEqual(new Set(body.deletedIds), new Set([a.id, b.id]));

  const ga = await app.inject({ method: 'GET', url: `/pages/${a.id}`, headers: auth(token) });
  const gb = await app.inject({ method: 'GET', url: `/pages/${b.id}`, headers: auth(token) });
  assert.equal(ga.statusCode, 404);
  assert.equal(gb.statusCode, 404);

  await app.close();
});

test('DELETE /pages/:id deletes a 12-level deep chain in one recursive query', async () => {
  const { app, token, workspaceId } = await setup('Deep Chain');
  let parentId: string | null = null;
  const createdIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/pages',
      headers: auth(token),
      payload: { workspaceId, parentId, title: `Level ${i}` },
    });
    assert.equal(res.statusCode, 200);
    const page = JSON.parse(res.body) as { id: string };
    createdIds.push(page.id);
    parentId = page.id;
  }

  const del = await app.inject({ method: 'DELETE', url: `/pages/${createdIds[0]}`, headers: auth(token) });
  assert.equal(del.statusCode, 200);
  const body = JSON.parse(del.body) as { ok: boolean; deleted: number; deletedIds: string[] };
  assert.equal(body.ok, true);
  assert.equal(body.deleted, 12);
  assert.deepEqual(new Set(body.deletedIds), new Set(createdIds));

  const remaining = await app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${workspaceId}&all=1`,
    headers: auth(token),
  });
  assert.equal(remaining.statusCode, 200);
  assert.deepEqual(
    (JSON.parse(remaining.body) as Array<{ title: string }>).filter((p) => p.title !== 'Getting started'),
    [],
  );

  await app.close();
});

test('listing pages: an unexpected database error is a plain 500, never a 404 and never the error text', async () => {
  const { app, token, workspaceId } = await setup('List Error');
  // An error that is not NotFound: the GET /pages handler must rethrow it to the app's error handler, not answer it.
  const failing = mock.method(appUserPrisma, '$transaction', async () => {
    throw new Error('prisma: invalid byte sequence for encoding "UTF8": 0x00');
  });
  const res = await app
    .inject({ method: 'GET', url: `/pages?workspaceId=${workspaceId}&search=ab`, headers: auth(token) })
    .finally(() => failing.mock.restore());
  assert.equal(res.statusCode, 500, res.body);
  assert.doesNotMatch(res.body, /byte|0x00|invalid|prisma/i);
  // The same list without the error answers normally.
  const ok = await app.inject({ method: 'GET', url: `/pages?workspaceId=${workspaceId}&search=ab`, headers: auth(token) });
  assert.equal(ok.statusCode, 200, ok.body);
  await app.close();
});
