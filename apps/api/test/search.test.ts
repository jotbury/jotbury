import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDocText } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { MAX_SNIPPET_CHARS } from '../src/search/service.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface SearchHit {
  id: string;
  title: string;
  icon: string | null;
  parentId: string | null;
  databaseId: string | null;
  kind: 'page' | 'row';
  snippet: string;
  matchedIn: 'title' | 'body';
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function docJson(...paragraphs: string[]): string {
  return JSON.stringify({
    type: 'doc',
    content: paragraphs.map((text) => ({
      type: 'paragraph',
      content: [{ type: 'text', text }],
    })),
  });
}

async function setup(
  name: string,
): Promise<{ app: App; token: string; userId: string; email: string; workspaceId: string }> {
  const app = buildApp();
  const email = `srch${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200);
  const { accessToken, user } = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) });
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return { app, token: accessToken, userId: user.id, email, workspaceId: workspaces[0].id };
}

async function seedPage(
  app: App,
  token: string,
  workspaceId: string,
  title: string,
  bodyContent?: string,
): Promise<{ pageId: string; blockId?: string }> {
  const pRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId, title },
  });
  assert.equal(pRes.statusCode, 200);
  const page = JSON.parse(pRes.body) as { id: string };
  if (bodyContent === undefined) return { pageId: page.id };

  const bRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId: page.id, type: 'doc', content: bodyContent },
  });
  assert.equal(bRes.statusCode, 200);
  const block = JSON.parse(bRes.body) as { id: string };
  return { pageId: page.id, blockId: block.id };
}

test('search finds by title (exact, prefix, word) and body text, case-insensitive, ranked title > body', async () => {
  const { app, token, workspaceId } = await setup('Rank User');

  const bodyOnly = await seedPage(
    app,
    token,
    workspaceId,
    'Weekly Notes',
    docJson('We discussed the QUARTZ migration plan and timeline in detail.'),
  );
  const wordTitle = await seedPage(
    app,
    token,
    workspaceId,
    'Project Quartz Overview',
    docJson('General project summary.'),
  );
  const prefixTitle = await seedPage(
    app,
    token,
    workspaceId,
    'Quartzite Architecture',
    docJson('Stone layers and foundations.'),
  );
  const exactTitle = await seedPage(
    app,
    token,
    workspaceId,
    'Quartz',
    docJson('Core specification.'),
  );

  const res = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent('quartz')}`,
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200);
  const { items } = JSON.parse(res.body) as { items: SearchHit[] };

  assert.equal(items.length, 4);
  assert.equal(items[0].id, exactTitle.pageId, 'exact title hit ranks first');
  assert.equal(items[0].matchedIn, 'title');
  assert.equal(items[1].id, prefixTitle.pageId, 'prefix title hit ranks second');
  assert.equal(items[1].matchedIn, 'title');
  assert.equal(items[2].id, wordTitle.pageId, 'word title hit ranks third');
  assert.equal(items[2].matchedIn, 'title');
  assert.equal(items[3].id, bodyOnly.pageId, 'body hit ranks below title hits');
  assert.equal(items[3].matchedIn, 'body');
  assert.ok(items[3].snippet.toLowerCase().includes('quartz'), 'body snippet includes matching context');

  // Case-insensitive body search via prefix (3+ chars ILIKE fallback).
  const prefixRes = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent('MIGRAT')}`,
    headers: auth(token),
  });
  assert.equal(prefixRes.statusCode, 200);
  const prefixBody = JSON.parse(prefixRes.body) as { items: SearchHit[] };
  assert.equal(prefixBody.items.length, 1);
  assert.equal(prefixBody.items[0].id, bodyOnly.pageId);
  assert.equal(prefixBody.items[0].matchedIn, 'body');

  await app.close();
});

test('cross-tenant isolation: another user gets 404 on foreign workspace and zero hits in own workspace', async () => {
  const a = await setup('Search Owner');
  const b = await setup('Search Stranger');

  await seedPage(
    a.app,
    a.token,
    a.workspaceId,
    'Secret Zephyr Roadmap',
    docJson('Confidential zephyr launch coordinates.'),
  );

  // Stranger querying their own workspace sees zero results.
  const bOwn = await b.app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(b.workspaceId)}&q=zephyr`,
    headers: auth(b.token),
  });
  assert.equal(bOwn.statusCode, 200);
  assert.deepEqual((JSON.parse(bOwn.body) as { items: SearchHit[] }).items, []);

  // Stranger passing A's workspaceId gets 404 (non-member).
  const bForeign = await b.app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(a.workspaceId)}&q=zephyr`,
    headers: auth(b.token),
  });
  assert.equal(bForeign.statusCode, 404);

  // Unauthenticated caller gets 401.
  const noAuth = await a.app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(a.workspaceId)}&q=zephyr`,
  });
  assert.equal(noAuth.statusCode, 401);

  await a.app.close();
  await b.app.close();
});

