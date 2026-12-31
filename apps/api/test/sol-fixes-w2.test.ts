// Jotbury — Stream F3 Wave 2 adversarial security fixes regression suite.
// Every test is designed to fail if its corresponding DB/RLS or API guard is removed.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { AUDIT_ACTIONS } from '../src/audit.ts';
import { auditTokenWriteInTx } from '../src/tokens/service.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgresql://notion_test_user@127.0.0.1:5432/notion_test';
const AUTH_URL =
  process.env.AUTH_DATABASE_URL ?? 'postgresql://notion_auth_user@127.0.0.1:5432/notion_test';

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
  const email = `solf3-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `SolF3 ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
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

async function createTeamspace(
  app: App,
  actor: Actor,
  workspaceId: string,
  name: string,
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/teamspaces`,
    headers: auth(actor.token),
    payload: { name, defaultRole: 'editor' },
  });
  assert.equal(res.statusCode, 200, `createTeamspace: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

async function setTeamspaceMember(
  app: App,
  actor: Actor,
  teamspaceId: string,
  targetUserId: string,
  role: 'owner' | 'editor' | 'commenter' | 'viewer',
): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: `/teamspaces/${teamspaceId}/members`,
    headers: auth(actor.token),
    payload: { userId: targetUserId, role },
  });
  assert.equal(res.statusCode, 200, `setTeamspaceMember ${role}: ${res.body}`);
}

async function removeTeamspaceMember(
  app: App,
  actor: Actor,
  teamspaceId: string,
  targetUserId: string,
): Promise<void> {
  const res = await app.inject({
    method: 'DELETE',
    url: `/teamspaces/${teamspaceId}/members/${targetUserId}`,
    headers: auth(actor.token),
  });
  assert.equal(res.statusCode, 200, `removeTeamspaceMember: ${res.body}`);
}

