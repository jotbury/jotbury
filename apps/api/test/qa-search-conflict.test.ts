// Jotbury — QA1 adversarial integration tests: workspace search & optimistic edit conflicts.
//
// Probes search tenancy/archive filtering, metacharacter safety, limit validation,
// large-document latency budget, anonymous share version bumping, concurrent PATCH
// conflict races, viewer force-write rejection, and 409 response minimalism.
// Tests titled "BUG:" assert the intended invariant and are expected to FAIL today.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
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

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const email = `qasc-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123!', name: `QASC ${label}` },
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

async function createBlockAs(
  app: App,
  actor: Actor,
  pageId: string,
  type: string,
  content: string,
): Promise<{ id: string; version: number }> {
  const res = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(actor.token),
    payload: { pageId, type, content },
  });
  assert.equal(res.statusCode, 200, `createBlock: ${res.body}`);
  return JSON.parse(res.body) as { id: string; version: number };
}

function tiptapDoc(text: string): string {
  return JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });
}

let app: App;
let superC: pg.Client;

before(async () => {
  app = buildApp();
  await app.ready();
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('search results never include pages of other workspaces or archived pages', async () => {
  const ownerA = await registerActor(app, 'srch-owner-a');
  const ownerB = await registerActor(app, 'srch-owner-b');
  const needle = `qaneedle${Date.now().toString(36)}`;

  const activePageA = await createPageAs(app, ownerA, ownerA.workspaceId, `Active ${needle}`);
  await createBlockAs(app, ownerA, activePageA, 'doc', tiptapDoc(`Active body ${needle}`));

  const archivedPageA = await createPageAs(app, ownerA, ownerA.workspaceId, `Archived ${needle}`);
  await createBlockAs(app, ownerA, archivedPageA, 'doc', tiptapDoc(`Archived body ${needle}`));
  await superC.query(`UPDATE pages SET is_archived = true WHERE id = $1`, [archivedPageA]);

  const pageB = await createPageAs(app, ownerB, ownerB.workspaceId, `Other WS ${needle}`);
  await createBlockAs(app, ownerB, pageB, 'doc', tiptapDoc(`Other WS body ${needle}`));

  const resA = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${ownerA.workspaceId}&q=${encodeURIComponent(needle)}`,
    headers: auth(ownerA.token),
  });
  assert.equal(resA.statusCode, 200, resA.body);
  const bodyA = JSON.parse(resA.body) as { items: Array<{ id: string; title: string }> };
  assert.deepEqual(
    bodyA.items.map((i) => i.id),
    [activePageA],
    'search must return only active pages of the caller workspace',
  );

  // Cross-workspace search attempt must 404.
  const cross = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${ownerB.workspaceId}&q=${encodeURIComponent(needle)}`,
    headers: auth(ownerA.token),
  });
  assert.equal(cross.statusCode, 404, `cross-workspace search must 404, got ${cross.statusCode}`);
});

test('search metacharacters, very long strings, unicode, and emoji never return 500', async () => {
  const owner = await registerActor(app, 'srch-meta');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Normal Reference Page');
  await createBlockAs(app, owner, pageId, 'doc', tiptapDoc('Ordinary text without special chars'));

  const validQueries = [
    '%',
    '_',
    '\\',
    "'",
    '"',
    ':*',
    '&',
    '|',
    '!',
    '<->',
    'a'.repeat(100),
    'café naïve résumé 日本語 العربية',
    '🚀🔥✨🎉',
    `mix % _ \\ ' " :* & | ! <-> end`,
  ];

  for (const q of validQueries) {
    const res = await app.inject({
      method: 'GET',
      url: `/search?workspaceId=${owner.workspaceId}&q=${encodeURIComponent(q)}`,
      headers: auth(owner.token),
    });
    assert.notEqual(res.statusCode, 500, `query ${JSON.stringify(q)} must never 500: ${res.body}`);
    assert.equal(res.statusCode, 200, `query ${JSON.stringify(q)} expected 200, got ${res.statusCode}: ${res.body}`);
  }

  // Wildcard '%' must be escaped and NOT match the unrelated page.
  const pctRes = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${owner.workspaceId}&q=${encodeURIComponent('%%%')}`,
    headers: auth(owner.token),
  });
  assert.equal(pctRes.statusCode, 200);
  const pctItems = (JSON.parse(pctRes.body) as { items: unknown[] }).items;
  assert.equal(pctItems.length, 0, 'escaped % wildcard must not match unrelated pages');

  // Very long strings (> 100 chars) must return 400, never 500.
  for (const longQ of ['a'.repeat(101), 'z'.repeat(2000)]) {
    const res = await app.inject({
      method: 'GET',
      url: `/search?workspaceId=${owner.workspaceId}&q=${encodeURIComponent(longQ)}`,
      headers: auth(owner.token),
    });
    assert.equal(res.statusCode, 400, `overlong query (${longQ.length} chars) must return 400, got ${res.statusCode}`);
  }
});

test('search limit param bounds (0, -1, 51, NaN, 1e9) return 400', async () => {
  const owner = await registerActor(app, 'srch-limit');
  await createPageAs(app, owner, owner.workspaceId, 'Limit Bound Page');

  for (const badLimit of ['0', '-1', '51', 'NaN', '1e9', '1.5', '']) {
    const res = await app.inject({
      method: 'GET',
      url: `/search?workspaceId=${owner.workspaceId}&q=Limit&limit=${encodeURIComponent(badLimit)}`,
      headers: auth(owner.token),
    });
    assert.equal(res.statusCode, 400, `limit=${badLimit} must return 400, got ${res.statusCode}: ${res.body}`);
  }

  // Control: min (1) and max (50) succeed.
  for (const goodLimit of ['1', '50']) {
    const res = await app.inject({
      method: 'GET',
      url: `/search?workspaceId=${owner.workspaceId}&q=Limit&limit=${goodLimit}`,
      headers: auth(owner.token),
    });
    assert.equal(res.statusCode, 200, `limit=${goodLimit} expected 200, got ${res.statusCode}`);
  }
});

test('search with a 2 MB document in a block completes inside the transaction limit', async () => {
  const owner = await registerActor(app, 'srch-2mb');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Large Doc Page');
  const needle = `twombneedle${Date.now().toString(36)}`;

  // Build a ~2.1 MB valid Tiptap doc JSON (2100 paragraphs x ~1000 chars each, well below 50k nodes).
  const filler = 'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(18); // ~990 chars
  const paragraphs = Array.from({ length: 2100 }, () => ({
    type: 'paragraph',
    content: [{ type: 'text', text: filler }],
  }));
  paragraphs.push({
    type: 'paragraph',
    content: [{ type: 'text', text: `tail marker ${needle}` }],
  });
  const bigJson = JSON.stringify({ type: 'doc', content: paragraphs });
  assert.ok(Buffer.byteLength(bigJson, 'utf8') > 2 * 1024 * 1024, 'fixture must exceed 2 MB');

  // Insert directly via withIdentity to bypass Fastify's 1 MB HTTP bodyLimit.
  await withIdentity(owner.userId, (tx) =>
    tx.block.create({
      data: {
        pageId,
        workspaceId: owner.workspaceId,
        position: 'V',
        type: 'doc',
        content: bigJson,
        createdBy: owner.userId,
        updatedBy: owner.userId,
      },
    }),
  );

  const started = Date.now();
  const res = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${owner.workspaceId}&q=${encodeURIComponent(needle)}`,
    headers: auth(owner.token),
  });
  const elapsedMs = Date.now() - started;

  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body) as { items: Array<{ id: string }> };
  assert.equal(body.items.length, 1, 'needle in 2 MB document must be found');
  assert.equal(body.items[0].id, pageId);
  // The guard is "no pathological scan": the request must finish inside the 5 s interactive-transaction limit
  // (anything slower is a 500, asserted above). A tighter wall-clock bound only measures how busy the box is.
  assert.ok(elapsedMs < 5000, `search over 2 MB doc exceeded the 5s transaction limit: took ${elapsedMs}ms`);
});

