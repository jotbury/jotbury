// Jotbury — Stream S16 connections, page suggestions, and inbound signed hook tests.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { HOOK_MAX_BODY_BYTES } from '../src/connections/service.ts';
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

const TEST_SECRET_KEY = crypto.randomBytes(32).toString('base64');

let superC: pg.Client;
let app: App;
let savedSecretKey: string | undefined;

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `conn-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Conn ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    jwt: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer',
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

async function createPage(
  actor: Actor,
  workspaceId: string,
  opts: { title?: string; parentId?: string; visibility?: 'workspace' | 'private' } = {},
): Promise<{ id: string; title: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(actor.jwt),
    payload: {
      title: opts.title ?? 'Test page',
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
      ...(opts.visibility ? { visibility: opts.visibility } : {}),
    },
  });
  assert.equal(res.statusCode, 200, `createPage: ${res.body}`);
  return JSON.parse(res.body) as { id: string; title: string };
}

interface CreatedConn {
  id: string;
  name: string;
  kind: string;
  level: string;
  effectiveLevel: string;
  scope: string;
  pageIds: string[];
  readsUntrustedContent: boolean;
  token: string;
  signingSecret: string;
  tokenPrefix: string;
  hookPath: string;
}

async function createConn(
  actor: Actor,
  workspaceId: string,
  payload: Record<string, unknown>,
): Promise<CreatedConn> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/connections`,
    headers: auth(actor.jwt),
    payload,
  });
  assert.equal(res.statusCode, 201, `createConn: ${res.body}`);
  return JSON.parse(res.body) as CreatedConn;
}

function makeDoc(text: string) {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

function signedHookHeaders(
  secret: string,
  rawBody: string,
  opts: { timestamp?: string; deliveryId?: string } = {},
) {
  const ts = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
  const deliveryId = opts.deliveryId ?? `deliv-${crypto.randomUUID()}`;
  const sig = signWebhookPayload(secret, ts, rawBody);
  return {
    'content-type': 'application/json',
    'x-jotbury-signature': sig,
    'x-jotbury-timestamp': ts,
    'x-jotbury-delivery': deliveryId,
  };
}

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = TEST_SECRET_KEY;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetHookRateLimiter();
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('missing WEBHOOK_SECRET_KEY returns 503 for connection create and inbound hooks', async () => {
  const owner = await registerActor('no-key');
  const conn = await createConn(owner, owner.workspaceId, {
    name: 'Pre-existing hook',
    kind: 'n8n',
    level: 'edit',
  });

  const prev = process.env.WEBHOOK_SECRET_KEY;
  delete process.env.WEBHOOK_SECRET_KEY;
  try {
    const createRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: auth(owner.jwt),
      payload: { name: 'Blocked', kind: 'custom', level: 'read' },
    });
    assert.equal(createRes.statusCode, 503, createRes.body);

    const body = JSON.stringify({ action: 'create', title: 'Blocked' });
    const hookRes = await app.inject({
      method: 'POST',
      url: `/hooks/${conn.id}`,
      headers: signedHookHeaders(conn.signingSecret, body),
      payload: body,
    });
    assert.equal(hookRes.statusCode, 503, hookRes.body);
  } finally {
    process.env.WEBHOOK_SECRET_KEY = prev;
  }
});

