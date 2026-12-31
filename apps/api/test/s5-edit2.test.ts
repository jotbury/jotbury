import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { flushMailJobs } from '../src/mail/notify.ts';
import { startFakeSmtp } from './fake-smtp.ts';
import { type Role } from '../src/permissions.ts';
import { ensureRls } from './helpers/rls.ts';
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

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

interface Actor {
  userId: string;
  email: string;
  name: string;
  token: string;
  workspaceId: string;
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `s5-${label}-${uniq}@example.com`;
  const name = `S5 ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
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

async function createPageAs(
  app: App,
  actor: Actor,
  workspaceId: string,
  title: string,
  opts?: { visibility?: 'workspace' | 'private' },
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: opts?.visibility ? `/workspaces/${workspaceId}/pages` : '/pages',
    headers: auth(actor.token),
    payload: opts?.visibility ? { title, visibility: opts.visibility } : { workspaceId, title },
  });
  assert.equal(res.statusCode, 200, `createPage ${title}: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

let app: App;
let superC: pg.Client;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);

  app = buildApp();
  await app.ready();
});

after(async () => {
  await flushMailJobs();
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('sanitiser validates callout, columns, tableOfContents, and mentions on auth and share paths', async () => {
  const owner = await registerActor(app, 'san-owner');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Sanitiser Page');
  const validUuid = '11111111-1111-4111-8111-111111111111';
  const longLabel = 'x'.repeat(250);

  const doc = {
    type: 'doc',
    content: [
      // Legacy callout without attrs -> defaults
      { type: 'callout', content: [{ type: 'text', text: 'legacy' }] },
      // Callout with valid & invalid attrs
      {
        type: 'callout',
        attrs: {
          icon: '🔥',
          color: 'blue',
          blockColor: { text: 'red', background: 'yellow', evil: 'bad' },
          onclick: 'alert(1)',
        },
        content: [{ type: 'text', text: 'styled' }],
      },
      // Callout with hostile icon & color -> fallback
      {
        type: 'callout',
        attrs: { icon: '<script>', color: 'javascript:alert(1)', blockColor: 'not-a-color' },
        content: [{ type: 'text', text: 'sanitized' }],
      },
      // Valid 2-column layout with nested columnList stripped
      {
        type: 'columnList',
        content: [
          {
            type: 'column',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'col1' }] },
              {
                type: 'columnList',
                content: [
                  { type: 'column', content: [{ type: 'paragraph' }] },
                  { type: 'column', content: [{ type: 'paragraph' }] },
                ],
              },
            ],
          },
          {
            type: 'column',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'col2' }] }],
          },
          // Non-column child inside columnList should be dropped
          { type: 'paragraph', content: [{ type: 'text', text: 'stray' }] },
        ],
      },
      // Invalid 1-column columnList -> dropped
      {
        type: 'columnList',
        content: [{ type: 'column', content: [{ type: 'paragraph' }] }],
      },
      // Table of contents -> attrs stripped
      { type: 'tableOfContents', attrs: { evil: true } },
      // Mentions: valid & invalid
      {
        type: 'paragraph',
        content: [
          { type: 'mention', attrs: { kind: 'user', id: validUuid, label: longLabel, extra: 1 } },
          { type: 'mention', attrs: { kind: 'page', id: validUuid, label: 'Linked' } },
          { type: 'mention', attrs: { kind: 'date', id: '2026-11-21', label: 'Today' } },
          { type: 'mention', attrs: { kind: 'user', id: 'not-a-uuid', label: 'bad' } },
          { type: 'mention', attrs: { kind: 'date', id: '2026-02-30', label: 'bad date' } },
          { type: 'mention', attrs: { kind: 'evil', id: validUuid, label: 'bad kind' } },
        ],
      },
    ],
  };

  const res = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(res.statusCode, 200, res.body);
  const created = JSON.parse(res.body) as { id: string; position: string; content: string };
  const saved = JSON.parse(created.content) as { type: string; content: Array<Record<string, unknown>> };

  assert.equal(saved.content.length, 6);
  // 0: legacy callout
  assert.deepEqual(saved.content[0].attrs, { icon: '💡', color: null });
  // 1: styled callout
  assert.deepEqual(saved.content[1].attrs, {
    icon: '🔥',
    color: 'blue',
    blockColor: { text: 'red', background: 'yellow' },
  });
  // 2: hostile callout
  assert.deepEqual(saved.content[2].attrs, { icon: '💡', color: null });
  // 3: columnList (2 columns, nested columnList & stray paragraph stripped)
  const colList = saved.content[3] as { type: string; content: Array<{ type: string; content: unknown[] }> };
  assert.equal(colList.type, 'columnList');
  assert.equal(colList.content.length, 2);
  assert.equal(colList.content[0].content.length, 1);
  // 4: tableOfContents (no attrs)
  assert.deepEqual(saved.content[4], { type: 'tableOfContents' });
  // 5: mentions (3 valid kept, 3 invalid dropped)
  const p = saved.content[5] as { type: string; content: Array<{ type: string; attrs: Record<string, unknown> }> };
  assert.equal(p.content.length, 3);
  assert.equal((p.content[0].attrs.label as string).length, 200);
  assert.equal(p.content[1].attrs.kind, 'page');
  assert.equal(p.content[2].attrs.kind, 'date');
  assert.equal(p.content[2].attrs.id, '2026-11-21');

  // Verify anonymous share write path applies the exact same sanitiser
  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token: shareToken } = JSON.parse(shareRes.body) as { token: string };

  const pubWrite = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: {
      blockId: created.id,
      position: created.position,
      type: 'doc',
      content: JSON.stringify(doc),
    },
  });
  assert.equal(pubWrite.statusCode, 200, pubWrite.body);
  const pubSaved = JSON.parse((JSON.parse(pubWrite.body) as { content: string }).content) as {
    content: Array<Record<string, unknown>>;
  };
  assert.equal(pubSaved.content.length, 6);
  assert.deepEqual(pubSaved.content[2].attrs, { icon: '💡', color: null });
});