test('BUG: anonymous share write (POST /share/:token/blocks) must bump blocks.version', async () => {
  const owner = await registerActor(app, 'sh-ver-upsert');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Share Version Upsert');
  const block = await createBlockAs(app, owner, pageId, 'text', 'v1 content');
  assert.equal(block.version, 1);

  const shRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shRes.statusCode, 200, shRes.body);
  const { token } = JSON.parse(shRes.body) as { token: string };

  const upsert = await app.inject({
    method: 'POST',
    url: `/share/${token}/blocks`,
    payload: {
      blockId: block.id,
      position: 'V',
      type: 'text',
      content: 'edited anonymously via share',
    },
  });
  assert.equal(upsert.statusCode, 200, upsert.body);

  const verRes = await app.inject({
    method: 'GET',
    url: `/blocks/${block.id}/version`,
    headers: auth(owner.token),
  });
  assert.equal(verRes.statusCode, 200, verRes.body);
  const verBody = JSON.parse(verRes.body) as { version: number };
  assert.equal(
    verBody.version,
    2,
    `anonymous share upsert must increment blocks.version from 1 to 2, got ${verBody.version}`,
  );
});

test('BUG: anonymous share delete (DELETE /share/:token/blocks/:blockId) must bump blocks.version', async () => {
  const owner = await registerActor(app, 'sh-ver-del');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Share Version Delete');
  const block = await createBlockAs(app, owner, pageId, 'text', 'to be deleted via share');
  assert.equal(block.version, 1);

  const shRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shRes.statusCode, 200, shRes.body);
  const { token } = JSON.parse(shRes.body) as { token: string };

  const delRes = await app.inject({
    method: 'DELETE',
    url: `/share/${token}/blocks/${block.id}`,
  });
  assert.equal(delRes.statusCode, 200, delRes.body);

  const row = await superC.query<{ version: number; deleted_at: Date | null }>(
    `SELECT version, deleted_at FROM blocks WHERE id = $1`,
    [block.id],
  );
  assert.equal(row.rows.length, 1);
  assert.ok(row.rows[0].deleted_at !== null, 'block must be soft-deleted');
  assert.equal(
    row.rows[0].version,
    2,
    `anonymous share delete must increment blocks.version from 1 to 2, got ${row.rows[0].version}`,
  );
});