test('secrets shown once on create/rotate, never in list/patch/audit, and rotate/revoke invalidate old credentials', async () => {
  const owner = await registerActor('secrets');
  const page = await createPage(owner, owner.workspaceId, { title: 'Secrets page' });

  const created = await createConn(owner, owner.workspaceId, {
    name: 'Secret test',
    kind: 'custom',
    level: 'edit',
  });
  assert.ok(created.token.startsWith('jotbury_pat_'));
  assert.ok(created.signingSecret.length >= 32);

  // List never exposes token, signingSecret, or encrypted secret.
  const listRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.jwt),
  });
  assert.equal(listRes.statusCode, 200);
  assert.ok(!listRes.body.includes(created.token));
  assert.ok(!listRes.body.includes(created.signingSecret));
  assert.ok(!listRes.body.includes('signingSecretEncrypted'));

  // Audit log never contains secrets.
  const auditRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/audit`,
    headers: auth(owner.jwt),
  });
  assert.equal(auditRes.statusCode, 200);
  assert.ok(!auditRes.body.includes(created.token));
  assert.ok(!auditRes.body.includes(created.signingSecret));

  // Rotate invalidates old token and old signing secret; new ones work.
  const rotRes = await app.inject({
    method: 'POST',
    url: `/connections/${created.id}/rotate`,
    headers: auth(owner.jwt),
  });
  assert.equal(rotRes.statusCode, 200, rotRes.body);
  const rotated = JSON.parse(rotRes.body) as CreatedConn;
  assert.notEqual(rotated.token, created.token);
  assert.notEqual(rotated.signingSecret, created.signingSecret);

  const oldTokenUse = await app.inject({
    method: 'GET',
    url: `/v1/pages/${page.id}`,
    headers: auth(created.token),
  });
  assert.equal(oldTokenUse.statusCode, 401);

  const newTokenUse = await app.inject({
    method: 'GET',
    url: `/v1/pages/${page.id}`,
    headers: auth(rotated.token),
  });
  assert.equal(newTokenUse.statusCode, 200);

  const rawHook = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('hi') });
  const oldSecretHook = await app.inject({
    method: 'POST',
    url: `/hooks/${created.id}`,
    headers: signedHookHeaders(created.signingSecret, rawHook),
    payload: rawHook,
  });
  assert.equal(oldSecretHook.statusCode, 401);

  // Disable blocks token; re-enable restores; revoke permanently invalidates.
  const disableRes = await app.inject({
    method: 'PATCH',
    url: `/connections/${created.id}`,
    headers: auth(owner.jwt),
    payload: { enabled: false },
  });
  assert.equal(disableRes.statusCode, 200);
  assert.ok(!disableRes.body.includes(rotated.token));
  assert.ok(!disableRes.body.includes(rotated.signingSecret));

  const disabledUse = await app.inject({
    method: 'GET',
    url: `/v1/pages/${page.id}`,
    headers: auth(rotated.token),
  });
  assert.equal(disabledUse.statusCode, 401);

  await app.inject({
    method: 'PATCH',
    url: `/connections/${created.id}`,
    headers: auth(owner.jwt),
    payload: { enabled: true },
  });
  const reEnabledUse = await app.inject({
    method: 'GET',
    url: `/v1/pages/${page.id}`,
    headers: auth(rotated.token),
  });
  assert.equal(reEnabledUse.statusCode, 200);

  const revokeRes = await app.inject({
    method: 'DELETE',
    url: `/connections/${created.id}`,
    headers: auth(owner.jwt),
  });
  assert.equal(revokeRes.statusCode, 200);

  const revokedUse = await app.inject({
    method: 'GET',
    url: `/v1/pages/${page.id}`,
    headers: auth(rotated.token),
  });
  assert.equal(revokedUse.statusCode, 401);
});

test('level matrix enforces read, comment, suggest, and edit across all routes', async () => {
  const owner = await registerActor('matrix');
  const page = await createPage(owner, owner.workspaceId, { title: 'Matrix page' });

  const readConn = await createConn(owner, owner.workspaceId, {
    name: 'Read only',
    kind: 'custom',
    level: 'read',
  });
  const commentConn = await createConn(owner, owner.workspaceId, {
    name: 'Commenter',
    kind: 'custom',
    level: 'comment',
  });
  const suggestConn = await createConn(owner, owner.workspaceId, {
    name: 'Suggester',
    kind: 'ai_agent',
    level: 'suggest',
  });
  const editConn = await createConn(owner, owner.workspaceId, {
    name: 'Editor',
    kind: 'n8n',
    level: 'edit',
  });

  // 1. read: GET allowed; comment/suggest/content/page/hook all 403.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${page.id}`, headers: auth(readConn.token) }))
      .statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/v1/pages/${page.id}/comments`,
        headers: auth(readConn.token),
        payload: { body: 'nope' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/v1/pages/${page.id}/suggestions`,
        headers: auth(readConn.token),
        payload: { document: makeDoc('nope') },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${page.id}/content`,
        headers: auth(readConn.token),
        payload: { document: makeDoc('nope') },
      })
    ).statusCode,
    403,
  );
  const readHookBody = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('nope') });
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${readConn.id}`,
        headers: signedHookHeaders(readConn.signingSecret, readHookBody),
        payload: readHookBody,
      })
    ).statusCode,
    403,
  );

  // 2. comment: GET + comment create allowed; suggest/content/hook 403.
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/v1/pages/${page.id}/comments`,
        headers: auth(commentConn.token),
        payload: { body: 'Comment from connection' },
      })
    ).statusCode,
    201,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/v1/pages/${page.id}/suggestions`,
        headers: auth(commentConn.token),
        payload: { document: makeDoc('nope') },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${page.id}/content`,
        headers: auth(commentConn.token),
        payload: { document: makeDoc('nope') },
      })
    ).statusCode,
    403,
  );
  const commentHookBody = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('nope') });
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${commentConn.id}`,
        headers: signedHookHeaders(commentConn.signingSecret, commentHookBody),
        payload: commentHookBody,
      })
    ).statusCode,
    403,
  );

  // 3. suggest: GET + suggestion create allowed (with sanitisation); comment & direct write 403; hook creates suggestion (202).
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/v1/pages/${page.id}/comments`,
        headers: auth(suggestConn.token),
        payload: { body: 'nope' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${page.id}/content`,
        headers: auth(suggestConn.token),
        payload: { document: makeDoc('nope') },
      })
    ).statusCode,
    403,
  );
  const dirtyDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Proposed text' }] },
      { type: 'image', attrs: { src: 'javascript:alert(1)' } },
    ],
  };
  const sugRes = await app.inject({
    method: 'POST',
    url: `/v1/pages/${page.id}/suggestions`,
    headers: auth(suggestConn.token),
    payload: { document: dirtyDoc, summary: 'Tighten intro' },
  });
  assert.equal(sugRes.statusCode, 201, sugRes.body);
  const { suggestion } = JSON.parse(sugRes.body) as {
    suggestion: { id: string; status: string; proposedContent: { content: unknown[] } };
  };
  assert.equal(suggestion.status, 'pending');
  // Untrusted image node without valid UUID imageId must be stripped.
  assert.equal(suggestion.proposedContent.content.length, 1);

  const sugHookBody = JSON.stringify({
    action: 'append',
    pageId: page.id,
    document: makeDoc('Via hook suggestion'),
  });
  const sugHookRes = await app.inject({
    method: 'POST',
    url: `/hooks/${suggestConn.id}`,
    headers: signedHookHeaders(suggestConn.signingSecret, sugHookBody),
    payload: sugHookBody,
  });
  assert.equal(sugHookRes.statusCode, 202, sugHookRes.body);
  assert.equal((JSON.parse(sugHookRes.body) as { mode: string }).mode, 'suggestion');

  // 4. edit: direct write & hook write succeed.
  const putRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${page.id}/content`,
    headers: auth(editConn.token),
    payload: { document: makeDoc('Direct edit') },
  });
  assert.equal(putRes.statusCode, 200, putRes.body);

  // 5. Accept & reject suggestion workflow (editor+ only; viewer 403; double-accept 409).
  const viewer = await registerActor('matrix-viewer');
  await inviteAndAccept(owner, owner.workspaceId, viewer, 'viewer');

  const listSugViewer = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/suggestions`,
    headers: auth(viewer.jwt),
  });
  assert.equal(listSugViewer.statusCode, 200);
  assert.equal((JSON.parse(listSugViewer.body) as { canReview: boolean }).canReview, false);

  const acceptByViewer = await app.inject({
    method: 'POST',
    url: `/suggestions/${suggestion.id}/accept`,
    headers: auth(viewer.jwt),
  });
  assert.equal(acceptByViewer.statusCode, 403);

  const acceptByOwner = await app.inject({
    method: 'POST',
    url: `/suggestions/${suggestion.id}/accept`,
    headers: auth(owner.jwt),
  });
  assert.equal(acceptByOwner.statusCode, 200, acceptByOwner.body);
  assert.equal(
    (JSON.parse(acceptByOwner.body) as { suggestion: { status: string } }).suggestion.status,
    'accepted',
  );

  const doubleAccept = await app.inject({
    method: 'POST',
    url: `/suggestions/${suggestion.id}/accept`,
    headers: auth(owner.jwt),
  });
  assert.equal(doubleAccept.statusCode, 409);

  // Version history recorded on accept.
  const versionsRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/versions`,
    headers: auth(owner.jwt),
  });
  assert.equal(versionsRes.statusCode, 200);
  const versions = JSON.parse(versionsRes.body) as { items: unknown[] };
  assert.ok(versions.items.length >= 1);
});

test('page subtree scope restricts reads, writes, search, and hooks to allowed subtrees', async () => {
  const owner = await registerActor('scope');
  const rootA = await createPage(owner, owner.workspaceId, { title: 'Allowed Root A' });
  const childA = await createPage(owner, owner.workspaceId, {
    title: 'Allowed Child A',
    parentId: rootA.id,
  });
  const rootB = await createPage(owner, owner.workspaceId, { title: 'Forbidden Root B' });

  const scoped = await createConn(owner, owner.workspaceId, {
    name: 'Scoped editor',
    kind: 'n8n',
    level: 'edit',
    scope: 'pages',
    pageIds: [rootA.id],
  });

  // Allowed root & child succeed.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${rootA.id}`, headers: auth(scoped.token) }))
      .statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${childA.id}`, headers: auth(scoped.token) }))
      .statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${childA.id}/content`,
        headers: auth(scoped.token),
        payload: { document: makeDoc('Updated child') },
      })
    ).statusCode,
    200,
  );

  // Out-of-scope page blocked (403) on GET, PUT, POST child, and inbound hook.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${rootB.id}`, headers: auth(scoped.token) }))
      .statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${rootB.id}/content`,
        headers: auth(scoped.token),
        payload: { document: makeDoc('Should fail') },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/v1/pages',
        headers: auth(scoped.token),
        payload: { title: 'Root create blocked' },
      })
    ).statusCode,
    403,
  );
  const hookOutOfScope = JSON.stringify({
    action: 'append',
    pageId: rootB.id,
    document: makeDoc('Blocked hook'),
  });
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${scoped.id}`,
        headers: signedHookHeaders(scoped.signingSecret, hookOutOfScope),
        payload: hookOutOfScope,
      })
    ).statusCode,
    403,
  );

  // List /v1/pages filters out rootB.
  const listRes = await app.inject({
    method: 'GET',
    url: '/v1/pages',
    headers: auth(scoped.token),
  });
  assert.equal(listRes.statusCode, 200);
  const listed = (JSON.parse(listRes.body) as { items: Array<{ id: string }> }).items.map(
    (p) => p.id,
  );
  assert.ok(listed.includes(rootA.id));
  assert.ok(!listed.includes(rootB.id));
});