async function createScopedPage(
  app: App,
  actor: Actor,
  workspaceId: string,
  payload: { title: string; visibility: 'workspace' | 'private' | 'teamspace'; teamspaceId?: string },
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(actor.token),
    payload,
  });
  assert.equal(res.statusCode, 200, `createScopedPage: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

let app: App;
let superC: pg.Client;
let appC: pg.Client;
let authC: pg.Client;

before(async () => {
  app = buildApp();
  await app.ready();
  superC = new pg.Client(SUPER_CFG);
  appC = new pg.Client(pgConfig(APP_URL));
  authC = new pg.Client(pgConfig(AUTH_URL));
  await superC.connect();
  await appC.connect();
  await authC.connect();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appC?.end();
  await authC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

// ---------------------------------------------------------------------------
// 1. page_shares: teamspace viewer (workspace editor) & private page isolation
// ---------------------------------------------------------------------------
test('1. page_shares: workspace editor who is teamspace viewer cannot read share token, publish, or revoke; private shares isolated', async () => {
  const owner = await registerActor(app, 'sh-owner');
  const tsEditor = await registerActor(app, 'sh-ts-editor');
  const tsViewer = await registerActor(app, 'sh-ts-viewer');
  const wsId = owner.workspaceId;

  await inviteAndAccept(app, owner, wsId, tsEditor, 'editor');
  await inviteAndAccept(app, owner, wsId, tsViewer, 'editor'); // workspace editor!

  const tsId = await createTeamspace(app, owner, wsId, 'ShareGuard');
  await setTeamspaceMember(app, owner, tsId, tsEditor.userId, 'editor');
  await setTeamspaceMember(app, owner, tsId, tsViewer.userId, 'viewer');

  const tsPageId = await createScopedPage(app, tsEditor, wsId, {
    title: 'Teamspace Shared Page',
    visibility: 'teamspace',
    teamspaceId: tsId,
  });

  // Teamspace editor publishes share with edit permission.
  const pubRes = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/share`,
    headers: auth(tsEditor.token),
    payload: { permission: 'edit' },
  });
  assert.equal(pubRes.statusCode, 200, pubRes.body);
  const { token: editToken } = JSON.parse(pubRes.body) as { token: string };
  assert.ok(editToken);

  // Workspace editor who is ONLY a teamspace viewer: GET/POST/DELETE must all 403 and never leak token.
  const viewerGet = await app.inject({
    method: 'GET',
    url: `/pages/${tsPageId}/share`,
    headers: auth(tsViewer.token),
  });
  assert.equal(viewerGet.statusCode, 403, viewerGet.body);
  assert.equal((JSON.parse(viewerGet.body) as { token?: string }).token, undefined);

  const viewerPost = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/share`,
    headers: auth(tsViewer.token),
    payload: { permission: 'view' },
  });
  assert.equal(viewerPost.statusCode, 403, viewerPost.body);

  const viewerDel = await app.inject({
    method: 'DELETE',
    url: `/pages/${tsPageId}/share`,
    headers: auth(tsViewer.token),
  });
  assert.equal(viewerDel.statusCode, 403, viewerDel.body);

  // Direct withIdentity SQL for teamspace viewer: 0 rows on SELECT, rejected on UPDATE/DELETE/INSERT.
  const viewerRows = await withIdentity(tsViewer.userId, (tx) =>
    tx.pageShare.findMany({ where: { pageId: tsPageId } }),
  );
  assert.equal(viewerRows.length, 0, 'page_share_select must hide share from teamspace viewer');

  const viewerDelCount = await withIdentity(tsViewer.userId, (tx) =>
    tx.pageShare.deleteMany({ where: { pageId: tsPageId } }),
  );
  assert.equal(viewerDelCount.count, 0, 'page_share_delete must not delete for teamspace viewer');

  // Private page created by tsEditor: even workspace owner cannot read/publish/revoke its share.
  const privPageId = await createScopedPage(app, tsEditor, wsId, {
    title: 'Private Share Page',
    visibility: 'private',
  });
  const privPub = await app.inject({
    method: 'POST',
    url: `/pages/${privPageId}/share`,
    headers: auth(tsEditor.token),
    payload: { permission: 'view' },
  });
  assert.equal(privPub.statusCode, 200, privPub.body);

  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${privPageId}/share`, headers: auth(owner.token) })).statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/pages/${privPageId}/share`,
        headers: auth(owner.token),
        payload: { permission: 'edit' },
      })
    ).statusCode,
    404,
  );
  const ownerPrivRows = await withIdentity(owner.userId, (tx) =>
    tx.pageShare.findMany({ where: { pageId: privPageId } }),
  );
  assert.equal(ownerPrivRows.length, 0, 'workspace owner must not read private page share via RLS');
  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        tx.pageShare.create({
          data: {
            pageId: privPageId,
            token: `forged-${crypto.randomUUID()}`,
            permission: 'edit',
            createdBy: owner.userId,
          },
        }),
      ),
    /row-level security|42501/i,
  );
});

// ---------------------------------------------------------------------------
// 2. page_versions: private/teamspace RLS, merge_page_version, restore-as-copy inheritance
// ---------------------------------------------------------------------------
test('2. page_versions: private & teamspace isolation in HTTP, direct SQL, and merge_page_version', async () => {
  const owner = await registerActor(app, 'pv-owner');
  const editorA = await registerActor(app, 'pv-editorA');
  const editorB = await registerActor(app, 'pv-editorB');
  const nonTsEditor = await registerActor(app, 'pv-nonts');
  const wsId = owner.workspaceId;

  await inviteAndAccept(app, owner, wsId, editorA, 'editor');
  await inviteAndAccept(app, owner, wsId, editorB, 'editor');
  await inviteAndAccept(app, owner, wsId, nonTsEditor, 'editor');

  // Private page created by editorA with an edit creating a version.
  const privPageId = await createScopedPage(app, editorA, wsId, {
    title: 'Private Secret Draft',
    visibility: 'private',
  });
  const blkRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editorA.token),
    payload: {
      pageId: privPageId,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'PrivateHistorySecret' }] }],
      }),
    },
  });
  assert.equal(blkRes.statusCode, 200, blkRes.body);

  const editorAVersions = await withIdentity(editorA.userId, (tx) =>
    tx.pageVersion.findMany({ where: { pageId: privPageId } }),
  );
  assert.ok(editorAVersions.length >= 1, 'creator should have a version row');

  // Workspace owner cannot read private page versions via HTTP or direct SQL, nor forge INSERT.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${privPageId}/versions`, headers: auth(owner.token) })).statusCode,
    404,
  );
  const ownerPrivVers = await withIdentity(owner.userId, (tx) =>
    tx.pageVersion.findMany({ where: { pageId: privPageId } }),
  );
  assert.equal(ownerPrivVers.length, 0, 'owner must not read private page_versions via RLS');
  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        tx.pageVersion.create({
          data: {
            workspaceId: wsId,
            pageId: privPageId,
            authorUserId: owner.userId,
            authorKind: 'user',
            reason: 'edit',
            title: 'Forged',
          },
        }),
      ),
    /row-level security|42501/i,
  );

  // Teamspace page: editorB edits while teamspace editor, then is demoted to teamspace viewer.
  const tsId = await createTeamspace(app, owner, wsId, 'VersionSpace');
  await setTeamspaceMember(app, owner, tsId, editorB.userId, 'editor');
  const tsPageId = await createScopedPage(app, editorB, wsId, {
    title: 'TS Version Page',
    visibility: 'teamspace',
    teamspaceId: tsId,
  });
  const tsBlk = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editorB.token),
    payload: {
      pageId: tsPageId,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'TS Version One' }] }],
      }),
    },
  });
  assert.equal(tsBlk.statusCode, 200, tsBlk.body);

  const tsVersions = await withIdentity(editorB.userId, (tx) =>
    tx.pageVersion.findMany({ where: { pageId: tsPageId } }),
  );
  assert.equal(tsVersions.length, 1);
  const versionId = tsVersions[0].id;

  // Demote editorB to teamspace viewer.
  await setTeamspaceMember(app, owner, tsId, editorB.userId, 'viewer');

  // Non-teamspace member gets 404 HTTP and 0 rows SQL.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${tsPageId}/versions`, headers: auth(nonTsEditor.token) }))
      .statusCode,
    404,
  );
  const nonTsRows = await withIdentity(nonTsEditor.userId, (tx) =>
    tx.pageVersion.findMany({ where: { pageId: tsPageId } }),
  );
  assert.equal(nonTsRows.length, 0);

  // Teamspace viewer can read versions (canWrite: false), cannot restore/copy (403), cannot INSERT, cannot merge_page_version!
  const viewerList = await app.inject({
    method: 'GET',
    url: `/pages/${tsPageId}/versions`,
    headers: auth(editorB.token),
  });
  assert.equal(viewerList.statusCode, 200, viewerList.body);
  assert.equal((JSON.parse(viewerList.body) as { canWrite: boolean }).canWrite, false);

  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/pages/${tsPageId}/versions/${versionId}/restore`,
        headers: auth(editorB.token),
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/pages/${tsPageId}/versions/${versionId}/restore-as-copy`,
        headers: auth(editorB.token),
      })
    ).statusCode,
    403,
  );

  await assert.rejects(
    () =>
      withIdentity(editorB.userId, (tx) =>
        tx.pageVersion.create({
          data: {
            workspaceId: wsId,
            pageId: tsPageId,
            authorUserId: editorB.userId,
            authorKind: 'user',
            reason: 'edit',
            title: 'Forged by viewer',
          },
        }),
      ),
    /row-level security|42501/i,
  );

  await assert.rejects(
    () =>
      withIdentity(editorB.userId, (tx) =>
        tx.$queryRawUnsafe(
          `SELECT * FROM public.merge_page_version($1, 'Tampered', NULL, '{}'::jsonb, 'deadbeef')`,
          versionId,
        ),
      ),
    /42501|forbidden/i,
    'merge_page_version must reject teamspace viewer even for their own prior edit row',
  );

  // Restore-as-copy on private page preserves private visibility.
  const copyRes = await app.inject({
    method: 'POST',
    url: `/pages/${privPageId}/versions/${editorAVersions[0].id}/restore-as-copy`,
    headers: auth(editorA.token),
  });
  assert.equal(copyRes.statusCode, 200, copyRes.body);
  const copyPage = JSON.parse(copyRes.body) as { id: string; visibility: string; teamspaceId: string | null };
  assert.equal(copyPage.visibility, 'private');
  assert.equal(copyPage.teamspaceId, null);
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${copyPage.id}`, headers: auth(owner.token) })).statusCode,
    404,
  );
});

// ---------------------------------------------------------------------------
// 3 & 4. Databases, properties, row values, views, templates: inheritance + RLS + search
// ---------------------------------------------------------------------------
test('3 & 4. Databases, rows, views, and template sample rows inherit visibility/teamspace and enforce page-level RLS + HTTP + search', async () => {
  const owner = await registerActor(app, 'db-owner');
  const creator = await registerActor(app, 'db-creator');
  const tsViewer = await registerActor(app, 'db-tsviewer');
  const nonTsEditor = await registerActor(app, 'db-nonts');
  const wsId = owner.workspaceId;

  await inviteAndAccept(app, owner, wsId, creator, 'editor');
  await inviteAndAccept(app, owner, wsId, tsViewer, 'editor');
  await inviteAndAccept(app, owner, wsId, nonTsEditor, 'editor');

  // --- A) Private parent page -> database + row inherit private visibility ---
  const privParent = await createScopedPage(app, creator, wsId, {
    title: 'Creator Private Folder',
    visibility: 'private',
  });
  const privDbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/databases`,
    headers: auth(creator.token),
    payload: { name: 'PrivateLedgerSecret', parentId: privParent },
  });
  assert.equal(privDbRes.statusCode, 200, privDbRes.body);
  const privDb = JSON.parse(privDbRes.body) as { id: string; pageId: string; properties: Array<{ id: string }> };

  const privRowRes = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/rows`,
    headers: auth(creator.token),
    payload: { title: 'PrivateRowZirconium' },
  });
  assert.equal(privRowRes.statusCode, 200, privRowRes.body);
  const privRow = JSON.parse(privRowRes.body) as { id: string };

  const privViewRes = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/views`,
    headers: auth(creator.token),
    payload: { name: 'Private View', type: 'table', config: { v: 1 } },
  });
  assert.equal(privViewRes.statusCode, 200, privViewRes.body);
  const privView = JSON.parse(privViewRes.body) as { id: string };

  // Verify host page and row page have visibility = 'private' in DB.
  const privPages = await superC.query<{ id: string; visibility: string; teamspace_id: string | null }>(
    `SELECT id, visibility, teamspace_id FROM pages WHERE id IN ($1, $2)`,
    [privDb.pageId, privRow.id],
  );
  assert.equal(privPages.rows.length, 2);
  for (const p of privPages.rows) {
    assert.equal(p.visibility, 'private');
    assert.equal(p.teamspace_id, null);
  }

  // Workspace owner (not creator) cannot see private DB, rows, views, or search hits via HTTP or direct SQL.
  const ownerListDbs = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${wsId}/databases`, headers: auth(owner.token) })).body,
  ) as Array<{ id: string }>;
  assert.equal(ownerListDbs.some((d) => d.id === privDb.id), false);

  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${privDb.id}`, headers: auth(owner.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${privDb.id}/rows`, headers: auth(owner.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/rows/${privRow.id}`, headers: auth(owner.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${privDb.id}/views`, headers: auth(owner.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/views/${privView.id}/rows`, headers: auth(owner.token) })).statusCode,
    404,
  );
  const ownerSearchPriv = JSON.parse(
    (
      await app.inject({
        method: 'GET',
        url: `/search?workspaceId=${wsId}&q=PrivateRowZirconium`,
        headers: auth(owner.token),
      })
    ).body,
  ) as { items: Array<{ id: string }> };
  assert.equal(ownerSearchPriv.items.length, 0, 'private row page must not leak in owner search');

  const ownerSqlCheck = await withIdentity(owner.userId, async (tx) => ({
    dbs: await tx.database.findMany({ where: { id: privDb.id } }),
    props: await tx.databaseProperty.findMany({ where: { databaseId: privDb.id } }),
    vals: await tx.databaseRowValue.findMany({ where: { pageId: privRow.id } }),
    views: await tx.databaseView.findMany({ where: { databaseId: privDb.id } }),
  }));
  assert.equal(ownerSqlCheck.dbs.length, 0);
  assert.equal(ownerSqlCheck.props.length, 0);
  assert.equal(ownerSqlCheck.vals.length, 0);
  assert.equal(ownerSqlCheck.views.length, 0);

  // --- B) Teamspace parent page -> template instantiation + samples inherit teamspace ---
  const tsId = await createTeamspace(app, owner, wsId, 'DbTeamspace');
  await setTeamspaceMember(app, owner, tsId, creator.userId, 'editor');
  await setTeamspaceMember(app, owner, tsId, tsViewer.userId, 'viewer');

  const tsParent = await createScopedPage(app, creator, wsId, {
    title: 'TS Db Root',
    visibility: 'teamspace',
    teamspaceId: tsId,
  });

  // Teamspace viewer cannot instantiate template or create database under teamspace parent -> 403.
  const viewerTplDenied = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/templates/projects/instantiate`,
    headers: { ...auth(tsViewer.token), 'idempotency-key': 'ts-viewer-denied-1' },
    payload: { parentId: tsParent, includeSamples: true },
  });
  assert.equal(viewerTplDenied.statusCode, 403, viewerTplDenied.body);

  const viewerDbDenied = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/databases`,
    headers: auth(tsViewer.token),
    payload: { name: 'Blocked Under TS', parentId: tsParent },
  });
  assert.equal(viewerDbDenied.statusCode, 403, viewerDbDenied.body);

  // Teamspace editor instantiates projects with samples under tsParent.
  const instRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/templates/projects/instantiate`,
    headers: { ...auth(creator.token), 'idempotency-key': 'ts-inst-ok-1' },
    payload: { parentId: tsParent, includeSamples: true },
  });
  assert.equal(instRes.statusCode, 200, instRes.body);
  const inst = JSON.parse(instRes.body) as {
    databases: Array<{ id: string; pageId: string; viewIds: string[] }>;
  };
  const tsDbId = inst.databases[0].id;
  const tsHostPageId = inst.databases[0].pageId;
  const tsViewId = inst.databases[0].viewIds[0];

  // Verify host page and all sample row pages inherited visibility='teamspace' and teamspace_id=tsId.
  const tsAllPages = await superC.query<{ id: string; visibility: string; teamspace_id: string | null }>(
    `SELECT id, visibility, teamspace_id FROM pages WHERE id = $1 OR database_id = $2`,
    [tsHostPageId, tsDbId],
  );
  assert.ok(tsAllPages.rows.length >= 2, 'should have host page + sample rows');
  for (const p of tsAllPages.rows) {
    assert.equal(p.visibility, 'teamspace');
    assert.equal(p.teamspace_id, tsId);
  }
  const sampleRowId = tsAllPages.rows.find((p) => p.id !== tsHostPageId)!.id;

  // Non-teamspace workspace editor cannot see database, rows, views, or search hits.
  const nonTsDbs = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${wsId}/databases`, headers: auth(nonTsEditor.token) })).body,
  ) as Array<{ id: string }>;
  assert.equal(nonTsDbs.some((d) => d.id === tsDbId), false);
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${tsDbId}`, headers: auth(nonTsEditor.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${tsDbId}/rows`, headers: auth(nonTsEditor.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/rows/${sampleRowId}`, headers: auth(nonTsEditor.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/views/${tsViewId}/rows`, headers: auth(nonTsEditor.token) })).statusCode,
    404,
  );

  // Teamspace viewer (who is workspace editor!) CAN read, CANNOT mutate via HTTP (403) or direct SQL!
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${tsDbId}`, headers: auth(tsViewer.token) })).statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${tsDbId}/rows`, headers: auth(tsViewer.token) })).statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/views/${tsViewId}/rows`, headers: auth(tsViewer.token) })).statusCode,
    200,
  );

  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/databases/${tsDbId}`,
        headers: auth(tsViewer.token),
        payload: { name: 'Hacked' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/databases/${tsDbId}/properties`,
        headers: auth(tsViewer.token),
        payload: { name: 'Injected', type: 'text' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/databases/${tsDbId}/rows`,
        headers: auth(tsViewer.token),
        payload: { title: 'Injected Row' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/rows/${sampleRowId}`,
        headers: auth(tsViewer.token),
        payload: { title: 'Tampered Row' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/databases/${tsDbId}/views`,
        headers: auth(tsViewer.token),
        payload: { name: 'Injected View', type: 'table', config: { v: 1 } },
      })
    ).statusCode,
    403,
  );

  // Direct SQL mutations by teamspace viewer must all fail RLS.
  await assert.rejects(
    () =>
      withIdentity(tsViewer.userId, (tx) =>
        tx.databaseProperty.create({
          data: {
            databaseId: tsDbId,
            workspaceId: wsId,
            name: 'DirectSqlProp',
            type: 'text',
            config: {},
            position: 'z',
          },
        }),
      ),
    /row-level security|42501/i,
  );
  await assert.rejects(
    () =>
      withIdentity(tsViewer.userId, (tx) =>
        tx.databaseView.create({
          data: {
            databaseId: tsDbId,
            workspaceId: wsId,
            name: 'DirectSqlView',
            type: 'table',
            config: { v: 1 },
            position: 'z',
            createdBy: tsViewer.userId,
          },
        }),
      ),
    /row-level security|42501/i,
  );
  const textProp = await superC.query<{ id: string }>(
    `SELECT id FROM database_properties WHERE database_id = $1 AND type <> 'title' LIMIT 1`,
    [tsDbId],
  );
  if (textProp.rows.length > 0) {
    await assert.rejects(
      () =>
        withIdentity(tsViewer.userId, (tx) =>
          tx.databaseRowValue.upsert({
            where: { pageId_propertyId: { pageId: sampleRowId, propertyId: textProp.rows[0].id } },
            create: {
              pageId: sampleRowId,
              propertyId: textProp.rows[0].id,
              workspaceId: wsId,
              value: 'tampered',
            },
            update: { value: 'tampered' },
          }),
        ),
      /row-level security|42501/i,
    );
  }
});

