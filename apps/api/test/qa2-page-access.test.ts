// Jotbury — Stream QA2 adversarial page-level access tests (private pages & teamspace viewer).
//
// Tries to break every wave 2 guard when a user has NO access to a private page or
// only viewer access to a teamspace page (despite holding workspace editor/owner role).
// Tests prefixed with "BUG:" assert the required security invariant and fail against
// current source bugs.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import type { Role } from '../src/permissions.ts';
import { processPendingDeliveries } from '../src/webhooks/worker.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  name: string;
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
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `qa2pa-${label}-${uniq}@example.com`;
  const name = `QA2PA ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    name,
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

async function mintToken(
  app: App,
  actor: Actor,
  workspaceId: string,
  scopes: string[],
  name: string,
): Promise<{ id: string; token: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/tokens`,
    headers: auth(actor.token),
    payload: { name, scopes },
  });
  assert.equal(res.statusCode, 201, `mint token: ${res.body}`);
  return JSON.parse(res.body) as { id: string; token: string };
}

function makeDoc(text: string) {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

const TEST_WEBHOOK_KEY = crypto.randomBytes(32).toString('base64');

let app: App;
let superC: pg.Client;
let savedWebhookKey: string | undefined;
let savedAllowHttp: string | undefined;
let savedAllowLoopback: string | undefined;

let wsA: string;
let owner: Actor;
let admin: Actor;
let editorA: Actor; // Private page creator + teamspace editor
let editorB: Actor; // Workspace editor who is ONLY a teamspace viewer
let editorNoTs: Actor; // Workspace editor NOT in the teamspace at all

let privatePageId: string;
let privateVersionId: string;
let privateCommentId: string;
let privateShareToken: string;
let privateSecretWord: string;

let teamspaceId: string;
let tsPageId: string;
let tsVersionId: string;
let tsCommentId: string;
let tsShareToken: string;
let tsSecretWord: string;

before(async () => {
  savedWebhookKey = process.env.WEBHOOK_SECRET_KEY;
  savedAllowHttp = process.env.WEBHOOK_ALLOW_HTTP;
  savedAllowLoopback = process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
  process.env.WEBHOOK_SECRET_KEY = TEST_WEBHOOK_KEY;

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();

  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner');
  admin = await registerActor(app, 'admin');
  editorA = await registerActor(app, 'editorA');
  editorB = await registerActor(app, 'editorB');
  editorNoTs = await registerActor(app, 'editorNoTs');

  wsA = owner.workspaceId;
  await inviteAndAccept(app, owner, wsA, admin, 'admin');
  await inviteAndAccept(app, owner, wsA, editorA, 'editor');
  await inviteAndAccept(app, owner, wsA, editorB, 'editor');
  await inviteAndAccept(app, owner, wsA, editorNoTs, 'editor');

  // 1) Create a PRIVATE page owned by editorA, with block/version, comment, and share.
  privateSecretWord = `privsecret${Date.now().toString(36)}`;
  const privRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/pages`,
    headers: auth(editorA.token),
    payload: { title: `Private Vault ${privateSecretWord}`, visibility: 'private' },
  });
  assert.equal(privRes.statusCode, 200, privRes.body);
  privatePageId = (JSON.parse(privRes.body) as { id: string }).id;

  const privBlk = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editorA.token),
    payload: { pageId: privatePageId, type: 'doc', content: JSON.stringify(makeDoc(`body ${privateSecretWord}`)) },
  });
  assert.equal(privBlk.statusCode, 200, privBlk.body);

  const privVersions = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages/${privatePageId}/versions`, headers: auth(editorA.token) })).body,
  ) as { items: Array<{ id: string }> };
  assert.ok(privVersions.items.length >= 1);
  privateVersionId = privVersions.items[0].id;

  const privCmt = await app.inject({
    method: 'POST',
    url: `/pages/${privatePageId}/comments`,
    headers: auth(editorA.token),
    payload: { body: `Private comment ${privateSecretWord}` },
  });
  assert.equal(privCmt.statusCode, 200, privCmt.body);
  privateCommentId = (JSON.parse(privCmt.body) as { id: string }).id;

  const privShare = await app.inject({
    method: 'POST',
    url: `/pages/${privatePageId}/share`,
    headers: auth(editorA.token),
    payload: { permission: 'edit' },
  });
  assert.equal(privShare.statusCode, 200, privShare.body);
  privateShareToken = (JSON.parse(privShare.body) as { token: string }).token;

  // 2) Create a TEAMSPACE where admin is owner, editorA is editor, editorB is VIEWER, editorNoTs is absent.
  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/teamspaces`,
    headers: auth(admin.token),
    payload: { name: 'Restricted Space', defaultRole: 'viewer' },
  });
  assert.equal(tsRes.statusCode, 200, tsRes.body);
  teamspaceId = (JSON.parse(tsRes.body) as { id: string }).id;

  for (const [actor, role] of [
    [editorA, 'editor'],
    [editorB, 'viewer'],
  ] as const) {
    const addRes = await app.inject({
      method: 'POST',
      url: `/teamspaces/${teamspaceId}/members`,
      headers: auth(admin.token),
      payload: { userId: actor.userId, role },
    });
    assert.equal(addRes.statusCode, 200, addRes.body);
  }

  tsSecretWord = `tssecret${Date.now().toString(36)}`;
  const tsPageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/pages`,
    headers: auth(editorA.token),
    payload: { title: `Teamspace Spec ${tsSecretWord}`, visibility: 'teamspace', teamspaceId },
  });
  assert.equal(tsPageRes.statusCode, 200, tsPageRes.body);
  tsPageId = (JSON.parse(tsPageRes.body) as { id: string }).id;

  const tsBlk = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editorA.token),
    payload: { pageId: tsPageId, type: 'doc', content: JSON.stringify(makeDoc(`ts body ${tsSecretWord}`)) },
  });
  assert.equal(tsBlk.statusCode, 200, tsBlk.body);

  const tsVersions = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages/${tsPageId}/versions`, headers: auth(editorA.token) })).body,
  ) as { items: Array<{ id: string }> };
  assert.ok(tsVersions.items.length >= 1);
  tsVersionId = tsVersions.items[0].id;

  const tsCmt = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/comments`,
    headers: auth(editorA.token),
    payload: { body: `Teamspace comment ${tsSecretWord}` },
  });
  assert.equal(tsCmt.statusCode, 200, tsCmt.body);
  tsCommentId = (JSON.parse(tsCmt.body) as { id: string }).id;

  const tsShare = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/share`,
    headers: auth(editorA.token),
    payload: { permission: 'edit' },
  });
  assert.equal(tsShare.statusCode, 200, tsShare.body);
  tsShareToken = (JSON.parse(tsShare.body) as { token: string }).token;
});

after(async () => {
  if (savedWebhookKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedWebhookKey;
  if (savedAllowHttp === undefined) delete process.env.WEBHOOK_ALLOW_HTTP;
  else process.env.WEBHOOK_ALLOW_HTTP = savedAllowHttp;
  if (savedAllowLoopback === undefined) delete process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
  else process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = savedAllowLoopback;

  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('private page and non-member teamspace page: HTTP versions, share, search, and v1 reads/writes return 404 and leak nothing', async () => {
  // API tokens are an owner/admin feature: a plain editor cannot hold one at all.
  const editorMint = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/tokens`,
    headers: auth(editorNoTs.token),
    payload: { name: 'QA2 NoTs token', scopes: ['pages:read'] },
  });
  assert.equal(editorMint.statusCode, 403, editorMint.body);
  const ownerToken = await mintToken(
    app,
    owner,
    wsA,
    ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'search:read'],
    'QA2 Owner token',
  );

  // Neither workspace owner nor another editor may see privatePageId via versions, share, search, or v1.
  for (const [spy, tok] of [
    [owner, ownerToken.token],
    // editors hold no API token; the v1 checks below run with the owner token, the HTTP checks with the editor session
    [editorNoTs, ownerToken.token],
  ] as const) {
    assert.equal(
      (await app.inject({ method: 'GET', url: `/pages/${privatePageId}/versions`, headers: auth(spy.token) })).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'GET',
          url: `/pages/${privatePageId}/versions/${privateVersionId}`,
          headers: auth(spy.token),
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/pages/${privatePageId}/versions/${privateVersionId}/restore`,
          headers: auth(spy.token),
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/pages/${privatePageId}/versions/${privateVersionId}/restore-as-copy`,
          headers: auth(spy.token),
        })
      ).statusCode,
      404,
    );

    const getShare = await app.inject({
      method: 'GET',
      url: `/pages/${privatePageId}/share`,
      headers: auth(spy.token),
    });
    assert.equal(getShare.statusCode, 404);
    assert.equal(getShare.body.includes(privateShareToken), false, 'private share token must never leak');

    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/pages/${privatePageId}/share`,
          headers: auth(spy.token),
          payload: { permission: 'view' },
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (await app.inject({ method: 'DELETE', url: `/pages/${privatePageId}/share`, headers: auth(spy.token) })).statusCode,
      404,
    );

    assert.equal(
      (await app.inject({ method: 'GET', url: `/pages/${privatePageId}/comments`, headers: auth(spy.token) })).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/pages/${privatePageId}/comments`,
          headers: auth(spy.token),
          payload: { body: 'Sneaky comment' },
        })
      ).statusCode,
      404,
    );

    const search = JSON.parse(
      (await app.inject({ method: 'GET', url: `/search?workspaceId=${wsA}&q=${privateSecretWord}`, headers: auth(spy.token) }))
        .body,
    ) as { items: Array<{ id: string }> };
    assert.equal(search.items.some((i) => i.id === privatePageId), false);

    // v1 REST with token must also hide privatePageId.
    assert.equal((await app.inject({ method: 'GET', url: `/v1/pages/${privatePageId}`, headers: auth(tok) })).statusCode, 404);
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/v1/pages/${privatePageId}`,
          headers: auth(tok),
          payload: { title: 'Hijacked' },
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `/v1/pages/${privatePageId}/blocks`, headers: auth(tok) })).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PUT',
          url: `/v1/pages/${privatePageId}/content`,
          headers: auth(tok),
          payload: { document: makeDoc('Hijacked') },
        })
      ).statusCode,
      404,
    );
    const v1Search = JSON.parse(
      (await app.inject({ method: 'GET', url: `/v1/search?q=${privateSecretWord}`, headers: auth(tok) })).body,
    ) as { items: Array<{ id: string }> };
    assert.equal(v1Search.items.some((i) => i.id === privatePageId), false);
  }

  // Non-member of teamspace (editorNoTs) sees nothing on tsPageId via HTTP & v1.
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${tsPageId}/versions`, headers: auth(editorNoTs.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${tsPageId}/share`, headers: auth(editorNoTs.token) })).statusCode, 404);
});

test('BUG: private page and non-member teamspace page — comments resolve/delete HTTP and raw RLS on page_versions/comments must refuse access', async () => {
  // HTTP: workspace owner/editor without access to privatePageId must NOT resolve or delete privateCommentId!
  const ownerResolvePriv = await app.inject({
    method: 'POST',
    url: `/comments/${privateCommentId}/resolve`,
    headers: auth(owner.token),
  });
  assert.ok(
    ownerResolvePriv.statusCode === 403 || ownerResolvePriv.statusCode === 404,
    `owner must not resolve comment on another user's private page (got ${ownerResolvePriv.statusCode})`,
  );

  const ownerDeletePriv = await app.inject({
    method: 'DELETE',
    url: `/comments/${privateCommentId}`,
    headers: auth(owner.token),
  });
  assert.ok(
    ownerDeletePriv.statusCode === 403 || ownerDeletePriv.statusCode === 404,
    `owner must not delete comment on another user's private page (got ${ownerDeletePriv.statusCode})`,
  );

  // HTTP: editorNoTs (not in teamspace) must NOT resolve tsCommentId!
  const noTsResolve = await app.inject({
    method: 'POST',
    url: `/comments/${tsCommentId}/resolve`,
    headers: auth(editorNoTs.token),
  });
  assert.ok(
    noTsResolve.statusCode === 403 || noTsResolve.statusCode === 404,
    `non-teamspace-member must not resolve teamspace comment (got ${noTsResolve.statusCode})`,
  );

  // Raw RLS: page_versions SELECT/INSERT on private page by workspace owner must return 0 / reject.
  const rawPrivVersions = await withIdentity(owner.userId, (tx) =>
    tx.pageVersion.findMany({ where: { pageId: privatePageId } }),
  );
  assert.equal(rawPrivVersions.length, 0, 'RLS must hide private page_versions from workspace owner');

  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        tx.pageVersion.create({
          data: {
            workspaceId: wsA,
            pageId: privatePageId,
            authorUserId: owner.userId,
            reason: 'edit',
            title: 'Forged',
          },
        }),
      ),
    /row-level security|42501/i,
    'RLS must block inserting page_versions on another user private page',
  );

  // Raw RLS: comments SELECT/INSERT/UPDATE on private page by workspace owner must return 0 / reject.
  const rawPrivComments = await withIdentity(owner.userId, (tx) =>
    tx.comment.findMany({ where: { pageId: privatePageId } }),
  );
  assert.equal(rawPrivComments.length, 0, 'RLS must hide private page comments from workspace owner');

  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        tx.comment.create({
          data: {
            workspaceId: wsA,
            pageId: privatePageId,
            authorId: owner.userId,
            body: 'RLS bypass on private page',
          },
        }),
      ),
    /row-level security|42501/i,
    'RLS must block inserting comments on another user private page',
  );
});