test('20 concurrent PATCHes with the same baseVersion yield exactly one 200 and nineteen 409s', async () => {
  const owner = await registerActor(app, 'conc-patch');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Concurrent Patch Page');
  const block = await createBlockAs(app, owner, pageId, 'text', 'v1');
  assert.equal(block.version, 1);

  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      app.inject({
        method: 'PATCH',
        url: `/blocks/${block.id}`,
        headers: auth(owner.token),
        payload: { content: `concurrent-edit-${i}`, baseVersion: 1 },
      }),
    ),
  );

  const okCount = results.filter((r) => r.statusCode === 200).length;
  const conflictCount = results.filter((r) => r.statusCode === 409).length;
  assert.equal(okCount, 1, `expected exactly 1 winner (200), got ${okCount}`);
  assert.equal(conflictCount, 19, `expected 19 conflicts (409), got ${conflictCount}`);

  const verRes = await app.inject({
    method: 'GET',
    url: `/blocks/${block.id}/version`,
    headers: auth(owner.token),
  });
  assert.equal(verRes.statusCode, 200);
  assert.equal((JSON.parse(verRes.body) as { version: number }).version, 2);
});

test('PATCH /blocks/:id with force=true by a viewer returns 403 and leaves block unchanged', async () => {
  const owner = await registerActor(app, 'force-owner');
  const viewer = await registerActor(app, 'force-viewer');
  const ws = owner.workspaceId;

  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.token),
    payload: { workspaceId: ws, email: viewer.email, role: 'viewer' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(viewer.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, acc.body);

  const pageId = await createPageAs(app, owner, ws, 'Force Guard Page');
  const block = await createBlockAs(app, owner, pageId, 'text', 'Untouched');

  const forced = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(viewer.token),
    payload: { content: 'Viewer Force Overwrite', baseVersion: 1, force: true },
  });
  assert.equal(forced.statusCode, 403, `viewer force PATCH must 403, got ${forced.statusCode}: ${forced.body}`);
  assert.deepEqual(JSON.parse(forced.body), { error: 'forbidden' });

  const blocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${pageId}/blocks`,
    headers: auth(owner.token),
  });
  assert.equal(blocksRes.statusCode, 200);
  const blocks = JSON.parse(blocksRes.body) as Array<{ id: string; content: string; version: number }>;
  assert.equal(blocks[0].content, 'Untouched');
  assert.equal(blocks[0].version, 1);
});

test('409 conflict body contains only error, currentVersion, and updatedAt', async () => {
  const owner = await registerActor(app, 'conf-body');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Conflict Shape Page');
  const block = await createBlockAs(app, owner, pageId, 'text', 'v1');

  const advance = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(owner.token),
    payload: { content: 'SECRET_V2_CONTENT', baseVersion: 1 },
  });
  assert.equal(advance.statusCode, 200, advance.body);

  const stale = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(owner.token),
    payload: { content: 'stale v1 edit', baseVersion: 1 },
  });
  assert.equal(stale.statusCode, 409, stale.body);

  const body = JSON.parse(stale.body) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(body).sort(),
    ['currentVersion', 'error', 'updatedAt'],
    `409 body must contain ONLY error, currentVersion, updatedAt; got keys: ${Object.keys(body).join(', ')}`,
  );
  assert.equal(body.error, 'conflict');
  assert.equal(body.currentVersion, 2);
  assert.equal(typeof body.updatedAt, 'string');
  assert.equal(Number.isNaN(Date.parse(body.updatedAt as string)), false, 'updatedAt must be a valid ISO timestamp');
  assert.equal(stale.body.includes('SECRET_V2_CONTENT'), false, '409 must not leak block content');
});