// ---------------------------------------------------------------------------
// 5. Comments & notifications: page visibility, teamspace viewer, and post-revocation access
// ---------------------------------------------------------------------------
test('5. comments & notifications: enforce private/teamspace visibility on reads, writes, notifications, and revoked access', async () => {
  const owner = await registerActor(app, 'cm-owner');
  const author = await registerActor(app, 'cm-author');
  const tsViewer = await registerActor(app, 'cm-tsviewer');
  const wsId = owner.workspaceId;

  await inviteAndAccept(app, owner, wsId, author, 'editor');
  await inviteAndAccept(app, owner, wsId, tsViewer, 'editor');

  // Private page comment by author mentioning owner -> owner cannot read comment AND receives NO notification.
  const privPage = await createScopedPage(app, author, wsId, {
    title: 'Private Discussion',
    visibility: 'private',
  });
  const privCmtRes = await app.inject({
    method: 'POST',
    url: `/pages/${privPage}/comments`,
    headers: auth(author.token),
    payload: { body: 'Secret note mentioning owner', mentions: [owner.userId] },
  });
  assert.equal(privCmtRes.statusCode, 200, privCmtRes.body);
  const privCmt = JSON.parse(privCmtRes.body) as { id: string };

  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${privPage}/comments`, headers: auth(owner.token) })).statusCode,
    404,
  );
  const ownerPrivCmts = await withIdentity(owner.userId, (tx) =>
    tx.comment.findMany({ where: { pageId: privPage } }),
  );
  assert.equal(ownerPrivCmts.length, 0);

  const ownerNotifs = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications', headers: auth(owner.token) })).body,
  ) as { items: Array<{ pageId: string }> };
  assert.equal(ownerNotifs.items.some((n) => n.pageId === privPage), false);

  // Direct SQL notification INSERT targeting owner for author's private page must be rejected by RLS.
  await assert.rejects(
    () =>
      withIdentity(author.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO notifications (id, workspace_id, user_id, kind, comment_id, page_id, actor_id, created_at)
           VALUES ($1, $2, $3, 'mention', $4, $5, $6, now())`,
          crypto.randomUUID(),
          wsId,
          owner.userId,
          privCmt.id,
          privPage,
          author.userId,
        ),
      ),
    /row-level security|42501/i,
  );

  // Teamspace page: author creates comment, tsViewer (workspace editor, teamspace viewer) can read but not post/resolve.
  const tsId = await createTeamspace(app, owner, wsId, 'CommentSpace');
  await setTeamspaceMember(app, owner, tsId, author.userId, 'editor');
  await setTeamspaceMember(app, owner, tsId, tsViewer.userId, 'viewer');

  const tsPage = await createScopedPage(app, author, wsId, {
    title: 'TS Discussion',
    visibility: 'teamspace',
    teamspaceId: tsId,
  });
  const tsCmtRes = await app.inject({
    method: 'POST',
    url: `/pages/${tsPage}/comments`,
    headers: auth(author.token),
    payload: { body: 'Teamspace thread', mentions: [tsViewer.userId] },
  });
  assert.equal(tsCmtRes.statusCode, 200, tsCmtRes.body);
  const tsCmt = JSON.parse(tsCmtRes.body) as { id: string };

  // tsViewer can read comments and sees their mention notification.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${tsPage}/comments`, headers: auth(tsViewer.token) })).statusCode,
    200,
  );
  const viewerNotifsBefore = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications', headers: auth(tsViewer.token) })).body,
  ) as { items: Array<{ pageId: string }> };
  assert.ok(viewerNotifsBefore.items.some((n) => n.pageId === tsPage));

  // tsViewer cannot create a comment or resolve author's comment (403 + RLS blocks direct writes).
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/pages/${tsPage}/comments`,
        headers: auth(tsViewer.token),
        payload: { body: 'Viewer comment blocked' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/comments/${tsCmt.id}/resolve`,
        headers: auth(tsViewer.token),
      })
    ).statusCode,
    403,
  );
  await assert.rejects(
    () =>
      withIdentity(tsViewer.userId, (tx) =>
        tx.comment.create({
          data: {
            workspaceId: wsId,
            pageId: tsPage,
            authorId: tsViewer.userId,
            body: 'Direct SQL viewer comment',
          },
        }),
      ),
    /row-level security|42501/i,
  );

  // Remove author and tsViewer from teamspace -> author can no longer read/edit/resolve/delete own comment,
  // and tsViewer's notification for the teamspace page is hidden by RLS!
  await removeTeamspaceMember(app, owner, tsId, author.userId);
  await removeTeamspaceMember(app, owner, tsId, tsViewer.userId);

  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/comments/${tsCmt.id}`,
        headers: auth(author.token),
        payload: { body: 'Post-removal edit' },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: `/comments/${tsCmt.id}/resolve`, headers: auth(author.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/comments/${tsCmt.id}`, headers: auth(author.token) })).statusCode,
    404,
  );
  const authorSqlAfter = await withIdentity(author.userId, (tx) =>
    tx.comment.findMany({ where: { id: tsCmt.id } }),
  );
  assert.equal(authorSqlAfter.length, 0);

  const viewerNotifsAfter = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications', headers: auth(tsViewer.token) })).body,
  ) as { items: Array<{ pageId: string }> };
  assert.equal(
    viewerNotifsAfter.items.some((n) => n.pageId === tsPage),
    false,
    'notification for teamspace page must be hidden after user loses page access',
  );
});