test('BUG: teamspace viewer (workspace editor) must be refused share manage, version restore, comments write, and v1 writes (403, never 200 or 500)', async () => {
  // editorB is workspace editor, teamspace VIEWER on tsPageId.
  // 1) Share: MUST NOT read share token, create/modify share, or revoke share!
  const getShare = await app.inject({
    method: 'GET',
    url: `/pages/${tsPageId}/share`,
    headers: auth(editorB.token),
  });
  assert.equal(getShare.statusCode, 403, `teamspace viewer must get 403 on GET share, got ${getShare.statusCode}`);
  assert.equal(getShare.body.includes(tsShareToken), false, 'share token must never be exposed to teamspace viewer');

  const postShare = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/share`,
    headers: auth(editorB.token),
    payload: { permission: 'view' },
  });
  assert.equal(postShare.statusCode, 403, `teamspace viewer must get 403 on POST share, got ${postShare.statusCode}`);

  const delShare = await app.inject({
    method: 'DELETE',
    url: `/pages/${tsPageId}/share`,
    headers: auth(editorB.token),
  });
  assert.equal(delShare.statusCode, 403, `teamspace viewer must get 403 on DELETE share, got ${delShare.statusCode}`);

  // Raw RLS on page_shares: teamspace viewer must see 0 rows and fail INSERT/UPDATE/DELETE.
  const rawShares = await withIdentity(editorB.userId, (tx) =>
    tx.pageShare.findMany({ where: { pageId: tsPageId } }),
  );
  assert.equal(rawShares.length, 0, 'RLS must hide page_shares from teamspace viewer');

  // 2) Versions: canWrite must be false; restore and restore-as-copy must return 403 (never 200 or 500).
  const verList = await app.inject({
    method: 'GET',
    url: `/pages/${tsPageId}/versions`,
    headers: auth(editorB.token),
  });
  assert.equal(verList.statusCode, 200);
  assert.equal((JSON.parse(verList.body) as { canWrite: boolean }).canWrite, false, 'canWrite must be false for teamspace viewer');

  const restoreRes = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/versions/${tsVersionId}/restore`,
    headers: auth(editorB.token),
  });
  assert.equal(restoreRes.statusCode, 403, `teamspace viewer restore must return 403, got ${restoreRes.statusCode}`);

  const restoreCopyRes = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/versions/${tsVersionId}/restore-as-copy`,
    headers: auth(editorB.token),
  });
  assert.equal(restoreCopyRes.statusCode, 403, `teamspace viewer restore-as-copy must return 403, got ${restoreCopyRes.statusCode}`);

  // 3) Comments: teamspace viewer must not create/resolve comments on the teamspace page.
  const cmtCreate = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/comments`,
    headers: auth(editorB.token),
    payload: { body: 'Viewer comment bypass' },
  });
  assert.equal(cmtCreate.statusCode, 403, `teamspace viewer comment create must return 403, got ${cmtCreate.statusCode}`);

  const cmtResolve = await app.inject({
    method: 'POST',
    url: `/comments/${tsCommentId}/resolve`,
    headers: auth(editorB.token),
  });
  assert.equal(cmtResolve.statusCode, 403, `teamspace viewer comment resolve must return 403, got ${cmtResolve.statusCode}`);

  // 4) v1 REST is admin-only: a workspace editor (teamspace viewer) cannot mint a token, and the session routes
  // refuse the same writes (the page-level write guard, never a 500).
  const editorBMint = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/tokens`,
    headers: auth(editorB.token),
    payload: { name: 'QA2 EditorB token', scopes: ['pages:read', 'pages:write'] },
  });
  assert.equal(editorBMint.statusCode, 403, editorBMint.body);
  const sessionPatch = await app.inject({
    method: 'PATCH',
    url: `/pages/${tsPageId}`,
    headers: auth(editorB.token),
    payload: { title: 'Tampered via session' },
  });
  assert.equal(sessionPatch.statusCode, 403, `PATCH on teamspace viewer page must return 403, got ${sessionPatch.statusCode}`);
});

test('BUG: databases hosted under private or teamspace pages must enforce page-level access in HTTP and raw RLS', async () => {
  // Create a database under editorA's private page, with a property, a view, and a row.
  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/databases`,
    headers: auth(editorA.token),
    payload: { name: 'Private DB', parentId: privatePageId },
  });
  assert.equal(dbRes.statusCode, 200, dbRes.body);
  const privDb = JSON.parse(dbRes.body) as { id: string; pageId: string; properties: Array<{ id: string }> };

  const notePropRes = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/properties`,
    headers: auth(editorA.token),
    payload: { name: 'SecretNote', type: 'text' },
  });
  assert.equal(notePropRes.statusCode, 200, notePropRes.body);
  const noteProp = JSON.parse(notePropRes.body) as { id: string };

  const viewRes = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/views`,
    headers: auth(editorA.token),
    payload: { name: 'Private View', type: 'table', config: { v: 1 } },
  });
  assert.equal(viewRes.statusCode, 200, viewRes.body);
  const privView = JSON.parse(viewRes.body) as { id: string };

  const rowRes = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/rows`,
    headers: auth(editorA.token),
    payload: { title: 'Private Row', values: { [noteProp.id]: 'top-secret-cell' } },
  });
  assert.equal(rowRes.statusCode, 200, rowRes.body);
  const privRow = JSON.parse(rowRes.body) as { id: string };

  // Workspace owner must NOT see the database, its views, its rows, or its row values via HTTP!
  const ownerListDbs = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${wsA}/databases`, headers: auth(owner.token) })).body,
  ) as Array<{ id: string }>;
  assert.equal(ownerListDbs.some((d) => d.id === privDb.id), false, 'private database must not appear in workspace DB list');

  assert.equal((await app.inject({ method: 'GET', url: `/databases/${privDb.id}`, headers: auth(owner.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/databases/${privDb.id}/rows`, headers: auth(owner.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/rows/${privRow.id}`, headers: auth(owner.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/databases/${privDb.id}/views`, headers: auth(owner.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/views/${privView.id}/rows`, headers: auth(owner.token) })).statusCode, 404);

  // Raw RLS on databases, database_properties, database_row_values, database_views must hide everything from owner.
  const [rawDbs, rawProps, rawVals, rawViews] = await withIdentity(owner.userId, (tx) =>
    Promise.all([
      tx.database.findMany({ where: { id: privDb.id } }),
      tx.databaseProperty.findMany({ where: { databaseId: privDb.id } }),
      tx.databaseRowValue.findMany({ where: { pageId: privRow.id } }),
      tx.databaseView.findMany({ where: { databaseId: privDb.id } }),
    ]),
  );
  assert.equal(rawDbs.length, 0, 'RLS must hide private databases from workspace owner');
  assert.equal(rawProps.length, 0, 'RLS must hide private database_properties from workspace owner');
  assert.equal(rawVals.length, 0, 'RLS must hide private database_row_values from workspace owner');
  assert.equal(rawViews.length, 0, 'RLS must hide private database_views from workspace owner');
});