test('doc_mention notifications: add, deduplicate, remove+readd, self-ignore, non-member, private page, preference opt-out, email', async () => {
  const smtp = await startFakeSmtp();
  const prevEnv = {
    MAIL_HOST: process.env.MAIL_HOST,
    MAIL_PORT: process.env.MAIL_PORT,
    MAIL_FROM: process.env.MAIL_FROM,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
  };
  process.env.MAIL_HOST = '127.0.0.1';
  process.env.MAIL_PORT = String(smtp.port);
  process.env.MAIL_FROM = 'Jotbury <noreply@jotbury.test>';
  process.env.PUBLIC_BASE_URL = 'https://jotbury.test';

  try {
    const owner = await registerActor(app, 'not-owner');
    const editor = await registerActor(app, 'not-editor');
    const viewer = await registerActor(app, 'not-viewer');
    const outsider = await registerActor(app, 'not-outsider');

    await inviteAndAccept(app, owner, owner.workspaceId, editor, 'editor');
    await inviteAndAccept(app, owner, owner.workspaceId, viewer, 'viewer');

    const sharedPageId = await createPageAs(app, owner, owner.workspaceId, 'Team Doc');
    const privatePageId = await createPageAs(app, owner, owner.workspaceId, 'Secret Doc', { visibility: 'private' });

    const makeDoc = (userIds: string[]) =>
      JSON.stringify({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: userIds.map((id) => ({
              type: 'mention',
              attrs: { kind: 'user', id, label: 'Member' },
            })),
          },
        ],
      });

    // 1. Create doc with self-mention, editor, outsider, and hostile non-UUID
    const createRes = await app.inject({
      method: 'POST',
      url: '/blocks',
      headers: auth(owner.token),
      payload: {
        pageId: sharedPageId,
        type: 'doc',
        content: JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'mention', attrs: { kind: 'user', id: owner.userId, label: 'Self' } },
                { type: 'mention', attrs: { kind: 'user', id: editor.userId, label: 'Editor' } },
                { type: 'mention', attrs: { kind: 'user', id: outsider.userId, label: 'Outsider' } },
                { type: 'mention', attrs: { kind: 'user', id: 'hostile-id', label: 'Hostile' } },
              ],
            },
          ],
        }),
      },
    });
    assert.equal(createRes.statusCode, 200, createRes.body);
    const block = JSON.parse(createRes.body) as { id: string };

    // Only editor should be notified (not self, not outsider, not hostile)
    const edNotifs1 = await app.inject({ method: 'GET', url: '/notifications', headers: auth(editor.token) });
    assert.equal(edNotifs1.statusCode, 200);
    assert.equal((JSON.parse(edNotifs1.body) as { items: unknown[] }).items.length, 1);

    const ownNotifs = await app.inject({ method: 'GET', url: '/notifications', headers: auth(owner.token) });
    assert.equal((JSON.parse(ownNotifs.body) as { items: unknown[] }).items.length, 0);

    const outNotifs = await app.inject({ method: 'GET', url: '/notifications', headers: auth(outsider.token) });
    assert.equal((JSON.parse(outNotifs.body) as { items: unknown[] }).items.length, 0);

    await flushMailJobs();
    assert.equal(smtp.messages.filter((m) => m.rcptTo.some((r) => r.includes(editor.email)) && /mentioned you in/.test(m.headers.subject ?? '')).length, 1);

    // 2. Re-saving with the same mention must NOT notify again
    const resaveRes = await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(owner.token),
      payload: { content: makeDoc([editor.userId]) },
    });
    assert.equal(resaveRes.statusCode, 200, resaveRes.body);
    const edNotifs2 = await app.inject({ method: 'GET', url: '/notifications', headers: auth(editor.token) });
    assert.equal((JSON.parse(edNotifs2.body) as { items: unknown[] }).items.length, 1);

    // 3. Removing and re-adding within 10 minutes is deduped (still 1 notification)
    await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(owner.token),
      payload: { content: makeDoc([]) },
    });
    await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(owner.token),
      payload: { content: makeDoc([editor.userId]) },
    });
    const edNotifs3 = await app.inject({ method: 'GET', url: '/notifications', headers: auth(editor.token) });
    assert.equal((JSON.parse(edNotifs3.body) as { items: unknown[] }).items.length, 1);

    // Backdating the notification by 11 minutes allows a new notification on remove+readd.
    await superC.query(
      `UPDATE notifications SET created_at = created_at - interval '11 minutes'
        WHERE workspace_id = $1 AND page_id = $2 AND user_id = $3 AND kind = 'doc_mention'`,
      [owner.workspaceId, sharedPageId, editor.userId],
    );
    await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(owner.token),
      payload: { content: makeDoc([]) },
    });
    await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(owner.token),
      payload: { content: makeDoc([editor.userId]) },
    });
    const edNotifs4 = await app.inject({ method: 'GET', url: '/notifications', headers: auth(editor.token) });
    assert.equal((JSON.parse(edNotifs4.body) as { items: unknown[] }).items.length, 2);

    // 4. Mentioning a viewer on a PRIVATE page they cannot read must NOT notify them
    await app.inject({
      method: 'POST',
      url: '/blocks',
      headers: auth(owner.token),
      payload: { pageId: privatePageId, type: 'doc', content: makeDoc([viewer.userId]) },
    });
    const vwNotifs = await app.inject({ method: 'GET', url: '/notifications', headers: auth(viewer.token) });
    assert.equal((JSON.parse(vwNotifs.body) as { items: unknown[] }).items.length, 0);

    // 5. Notification preference switch for doc_mention
    const prefsRes = await app.inject({
      method: 'GET',
      url: '/notification-preferences',
      headers: auth(viewer.token),
    });
    assert.equal(prefsRes.statusCode, 200, prefsRes.body);
    const prefs = JSON.parse(prefsRes.body) as { kinds: Array<{ kind: string; enabled: boolean }> };
    const docMentionPref = prefs.kinds.find((k) => k.kind === 'doc_mention');
    assert.ok(docMentionPref);
    assert.equal(docMentionPref.enabled, true);

    const disableRes = await app.inject({
      method: 'PUT',
      url: '/notification-preferences/doc_mention',
      headers: auth(viewer.token),
      payload: { enabled: false },
    });
    assert.equal(disableRes.statusCode, 200, disableRes.body);
    assert.equal((JSON.parse(disableRes.body) as { enabled: boolean }).enabled, false);

    // Mention viewer on sharedPageId -> in-app notification created, email suppressed
    const mentionMails = () => smtp.messages.filter((m) => /mentioned you in/.test(m.headers.subject ?? '')).length;
    const mailCountBefore = mentionMails();
    await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(owner.token),
      payload: { content: makeDoc([editor.userId, viewer.userId]) },
    });
    await flushMailJobs();
    const vwNotifs2 = await app.inject({ method: 'GET', url: '/notifications', headers: auth(viewer.token) });
    assert.equal((JSON.parse(vwNotifs2.body) as { items: unknown[] }).items.length, 1);
    assert.equal(mentionMails(), mailCountBefore);

    // 6. Role & auth guards on block write
    const viewerWrite = await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(viewer.token),
      payload: { content: makeDoc([]) },
    });
    assert.equal(viewerWrite.statusCode, 403);

    const unauthWrite = await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      payload: { content: makeDoc([]) },
    });
    assert.equal(unauthWrite.statusCode, 401);

    const crossTenantWrite = await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(outsider.token),
      payload: { content: makeDoc([]) },
    });
    assert.equal(crossTenantWrite.statusCode, 404);
  } finally {
    await smtp.close();
    if (prevEnv.MAIL_HOST === undefined) delete process.env.MAIL_HOST;
    else process.env.MAIL_HOST = prevEnv.MAIL_HOST;
    if (prevEnv.MAIL_PORT === undefined) delete process.env.MAIL_PORT;
    else process.env.MAIL_PORT = prevEnv.MAIL_PORT;
    if (prevEnv.MAIL_FROM === undefined) delete process.env.MAIL_FROM;
    else process.env.MAIL_FROM = prevEnv.MAIL_FROM;
    if (prevEnv.PUBLIC_BASE_URL === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = prevEnv.PUBLIC_BASE_URL;
  }
});