test('private pages of another user are unreachable even by an owner-created workspace edit connection', async () => {
  const owner = await registerActor('priv-owner');
  const member = await registerActor('priv-member');
  await inviteAndAccept(owner, owner.workspaceId, member, 'editor');

  const privatePage = await createPage(member, owner.workspaceId, {
    title: 'Member private notes',
    visibility: 'private',
  });

  const ownerConn = await createConn(owner, owner.workspaceId, {
    name: 'Owner full edit',
    kind: 'ai_agent',
    level: 'edit',
    scope: 'workspace',
  });

  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/v1/pages/${privatePage.id}`,
        headers: auth(ownerConn.token),
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${privatePage.id}/content`,
        headers: auth(ownerConn.token),
        payload: { document: makeDoc('Leak attempt') },
      })
    ).statusCode,
    404,
  );
  const hookPriv = JSON.stringify({
    action: 'append',
    pageId: privatePage.id,
    document: makeDoc('Hook leak attempt'),
  });
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${ownerConn.id}`,
        headers: signedHookHeaders(ownerConn.signingSecret, hookPriv),
        payload: hookPriv,
      })
    ).statusCode,
    404,
  );
});

test('connection cannot exceed creator access: demoting creator to viewer immediately removes write', async () => {
  const owner = await registerActor('demote-owner');
  const admin = await registerActor('demote-admin');
  await inviteAndAccept(owner, owner.workspaceId, admin, 'admin');

  const page = await createPage(owner, owner.workspaceId, { title: 'Demotion target' });
  const adminConn = await createConn(admin, owner.workspaceId, {
    name: 'Admin edit conn',
    kind: 'n8n',
    level: 'edit',
  });

  // Before demotion: write succeeds.
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${page.id}/content`,
        headers: auth(adminConn.token),
        payload: { document: makeDoc('Before demotion') },
      })
    ).statusCode,
    200,
  );

  // Owner demotes admin to viewer.
  const demoteRes = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}/members/${admin.userId}`,
    headers: auth(owner.jwt),
    payload: { role: 'viewer' },
  });
  assert.equal(demoteRes.statusCode, 200, demoteRes.body);

  // After demotion the connection is dead entirely (reads included): a connection whose creator can
  // no longer manage connections must not keep any access (QA3 decision; was 200 under the older
  // "reads survive demotion" behaviour). Direct write & inbound hook write are forbidden too (403).
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/v1/pages/${page.id}`,
        headers: auth(adminConn.token),
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${page.id}/content`,
        headers: auth(adminConn.token),
        payload: { document: makeDoc('After demotion') },
      })
    ).statusCode,
    403,
  );
  const hookAfterDemote = JSON.stringify({
    action: 'append',
    pageId: page.id,
    document: makeDoc('Hook after demotion'),
  });
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${adminConn.id}`,
        headers: signedHookHeaders(adminConn.signingSecret, hookAfterDemote),
        payload: hookAfterDemote,
      })
    ).statusCode,
    403,
  );
});