// ---------------------------------------------------------------------------
// 6. record_audit_log: forces actor_kind='user', validates action allowlist, privileged-only writers
// ---------------------------------------------------------------------------
test('6. record_audit_log forces actor_kind=user and action allowlist; system/connection writers are privileged-only', async () => {
  const owner = await registerActor(app, 'aud-owner');
  const wsId = owner.workspaceId;

  // App role cannot forge system, connection, or token actor_kind via record_audit_log.
  for (const badKind of ['system', 'connection', 'token']) {
    await assert.rejects(
      () =>
        withIdentity(owner.userId, (tx) =>
          tx.$executeRawUnsafe(
            `SELECT public.record_audit_log($1, $2, 'page.create', 'page', 'p1', NULL, NULL, '{}'::jsonb)`,
            wsId,
            badKind,
          ),
        ),
      /22023|invalid actor_kind/i,
      `record_audit_log must reject actor_kind=${badKind}`,
    );
  }

  // App role cannot log arbitrary unlisted actions via record_audit_log.
  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        tx.$executeRawUnsafe(
          `SELECT public.record_audit_log($1, 'user', 'forged.arbitrary.action', NULL, NULL, NULL, NULL, '{}'::jsonb)`,
          wsId,
        ),
      ),
    /22023|invalid action/i,
  );

  // Valid user action succeeds and records actor_kind = 'user'.
  const reqId = `solf3-aud-${crypto.randomUUID().slice(0, 12)}`;
  await withIdentity(owner.userId, (tx) =>
    tx.$executeRawUnsafe(
      `SELECT public.record_audit_log($1, 'user', $2, 'page', 'p1', NULL, $3, '{}'::jsonb)`,
      wsId,
      AUDIT_ACTIONS.DATABASE_CREATE,
      reqId,
    ),
  );
  const okRow = await superC.query<{ actor_kind: string; actor_user_id: string; action: string }>(
    `SELECT actor_kind, actor_user_id, action FROM audit_log WHERE request_id = $1`,
    [reqId],
  );
  assert.equal(okRow.rows.length, 1);
  assert.equal(okRow.rows[0].actor_kind, 'user');
  assert.equal(okRow.rows[0].actor_user_id, owner.userId);
  assert.equal(okRow.rows[0].action, AUDIT_ACTIONS.DATABASE_CREATE);

  // Privileged-only writers: PUBLIC, app role, and auth role have NO EXECUTE privilege.
  const privCheck = await superC.query<{
    sys_pub: boolean;
    sys_app: boolean;
    sys_auth: boolean;
    conn_pub: boolean;
    conn_app: boolean;
    conn_auth: boolean;
  }>(`
    SELECT
      has_function_privilege('public', 'public.record_system_audit_log(text,text,text,text,text,jsonb)', 'EXECUTE') AS sys_pub,
      has_function_privilege('notion_test_user', 'public.record_system_audit_log(text,text,text,text,text,jsonb)', 'EXECUTE') AS sys_app,
      has_function_privilege('notion_auth_user', 'public.record_system_audit_log(text,text,text,text,text,jsonb)', 'EXECUTE') AS sys_auth,
      has_function_privilege('public', 'public.record_connection_audit_log(text,text,text,text,text,text,text,jsonb)', 'EXECUTE') AS conn_pub,
      has_function_privilege('notion_test_user', 'public.record_connection_audit_log(text,text,text,text,text,text,text,jsonb)', 'EXECUTE') AS conn_app,
      has_function_privilege('notion_auth_user', 'public.record_connection_audit_log(text,text,text,text,text,text,text,jsonb)', 'EXECUTE') AS conn_auth
  `);
  assert.equal(privCheck.rows[0].sys_pub, false);
  assert.equal(privCheck.rows[0].sys_app, false);
  assert.equal(privCheck.rows[0].sys_auth, false);
  assert.equal(privCheck.rows[0].conn_pub, false);
  assert.equal(privCheck.rows[0].conn_app, false);
  assert.equal(privCheck.rows[0].conn_auth, false);

  await assert.rejects(
    () =>
      appC.query(
        `SELECT public.record_system_audit_log($1, 'workspace.update', NULL, NULL, NULL, '{}'::jsonb)`,
        [wsId],
      ),
    /permission denied|42501/i,
  );
  await assert.rejects(
    () =>
      appC.query(
        `SELECT public.record_connection_audit_log($1, 'conn-1', 'page.update', NULL, NULL, NULL, NULL, '{}'::jsonb)`,
        [wsId],
      ),
    /permission denied|42501/i,
  );
});