test('blockColor & toggle-heading attrs survive auth + share round-trip; hostile values & inline column children dropped', async () => {
  const owner = await registerActor(app, 's5fix-san');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Attr Roundtrip');

  const doc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { blockColor: { text: 'blue', background: 'yellow' } },
        content: [{ type: 'text', text: 'colored para' }],
      },
      {
        type: 'paragraph',
        attrs: { blockColor: 'red; background: url(javascript:alert(1))' },
        content: [{ type: 'text', text: 'hostile para' }],
      },
      {
        type: 'heading',
        attrs: { level: 2, collapsible: true, open: false, blockColor: { text: 'purple' } },
        content: [{ type: 'text', text: 'toggle heading' }],
      },
      {
        type: 'heading',
        attrs: { level: 3, collapsible: 'true', open: 'false', blockColor: { background: 'expression(1)' } },
        content: [{ type: 'text', text: 'bad heading' }],
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            attrs: { blockColor: { background: 'green' } },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'li' }] }],
          },
        ],
      },
      {
        type: 'blockquote',
        attrs: { blockColor: { text: 'brown' } },
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quote' }] }],
      },
      // Column with inline text/mention directly under it -> dropped, empty column gets paragraph
      {
        type: 'columnList',
        content: [
          {
            type: 'column',
            content: [
              { type: 'text', text: 'inline under column' },
              { type: 'mention', attrs: { kind: 'date', id: '2026-11-21', label: 'Today' } },
            ],
          },
          {
            type: 'column',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'valid block' }] }],
          },
        ],
      },
    ],
  };

  const res = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(res.statusCode, 200, res.body);
  const created = JSON.parse(res.body) as { id: string; position: string; content: string };

  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token: shareToken } = JSON.parse(shareRes.body) as { token: string };

  const shareWrite = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: {
      blockId: created.id,
      position: created.position,
      type: 'doc',
      content: JSON.stringify(doc),
    },
  });
  assert.equal(shareWrite.statusCode, 200, shareWrite.body);

  for (const bodyStr of [created.content, (JSON.parse(shareWrite.body) as { content: string }).content]) {
    const saved = JSON.parse(bodyStr) as { content: Array<Record<string, unknown>> };
    assert.deepEqual(saved.content[0].attrs, { blockColor: { text: 'blue', background: 'yellow' } });
    assert.equal(saved.content[1].attrs, undefined);
    assert.deepEqual(saved.content[2].attrs, {
      level: 2,
      collapsible: true,
      open: false,
      blockColor: { text: 'purple' },
    });
    assert.deepEqual(saved.content[3].attrs, { level: 3 });
    const li = ((saved.content[4].content as Array<Record<string, unknown>>)[0]);
    assert.deepEqual(li.attrs, { blockColor: { background: 'green' } });
    assert.deepEqual(saved.content[5].attrs, { blockColor: { text: 'brown' } });
    const cols = saved.content[6].content as Array<{ type: string; content: Array<{ type: string }> }>;
    assert.equal(cols.length, 2);
    assert.deepEqual(cols[0].content, [{ type: 'paragraph' }]);
    assert.equal(cols[1].content[0].type, 'paragraph');
  }
});