test('malformed JSON in one doc block does not break search for valid pages', async () => {
  const { app, token, userId, workspaceId } = await setup('Malformed User');

  // The API now rejects malformed doc JSON on write, so plant it directly (legacy rows / direct SQL).
  const broken = await seedPage(app, token, workspaceId, 'Broken Doc', docJson('placeholder'));
  await withIdentity(userId, (tx) =>
    tx.block.update({ where: { id: broken.blockId! }, data: { content: '{this is not valid json' } }),
  );
  const good = await seedPage(
    app,
    token,
    workspaceId,
    'Healthy Doc',
    docJson('Contains the nebula keyword safely.'),
  );

  const res = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=nebula`,
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200);
  const { items } = JSON.parse(res.body) as { items: SearchHit[] };
  assert.equal(items.length, 1);
  assert.equal(items[0].id, good.pageId);

  await app.close();
});

test('archived pages and soft-deleted doc blocks are excluded; empty title becomes Untitled', async () => {
  const { app, token, userId, workspaceId } = await setup('Exclusion User');

  const archived = await seedPage(
    app,
    token,
    workspaceId,
    'Archived Solstice',
    docJson('Solstice archived content.'),
  );
  await withIdentity(userId, (tx) =>
    tx.page.update({ where: { id: archived.pageId }, data: { isArchived: true } }),
  );

  const softDeletedBlockPage = await seedPage(
    app,
    token,
    workspaceId,
    'Plain Page',
    docJson('Solstice in deleted block.'),
  );
  const delBlock = await app.inject({
    method: 'DELETE',
    url: `/blocks/${softDeletedBlockPage.blockId}`,
    headers: auth(token),
  });
  assert.equal(delBlock.statusCode, 200);

  const untitled = await seedPage(
    app,
    token,
    workspaceId,
    '',
    docJson('Active solstice body text.'),
  );

  const res = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=solstice`,
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200);
  const { items } = JSON.parse(res.body) as { items: SearchHit[] };
  assert.equal(items.length, 1);
  assert.equal(items[0].id, untitled.pageId);
  assert.equal(items[0].title, 'Untitled');

  await app.close();
});

test('input validation: q length bounds and limit bounds', async () => {
  const { app, token, workspaceId } = await setup('Validation User');

  for (let i = 0; i < 3; i++) {
    await seedPage(app, token, workspaceId, `LimitPage ${i}`, docJson('commonterm'));
  }

  // Missing q -> 400.
  const noQ = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}`,
    headers: auth(token),
  });
  assert.equal(noQ.statusCode, 400);

  // Whitespace-only q -> 400.
  const blankQ = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=%20%20%20`,
    headers: auth(token),
  });
  assert.equal(blankQ.statusCode, 400);

  // q of 101 chars -> 400.
  const longQ = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${'a'.repeat(101)}`,
    headers: auth(token),
  });
  assert.equal(longQ.statusCode, 400);

  // q of 100 chars -> 200.
  const maxQ = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${'a'.repeat(100)}`,
    headers: auth(token),
  });
  assert.equal(maxQ.statusCode, 200);

  // limit bounds: 0 and 51 -> 400; 1 -> caps results to 1.
  const lim0 = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=commonterm&limit=0`,
    headers: auth(token),
  });
  assert.equal(lim0.statusCode, 400);

  const lim51 = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=commonterm&limit=51`,
    headers: auth(token),
  });
  assert.equal(lim51.statusCode, 400);

  const lim1 = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=commonterm&limit=1`,
    headers: auth(token),
  });
  assert.equal(lim1.statusCode, 200);
  assert.equal((JSON.parse(lim1.body) as { items: SearchHit[] }).items.length, 1);

  await app.close();
});

test('SQL metacharacters are treated literally and never error or act as wildcards', async () => {
  const { app, token, workspaceId } = await setup('Meta User');

  await seedPage(app, token, workspaceId, 'Normal Alpha Page', docJson('Just plain words here.'));
  const literal = await seedPage(
    app,
    token,
    workspaceId,
    "O'Brien 100%_check ;-- note",
    docJson("Literal 100%_value and O'Brien;--"),
  );

  for (const probe of ["'", '%', '_', ';--', "'; DROP TABLE pages; --", '100%_check']) {
    const res = await app.inject({
      method: 'GET',
      url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent(probe)}`,
      headers: auth(token),
    });
    assert.equal(res.statusCode, 200, `probe ${probe} must not error`);
  }

  // Searching for literal '%%%' must not wildcard-match 'Normal Alpha Page'.
  const pct = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent('%%%')}`,
    headers: auth(token),
  });
  assert.equal(pct.statusCode, 200);
  assert.equal((JSON.parse(pct.body) as { items: SearchHit[] }).items.length, 0);

  // Searching for literal '100%_check' finds only the literal page.
  const exactMeta = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent('100%_check')}`,
    headers: auth(token),
  });
  assert.equal(exactMeta.statusCode, 200);
  const metaItems = (JSON.parse(exactMeta.body) as { items: SearchHit[] }).items;
  assert.equal(metaItems.length, 1);
  assert.equal(metaItems[0].id, literal.pageId);

  await app.close();
});