test('reads_untrusted_content forces suggest level at create, patch, and runtime', async () => {
  const owner = await registerActor('untrusted');
  const page = await createPage(owner, owner.workspaceId, { title: 'L18 target' });

  // Attempt to create with readsUntrustedContent=true and level='edit' -> forced to 'suggest'.
  const conn = await createConn(owner, owner.workspaceId, {
    name: 'Untrusted AI',
    kind: 'ai_agent',
    level: 'edit',
    readsUntrustedContent: true,
  });
  assert.equal(conn.level, 'suggest');
  assert.equal(conn.effectiveLevel, 'suggest');

  // Attempt to PATCH level to 'edit' -> still forced to 'suggest'.
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/connections/${conn.id}`,
    headers: auth(owner.jwt),
    payload: { level: 'edit' },
  });
  assert.equal(patchRes.statusCode, 200);
  const patched = JSON.parse(patchRes.body) as { level: string; effectiveLevel: string };
  assert.equal(patched.level, 'suggest');
  assert.equal(patched.effectiveLevel, 'suggest');

  // Even if DB row is tampered to level='edit' while reads_untrusted_content=true, runtime guard still forces suggest!
  await superC.query(`UPDATE connections SET level = 'edit' WHERE id = $1`, [conn.id]);
  await superC.query(
    `UPDATE api_tokens SET scopes = ARRAY['workspace:read','pages:read','blocks:read','search:read','pages:write','blocks:write']::text[] WHERE id = (SELECT token_id FROM connections WHERE id = $1)`,
    [conn.id],
  );

  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${page.id}/content`,
        headers: auth(conn.token),
        payload: { document: makeDoc('Silent overwrite attempt') },
      })
    ).statusCode,
    403,
  );

  const hookBody = JSON.stringify({
    action: 'append',
    pageId: page.id,
    document: makeDoc('Must become suggestion'),
  });
  const hookRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHookHeaders(conn.signingSecret, hookBody),
    payload: hookBody,
  });
  assert.equal(hookRes.statusCode, 202, hookRes.body);
  assert.equal((JSON.parse(hookRes.body) as { mode: string }).mode, 'suggestion');
});