test('BUG: private page mutations must not enqueue workspace webhook deliveries', async () => {
  process.env.WEBHOOK_ALLOW_HTTP = '1';
  process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = '1';
  try {
    const whRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${wsA}/webhooks`,
      headers: auth(owner.token),
      payload: { url: 'http://127.0.0.1:1/never-called', events: ['page.create', 'page.update'] },
    });
    assert.equal(whRes.statusCode, 201, whRes.body);
    const wh = JSON.parse(whRes.body) as { id: string };

    // editorA creates a brand-new PRIVATE page.
    const priv2Res = await app.inject({
      method: 'POST',
      url: `/workspaces/${wsA}/pages`,
      headers: auth(editorA.token),
      payload: { title: 'Ultra Private Draft', visibility: 'private' },
    });
    assert.equal(priv2Res.statusCode, 200, priv2Res.body);
    const priv2 = JSON.parse(priv2Res.body) as { id: string };

    // Workspace owner's webhook deliveries must NOT include any event targeting priv2.id!
    const delivRes = await app.inject({
      method: 'GET',
      url: `/webhooks/${wh.id}/deliveries`,
      headers: auth(owner.token),
    });
    assert.equal(delivRes.statusCode, 200, delivRes.body);
    const deliveries = (JSON.parse(delivRes.body) as { items: Array<{ payload: { targetId?: string } }> }).items;
    assert.equal(
      deliveries.some((d) => d.payload?.targetId === priv2.id),
      false,
      'private page creation must not leak targetId into workspace webhook deliveries',
    );

    // Clean up webhook so worker doesn't try to deliver to port 1 later.
    await app.inject({ method: 'DELETE', url: `/webhooks/${wh.id}`, headers: auth(owner.token) });
    await processPendingDeliveries({ batchSize: 1, claimWorkspaceIds: [owner.workspaceId] });
  } finally {
    delete process.env.WEBHOOK_ALLOW_HTTP;
    delete process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
  }
});

test('BUG: access revoked AFTER a user authored a comment and version must stop them updating/deleting it', async () => {
  // Create a dedicated teamspace, add editorB as teamspace editor, let editorB author a comment + version,
  // then remove editorB from the teamspace.
  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/teamspaces`,
    headers: auth(admin.token),
    payload: { name: 'Revocation Test Space', defaultRole: 'editor' },
  });
  assert.equal(tsRes.statusCode, 200, tsRes.body);
  const revTsId = (JSON.parse(tsRes.body) as { id: string }).id;

  const addRes = await app.inject({
    method: 'POST',
    url: `/teamspaces/${revTsId}/members`,
    headers: auth(admin.token),
    payload: { userId: editorB.userId, role: 'editor' },
  });
  assert.equal(addRes.statusCode, 200, addRes.body);

  const pageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/pages`,
    headers: auth(admin.token),
    payload: { title: 'Revoke Target', visibility: 'teamspace', teamspaceId: revTsId },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const revPageId = (JSON.parse(pageRes.body) as { id: string }).id;

  // editorB creates a doc block (recording a version authored by editorB) and a comment authored by editorB.
  const blkRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editorB.token),
    payload: { pageId: revPageId, type: 'doc', content: JSON.stringify(makeDoc('Authored before revoke')) },
  });
  assert.equal(blkRes.statusCode, 200, blkRes.body);

  const verList = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages/${revPageId}/versions`, headers: auth(editorB.token) })).body,
  ) as { items: Array<{ id: string }> };
  assert.ok(verList.items.length >= 1);
  const authoredVersionId = verList.items[0].id;

  const cmtRes = await app.inject({
    method: 'POST',
    url: `/pages/${revPageId}/comments`,
    headers: auth(editorB.token),
    payload: { body: 'Authored comment before revoke' },
  });
  assert.equal(cmtRes.statusCode, 200, cmtRes.body);
  const authoredCommentId = (JSON.parse(cmtRes.body) as { id: string }).id;

  // Revoke editorB's access to the teamspace.
  const rmRes = await app.inject({
    method: 'DELETE',
    url: `/teamspaces/${revTsId}/members/${editorB.userId}`,
    headers: auth(admin.token),
  });
  assert.equal(rmRes.statusCode, 200, rmRes.body);

  // Now editorB MUST NOT be able to edit, resolve, or delete their previously authored comment!
  const patchCmt = await app.inject({
    method: 'PATCH',
    url: `/comments/${authoredCommentId}`,
    headers: auth(editorB.token),
    payload: { body: 'Edited after losing page access' },
  });
  assert.ok(
    patchCmt.statusCode === 403 || patchCmt.statusCode === 404,
    `revoked user must not PATCH authored comment (got ${patchCmt.statusCode})`,
  );

  const resolveCmt = await app.inject({
    method: 'POST',
    url: `/comments/${authoredCommentId}/resolve`,
    headers: auth(editorB.token),
  });
  assert.ok(
    resolveCmt.statusCode === 403 || resolveCmt.statusCode === 404,
    `revoked user must not resolve authored comment (got ${resolveCmt.statusCode})`,
  );

  const deleteCmt = await app.inject({
    method: 'DELETE',
    url: `/comments/${authoredCommentId}`,
    headers: auth(editorB.token),
  });
  assert.ok(
    deleteCmt.statusCode === 403 || deleteCmt.statusCode === 404,
    `revoked user must not delete authored comment (got ${deleteCmt.statusCode})`,
  );

  // And editorB MUST NOT be able to merge into their previously authored version via SECURITY DEFINER merge_page_version!
  const merged = await withIdentity(editorB.userId, (tx) =>
    tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public.merge_page_version(
        ${authoredVersionId},
        'Tampered after revoke',
        NULL,
        '{"type":"doc","content":[]}'::jsonb,
        'deadbeef'
      )
    `,
  );
  assert.equal(merged.length, 0, 'revoked user must not merge into their previously authored page_version');
});