test('snippet length is bounded to 120 chars and response never contains page JSON', async () => {
  const { app, token, workspaceId } = await setup('Snippet User');

  const longPrefix = 'word '.repeat(60);
  const longSuffix = 'tail '.repeat(60);
  const doc = docJson(`${longPrefix}TARGETTOKEN ${longSuffix}`);
  assert.ok(extractDocText(doc).includes('TARGETTOKEN'));

  await seedPage(app, token, workspaceId, 'Long Body Page', doc);

  const res = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=TARGETTOKEN`,
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.includes('"type":"doc"'), false, 'response must not contain Tiptap JSON');
  assert.equal(res.body.includes('"content"'), false, 'response must not contain raw block content');

  const { items } = JSON.parse(res.body) as { items: Array<SearchHit & Record<string, unknown>> };
  assert.equal(items.length, 1);
  assert.ok(items[0].snippet.length <= MAX_SNIPPET_CHARS, `snippet len ${items[0].snippet.length} <= 120`);
  assert.ok(items[0].snippet.includes('TARGETTOKEN'));
  assert.equal('content' in items[0], false);

  await app.close();
});

test('pages.search_text stays in sync across block create, update, and soft-delete', async () => {
  const { app, token, userId, workspaceId } = await setup('Sync User');

  const seeded = await seedPage(
    app,
    token,
    workspaceId,
    'Sync Notes',
    docJson('Initial obsidian keyword.'),
  );
  assert.ok(seeded.blockId);

  const afterCreate = await withIdentity(userId, (tx) =>
    tx.page.findUnique({ where: { id: seeded.pageId }, select: { searchText: true } }),
  );
  assert.ok(afterCreate?.searchText.includes('obsidian'), 'search_text populated on block create');

  // Update block content -> search_text reflects new text and drops old text.
  const upd = await app.inject({
    method: 'PATCH',
    url: `/blocks/${seeded.blockId}`,
    headers: auth(token),
    payload: { content: docJson('Updated sapphire keyword.') },
  });
  assert.equal(upd.statusCode, 200);

  const afterUpdate = await withIdentity(userId, (tx) =>
    tx.page.findUnique({ where: { id: seeded.pageId }, select: { searchText: true } }),
  );
  assert.ok(afterUpdate?.searchText.includes('sapphire'), 'search_text updated on block patch');
  assert.equal(afterUpdate?.searchText.includes('obsidian'), false, 'old text removed from search_text');

  const oldHit = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=obsidian`,
    headers: auth(token),
  });
  assert.equal(oldHit.statusCode, 200);
  assert.equal((JSON.parse(oldHit.body) as { items: SearchHit[] }).items.length, 0);

  const newHit = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=sapphire`,
    headers: auth(token),
  });
  assert.equal(newHit.statusCode, 200);
  const newItems = (JSON.parse(newHit.body) as { items: SearchHit[] }).items;
  assert.equal(newItems.length, 1);
  assert.equal(newItems[0].id, seeded.pageId);

  // Soft-delete block -> search_text cleared.
  const del = await app.inject({
    method: 'DELETE',
    url: `/blocks/${seeded.blockId}`,
    headers: auth(token),
  });
  assert.equal(del.statusCode, 200);

  const afterDelete = await withIdentity(userId, (tx) =>
    tx.page.findUnique({ where: { id: seeded.pageId }, select: { searchText: true } }),
  );
  assert.equal(afterDelete?.searchText, '');

  await app.close();
});

async function inviteAndJoin(
  app: App,
  inviterToken: string,
  workspaceId: string,
  inviteeEmail: string,
  inviteeToken: string,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviterToken),
    payload: { workspaceId, email: inviteeEmail, role: 'editor' },
  });
  assert.equal(inv.statusCode, 200);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(inviteeToken),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200);
}

test('search filters narrow by kind, createdBy, teamspaceId, editedWithinDays, and combinations', async () => {
  const a = await setup('Filter Owner');
  const b = await setup('Filter Editor');
  await inviteAndJoin(a.app, a.token, a.workspaceId, b.email, b.token);

  const pageA = await seedPage(a.app, a.token, a.workspaceId, 'FilterBeacon Alpha', docJson('Recent page by A.'));
  const oldPageA = await seedPage(a.app, a.token, a.workspaceId, 'FilterBeacon Old', docJson('Stale page by A.'));
  await withIdentity(a.userId, (tx) =>
    tx.$executeRaw`UPDATE pages SET updated_at = now() - interval '10 days' WHERE id = ${oldPageA.pageId}`,
  );

  const dbRes = await a.app.inject({
    method: 'POST',
    url: `/workspaces/${encodeURIComponent(a.workspaceId)}/databases`,
    headers: auth(a.token),
    payload: { name: 'Tasks Tracker' },
  });
  assert.equal(dbRes.statusCode, 200);
  const db = JSON.parse(dbRes.body) as { id: string };

  const rowRes = await a.app.inject({
    method: 'POST',
    url: `/databases/${encodeURIComponent(db.id)}/rows`,
    headers: auth(a.token),
    payload: { title: 'FilterBeacon Row' },
  });
  assert.equal(rowRes.statusCode, 200);
  const row = JSON.parse(rowRes.body) as { id: string };

  const tsRes = await a.app.inject({
    method: 'POST',
    url: `/workspaces/${encodeURIComponent(a.workspaceId)}/teamspaces`,
    headers: auth(a.token),
    payload: { name: 'Filter Team' },
  });
  assert.equal(tsRes.statusCode, 200);
  const ts = JSON.parse(tsRes.body) as { id: string };

  const tsPageRes = await a.app.inject({
    method: 'POST',
    url: `/workspaces/${encodeURIComponent(a.workspaceId)}/pages`,
    headers: auth(a.token),
    payload: { title: 'FilterBeacon Team', visibility: 'teamspace', teamspaceId: ts.id },
  });
  assert.equal(tsPageRes.statusCode, 200);
  const tsPage = JSON.parse(tsPageRes.body) as { id: string };

  const pageB = await seedPage(a.app, b.token, a.workspaceId, 'FilterBeacon Beta', docJson('Recent page by B.'));

  const search = async (extraQuery = '') => {
    const res = await a.app.inject({
      method: 'GET',
      url: `/search?workspaceId=${encodeURIComponent(a.workspaceId)}&q=filterbeacon${extraQuery}`,
      headers: auth(a.token),
    });
    assert.equal(res.statusCode, 200);
    return (JSON.parse(res.body) as { items: SearchHit[] }).items;
  };

  // No filters: returns all 5 matching items.
  const allIds = (await search()).map((i) => i.id).sort();
  assert.deepEqual(
    allIds,
    [pageA.pageId, oldPageA.pageId, row.id, tsPage.id, pageB.pageId].sort(),
  );

  // kind=page vs kind=row
  const pagesOnly = await search('&kind=page');
  assert.equal(pagesOnly.length, 4);
  assert.ok(pagesOnly.every((i) => i.kind === 'page' && i.databaseId === null));

  const rowsOnly = await search('&kind=row');
  assert.equal(rowsOnly.length, 1);
  assert.equal(rowsOnly[0].id, row.id);
  assert.equal(rowsOnly[0].kind, 'row');

  // createdBy
  const byB = await search(`&createdBy=${encodeURIComponent(b.userId)}`);
  assert.deepEqual(
    byB.map((i) => i.id),
    [pageB.pageId],
  );

  const byA = await search(`&createdBy=${encodeURIComponent(a.userId)}`);
  assert.deepEqual(
    byA.map((i) => i.id).sort(),
    [pageA.pageId, oldPageA.pageId, row.id, tsPage.id].sort(),
  );

  // teamspaceId
  const inTs = await search(`&teamspaceId=${encodeURIComponent(ts.id)}`);
  assert.deepEqual(
    inTs.map((i) => i.id),
    [tsPage.id],
  );

  // editedWithinDays
  const within7 = await search('&editedWithinDays=7');
  assert.deepEqual(
    within7.map((i) => i.id).sort(),
    [pageA.pageId, row.id, tsPage.id, pageB.pageId].sort(),
  );

  const within30 = await search('&editedWithinDays=30');
  assert.equal(within30.length, 5);

  // Combined filters
  const combinedPagesA = await search(
    `&kind=page&createdBy=${encodeURIComponent(a.userId)}&editedWithinDays=7`,
  );
  assert.deepEqual(
    combinedPagesA.map((i) => i.id).sort(),
    [pageA.pageId, tsPage.id].sort(),
  );

  const combinedTsA = await search(
    `&kind=page&teamspaceId=${encodeURIComponent(ts.id)}&createdBy=${encodeURIComponent(a.userId)}`,
  );
  assert.deepEqual(
    combinedTsA.map((i) => i.id),
    [tsPage.id],
  );

  // Filter value matching nothing returns an empty list
  const noUserHits = await search('&createdBy=00000000-0000-4000-8000-000000000000');
  assert.deepEqual(noUserHits, []);

  const noRowInTs = await search(`&kind=row&teamspaceId=${encodeURIComponent(ts.id)}`);
  assert.deepEqual(noRowInTs, []);

  await a.app.close();
  await b.app.close();
});

test('search filter validation returns 400 for invalid values', async () => {
  const { app, token, workspaceId } = await setup('Filter Validation User');

  const invalidQueries = [
    'kind=x',
    'createdBy=not-a-uuid',
    'teamspaceId=not-a-uuid',
    'editedWithinDays=0',
    'editedWithinDays=366',
    'editedWithinDays=',
    'editedWithinDays=1.5',
    'editedWithinDays=abc',
  ];

  for (const param of invalidQueries) {
    const res = await app.inject({
      method: 'GET',
      url: `/search?workspaceId=${encodeURIComponent(workspaceId)}&q=anything&${param}`,
      headers: auth(token),
    });
    assert.equal(res.statusCode, 400, `expected 400 for ${param}`);
  }

  await app.close();
});

test('search filters never reveal pages the caller cannot read', async () => {
  const a = await setup('Privacy Owner');
  const b = await setup('Privacy Member');
  await inviteAndJoin(a.app, a.token, a.workspaceId, b.email, b.token);

  const visible = await seedPage(a.app, a.token, a.workspaceId, 'VaultBeacon Public', docJson('Visible to all.'));

  const privRes = await a.app.inject({
    method: 'POST',
    url: `/workspaces/${encodeURIComponent(a.workspaceId)}/pages`,
    headers: auth(a.token),
    payload: { title: 'VaultBeacon Secret', visibility: 'private' },
  });
  assert.equal(privRes.statusCode, 200);

  const tsRes = await a.app.inject({
    method: 'POST',
    url: `/workspaces/${encodeURIComponent(a.workspaceId)}/teamspaces`,
    headers: auth(a.token),
    payload: { name: 'Hidden Team' },
  });
  assert.equal(tsRes.statusCode, 200);
  const ts = JSON.parse(tsRes.body) as { id: string };

  const tsPageRes = await a.app.inject({
    method: 'POST',
    url: `/workspaces/${encodeURIComponent(a.workspaceId)}/pages`,
    headers: auth(a.token),
    payload: { title: 'VaultBeacon Team', visibility: 'teamspace', teamspaceId: ts.id },
  });
  assert.equal(tsPageRes.statusCode, 200);

  // Member B filtering by A's userId sees only the public page, never A's private or non-member teamspace page.
  const bFiltered = await a.app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(a.workspaceId)}&q=vaultbeacon&createdBy=${encodeURIComponent(a.userId)}&kind=page&editedWithinDays=30`,
    headers: auth(b.token),
  });
  assert.equal(bFiltered.statusCode, 200);
  assert.deepEqual(
    (JSON.parse(bFiltered.body) as { items: SearchHit[] }).items.map((i) => i.id),
    [visible.pageId],
  );

  // Member B filtering by the hidden teamspaceId sees nothing.
  const bHiddenTs = await a.app.inject({
    method: 'GET',
    url: `/search?workspaceId=${encodeURIComponent(a.workspaceId)}&q=vaultbeacon&teamspaceId=${encodeURIComponent(ts.id)}`,
    headers: auth(b.token),
  });
  assert.equal(bHiddenTs.statusCode, 200);
  assert.deepEqual((JSON.parse(bHiddenTs.body) as { items: SearchHit[] }).items, []);

  await a.app.close();
  await b.app.close();
});