// ---------------------------------------------------------------------------
// 7. Atomic idempotency: Promise.all of 5 identical calls creates exactly 1 set; mismatch -> 409
// ---------------------------------------------------------------------------
test('7. Atomic idempotency: 5 parallel template/database/row creations with same key produce exactly 1 copy; payload mismatch returns 409', async () => {
  const owner = await registerActor(app, 'idem-owner');
  const wsId = owner.workspaceId;

  // 7a) 5 parallel template instantiations with the same Idempotency-Key.
  const tplKey = `par-tpl-${crypto.randomUUID().slice(0, 8)}`;
  const tplResponses = await Promise.all(
    Array.from({ length: 5 }, () =>
      app.inject({
        method: 'POST',
        url: `/workspaces/${wsId}/templates/tasks-only/instantiate`,
        headers: { ...auth(owner.token), 'idempotency-key': tplKey },
        payload: { includeSamples: false },
      }),
    ),
  );
  for (const r of tplResponses) {
    assert.equal(r.statusCode, 200, `parallel template instantiate: ${r.body}`);
  }
  const tplBodies = tplResponses.map(
    (r) => JSON.parse(r.body) as { databases: Array<{ id: string; pageId: string }> },
  );
  const firstDbId = tplBodies[0].databases[0].id;
  for (const b of tplBodies) {
    assert.equal(b.databases[0].id, firstDbId, 'all 5 parallel calls must replay the same database id');
  }
  const dbsAfterTpl = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${wsId}/databases`, headers: auth(owner.token) })).body,
  ) as Array<{ id: string }>;
  assert.equal(dbsAfterTpl.length, 1, '5 parallel template calls must create exactly 1 database');

  // Reusing same key with different payload -> 409 Conflict.
  const tplMismatch = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/templates/tasks-only/instantiate`,
    headers: { ...auth(owner.token), 'idempotency-key': tplKey },
    payload: { includeSamples: true },
  });
  assert.equal(tplMismatch.statusCode, 409, tplMismatch.body);

  // 7b) 5 parallel database creations with the same Idempotency-Key.
  const dbKey = `par-db-${crypto.randomUUID().slice(0, 8)}`;
  const dbResponses = await Promise.all(
    Array.from({ length: 5 }, () =>
      app.inject({
        method: 'POST',
        url: `/workspaces/${wsId}/databases`,
        headers: { ...auth(owner.token), 'idempotency-key': dbKey },
        payload: { name: 'Parallel DB' },
      }),
    ),
  );
  for (const r of dbResponses) {
    assert.equal(r.statusCode, 200, `parallel createDatabase: ${r.body}`);
  }
  const createdDbIds = new Set(dbResponses.map((r) => (JSON.parse(r.body) as { id: string }).id));
  assert.equal(createdDbIds.size, 1, '5 parallel createDatabase calls must return 1 database id');
  const targetDbId = [...createdDbIds][0];

  const dbMismatch = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/databases`,
    headers: { ...auth(owner.token), 'idempotency-key': dbKey },
    payload: { name: 'Different Name' },
  });
  assert.equal(dbMismatch.statusCode, 409, dbMismatch.body);

  // 7c) 5 parallel row creations with the same Idempotency-Key.
  const rowKey = `par-row-${crypto.randomUUID().slice(0, 8)}`;
  const rowResponses = await Promise.all(
    Array.from({ length: 5 }, () =>
      app.inject({
        method: 'POST',
        url: `/databases/${targetDbId}/rows`,
        headers: { ...auth(owner.token), 'idempotency-key': rowKey },
        payload: { title: 'Parallel Row' },
      }),
    ),
  );
  for (const r of rowResponses) {
    assert.equal(r.statusCode, 200, `parallel createRow: ${r.body}`);
  }
  const createdRowIds = new Set(rowResponses.map((r) => (JSON.parse(r.body) as { id: string }).id));
  assert.equal(createdRowIds.size, 1, '5 parallel createRow calls must return 1 row id');

  const rowsInDb = JSON.parse(
    (await app.inject({ method: 'GET', url: `/databases/${targetDbId}/rows`, headers: auth(owner.token) })).body,
  ) as { items: Array<{ id: string }> };
  assert.equal(rowsInDb.items.length, 1, '5 parallel createRow calls must create exactly 1 row');
});

// ---------------------------------------------------------------------------
// 8 & 9. Strict in-transaction token auditing & strict mutation auditing
// ---------------------------------------------------------------------------
test('8 & 9. Strict token auditing rolls back mutation on audit failure; valid token writes single strict row', async () => {
  const owner = await registerActor(app, 'tok-owner');
  const wsId = owner.workspaceId;

  const tokRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/tokens`,
    headers: auth(owner.token),
    payload: { name: 'Strict Token', scopes: ['pages:read', 'pages:write'] },
  });
  assert.equal(tokRes.statusCode, 201, tokRes.body);
  const { id: tokenId } = JSON.parse(tokRes.body) as { id: string };

  // In-transaction strict token audit failure (unlisted action) must throw and roll back the page creation.
  const rolledBackTitle = `RollbackCheck-${crypto.randomUUID().slice(0, 8)}`;
  await assert.rejects(
    () =>
      withIdentity(owner.userId, async (tx) => {
        const page = await tx.page.create({
          data: {
            workspaceId: wsId,
            title: rolledBackTitle,
            createdBy: owner.userId,
            updatedBy: owner.userId,
          },
        });
        await auditTokenWriteInTx(tx, {
          ownerUserId: owner.userId,
          tokenId,
          workspaceId: wsId,
          action: 'invalid.unlisted.action',
          targetType: 'page',
          targetId: page.id,
        });
      }),
    /invalid action|22023/i,
  );

  const rolledBack = await superC.query(`SELECT id FROM pages WHERE workspace_id = $1 AND title = $2`, [
    wsId,
    rolledBackTitle,
  ]);
  assert.equal(rolledBack.rows.length, 0, 'strict token audit failure must roll back the mutation');

  // Valid in-transaction strict token audit commits exactly one token-attributed row and zero user rows.
  const reqId = `solf3-tok-${crypto.randomUUID().slice(0, 12)}`;
  const committedPageId = await withIdentity(owner.userId, async (tx) => {
    const page = await tx.page.create({
      data: {
        workspaceId: wsId,
        title: 'Strict Token Page',
        createdBy: owner.userId,
        updatedBy: owner.userId,
      },
    });
    await auditTokenWriteInTx(tx, {
      ownerUserId: owner.userId,
      tokenId,
      workspaceId: wsId,
      action: AUDIT_ACTIONS.PAGE_CREATE,
      targetType: 'page',
      targetId: page.id,
      requestId: reqId,
    });
    return page.id;
  });

  const auditRows = await superC.query<{ actor_kind: string; actor_user_id: string; action: string }>(
    `SELECT actor_kind, actor_user_id, action FROM audit_log WHERE request_id = $1`,
    [reqId],
  );
  assert.equal(auditRows.rows.length, 1);
  assert.equal(auditRows.rows[0].actor_kind, 'token');
  assert.equal(auditRows.rows[0].actor_user_id, tokenId);
  assert.equal(auditRows.rows[0].action, AUDIT_ACTIONS.PAGE_CREATE);
  assert.ok(committedPageId);

  // Revoking the token causes record_token_audit_log to reject further token audits.
  const revRes = await app.inject({
    method: 'DELETE',
    url: `/tokens/${tokenId}`,
    headers: auth(owner.token),
  });
  assert.equal(revRes.statusCode, 200, revRes.body);

  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        auditTokenWriteInTx(tx, {
          ownerUserId: owner.userId,
          tokenId,
          workspaceId: wsId,
          action: AUDIT_ACTIONS.PAGE_UPDATE,
          targetType: 'page',
          targetId: committedPageId,
        }),
      ),
    /token not owned|42501/i,
  );
});