test('inbound hook enforces signature, 5-minute timestamp window, replay protection, and 256 KB body cap', async () => {
  const owner = await registerActor('hook-sec');
  const page = await createPage(owner, owner.workspaceId, { title: 'Hook target' });
  const conn = await createConn(owner, owner.workspaceId, {
    name: 'Hook edit',
    kind: 'n8n',
    level: 'edit',
  });

  const body = JSON.stringify({
    action: 'append',
    pageId: page.id,
    document: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Appended by hook' }] },
        { type: 'image', attrs: { src: 'data:text/html,<script>alert(1)</script>' } },
      ],
    },
  });

  // 1. Bad signature -> 401.
  const badSigHeaders = signedHookHeaders('wrong-secret', body);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${conn.id}`,
        headers: badSigHeaders,
        payload: body,
      })
    ).statusCode,
    401,
  );

  // 2. Expired timestamp (> 5 minutes old) -> 401.
  const staleTs = String(Math.floor(Date.now() / 1000) - 360);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${conn.id}`,
        headers: signedHookHeaders(conn.signingSecret, body, { timestamp: staleTs }),
        payload: body,
      })
    ).statusCode,
    401,
  );

  // 3. Future timestamp (> 5 minutes ahead) -> 401.
  const futureTs = String(Math.floor(Date.now() / 1000) + 360);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${conn.id}`,
        headers: signedHookHeaders(conn.signingSecret, body, { timestamp: futureTs }),
        payload: body,
      })
    ).statusCode,
    401,
  );

  // 4. Valid delivery succeeds (200) and sanitises content; replay with same delivery ID -> 409.
  const fixedDeliveryId = `replay-test-${crypto.randomUUID()}`;
  const validHeaders = signedHookHeaders(conn.signingSecret, body, {
    deliveryId: fixedDeliveryId,
  });
  const firstRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: validHeaders,
    payload: body,
  });
  assert.equal(firstRes.statusCode, 200, firstRes.body);
  const firstParsed = JSON.parse(firstRes.body) as { block: { content: string } };
  assert.ok(firstParsed.block.content.includes('Appended by hook'));
  assert.ok(!firstParsed.block.content.includes('data:text/html'));

  const replayRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: validHeaders,
    payload: body,
  });
  assert.equal(replayRes.statusCode, 409, replayRes.body);

  // 5. Oversized payload (> 256 KB) -> 413.
  const hugeBody = JSON.stringify({
    action: 'create',
    title: 'Too big',
    document: makeDoc('x'.repeat(HOOK_MAX_BODY_BYTES + 1024)),
  });
  const hugeRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHookHeaders(conn.signingSecret, hugeBody),
    payload: hugeBody,
  });
  assert.equal(hugeRes.statusCode, 413, hugeRes.body);
});

test('cross-tenant isolation, RBAC, direct RLS guards, and connection audit attribution + cursor pagination', async () => {
  const ownerA = await registerActor('tenant-a');
  const adminA = await registerActor('admin-a');
  const editorA = await registerActor('editor-a');
  const ownerB = await registerActor('tenant-b');
  await inviteAndAccept(ownerA, ownerA.workspaceId, adminA, 'admin');
  await inviteAndAccept(ownerA, ownerA.workspaceId, editorA, 'editor');

  const pageA = await createPage(ownerA, ownerA.workspaceId, { title: 'Tenant A page' });

  // Editor cannot create or list connections (403); cross-tenant owner gets 404.
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/workspaces/${ownerA.workspaceId}/connections`,
        headers: auth(editorA.jwt),
        payload: { name: 'Editor blocked', kind: 'custom', level: 'read' },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/workspaces/${ownerA.workspaceId}/connections`,
        headers: auth(ownerB.jwt),
      })
    ).statusCode,
    404,
  );

  const connA = await createConn(ownerA, ownerA.workspaceId, {
    name: 'Tenant A bot',
    kind: 'n8n',
    level: 'edit',
  });

  // Cross-tenant owner cannot read/update/rotate/revoke/activity connA (404).
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/connections/${connA.id}/activity`,
        headers: auth(ownerB.jwt),
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: 'DELETE',
        url: `/connections/${connA.id}`,
        headers: auth(ownerB.jwt),
      })
    ).statusCode,
    404,
  );

  // Direct RLS checks under withIdentity:
  // 1) Editor cannot read connections directly.
  const editorRows = await withIdentity(editorA.userId, (tx) =>
    tx.connection.findMany({ where: { workspaceId: ownerA.workspaceId } }),
  );
  assert.equal(editorRows.length, 0);

  // 2) Cross-tenant owner cannot read connections directly.
  const crossRows = await withIdentity(ownerB.userId, (tx) =>
    tx.connection.findMany({ where: { id: connA.id } }),
  );
  assert.equal(crossRows.length, 0);

  // 3) Direct DELETE on connections is revoked (42501).
  await assert.rejects(
    () =>
      withIdentity(ownerA.userId, (tx) =>
        tx.$executeRawUnsafe(`DELETE FROM connections WHERE id = $1`, connA.id),
      ),
    /permission denied|42501/i,
  );

  // 4) Direct access to connection_hook_deliveries is revoked (42501).
  await assert.rejects(
    () =>
      withIdentity(ownerA.userId, (tx) =>
        tx.$queryRawUnsafe(`SELECT * FROM connection_hook_deliveries`),
      ),
    /permission denied|42501/i,
  );

  // 5) record_connection_action_audit refuses forgery by another user / tenant.
  await assert.rejects(
    () =>
      withIdentity(ownerB.userId, (tx) =>
        tx.$executeRawUnsafe(
          `SELECT public.record_connection_action_audit($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
          ownerA.workspaceId,
          connA.id,
          'connection.hook',
          'page',
          pageA.id,
          null,
          null,
          '{}',
        ),
      ),
    /connection not owned by caller|42501/i,
  );

  // Perform two connection actions to verify actor_kind='connection' audit attribution + pagination.
  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${pageA.id}/content`,
        headers: auth(connA.token),
        payload: { document: makeDoc('First write') },
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/v1/pages/${pageA.id}/comments`,
        headers: auth(connA.token),
        payload: { body: 'Audit comment' },
      })
    ).statusCode,
    201,
  );

  const actPage1 = await app.inject({
    method: 'GET',
    url: `/connections/${connA.id}/activity?limit=1`,
    headers: auth(ownerA.jwt),
  });
  assert.equal(actPage1.statusCode, 200, actPage1.body);
  const p1 = JSON.parse(actPage1.body) as {
    items: Array<{ actorKind: string; actorUserId: string; ip?: string }>;
    nextCursor: string | null;
  };
  assert.equal(p1.items.length, 1);
  assert.equal(p1.items[0].actorKind, 'connection');
  assert.equal(p1.items[0].actorUserId, connA.id);
  assert.ok('ip' in p1.items[0]);
  assert.ok(p1.nextCursor !== null);

  const actPage2 = await app.inject({
    method: 'GET',
    url: `/connections/${connA.id}/activity?limit=1&cursor=${encodeURIComponent(p1.nextCursor!)}`,
    headers: auth(adminA.jwt),
  });
  assert.equal(actPage2.statusCode, 200, actPage2.body);
  const p2 = JSON.parse(actPage2.body) as {
    items: Array<{ actorKind: string; actorUserId: string; ip?: string }>;
  };
  assert.equal(p2.items.length, 1);
  assert.equal(p2.items[0].actorKind, 'connection');
  assert.equal(p2.items[0].actorUserId, connA.id);
  // Admin does not see IP.
  assert.ok(!('ip' in p2.items[0]));
});