test('mention email is skipped if recipient loses read access to private page after notification row was created', async () => {
  const { sendDocMentionEmails } = await import('../src/blocks/mentions.ts');
  const smtp = await startFakeSmtp();
  const prevEnv = {
    MAIL_HOST: process.env.MAIL_HOST,
    MAIL_PORT: process.env.MAIL_PORT,
    MAIL_FROM: process.env.MAIL_FROM,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
  };
  process.env.MAIL_HOST = '127.0.0.1';
  process.env.MAIL_PORT = String(smtp.port);
  process.env.MAIL_FROM = 'Jotbury <noreply@jotbury.test>';
  process.env.PUBLIC_BASE_URL = 'https://jotbury.test';

  try {
    const owner = await registerActor(app, 'rev-owner');
    const editor = await registerActor(app, 'rev-editor');
    await inviteAndAccept(app, owner, owner.workspaceId, editor, 'editor');

    const privatePageId = await createPageAs(app, owner, owner.workspaceId, 'Private Revoke', {
      visibility: 'private',
    });

    // Grant editor read access, then revoke it before sendDocMentionEmails runs.
    const grantRes = await app.inject({
      method: 'PUT',
      url: `/pages/${privatePageId}/access/grants`,
      headers: auth(owner.token),
      payload: { userId: editor.userId, role: 'viewer' },
    });
    assert.equal(grantRes.statusCode, 200, grantRes.body);

    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/pages/${privatePageId}/access/grants/${editor.userId}`,
      headers: auth(owner.token),
    });
    assert.equal(revokeRes.statusCode, 200, revokeRes.body);

    await sendDocMentionEmails({
      workspaceId: owner.workspaceId,
      pageId: privatePageId,
      actorUserId: owner.userId,
      pageTitle: 'Private Revoke',
      pendingMails: [{ recipientUserId: editor.userId }],
    });
    await flushMailJobs();

    const mentionMails = smtp.messages.filter((m) => /mentioned you in/.test(m.headers.subject ?? ''));
    assert.equal(mentionMails.length, 0, 'no mention email should be sent after access loss');
  } finally {
    await smtp.close();
    if (prevEnv.MAIL_HOST === undefined) delete process.env.MAIL_HOST;
    else process.env.MAIL_HOST = prevEnv.MAIL_HOST;
    if (prevEnv.MAIL_PORT === undefined) delete process.env.MAIL_PORT;
    else process.env.MAIL_PORT = prevEnv.MAIL_PORT;
    if (prevEnv.MAIL_FROM === undefined) delete process.env.MAIL_FROM;
    else process.env.MAIL_FROM = prevEnv.MAIL_FROM;
    if (prevEnv.PUBLIC_BASE_URL === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = prevEnv.PUBLIC_BASE_URL;
  }
});
