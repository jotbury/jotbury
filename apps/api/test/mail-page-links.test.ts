import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { flushMailJobs } from '../src/mail/notify.ts';
import { TEMPLATES, type RenderedEmail, type TemplateEntry } from '../src/mail/templates.ts';
import { decodeQuotedPrintable, startFakeSmtp, type FakeSmtpServer } from './fake-smtp.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

const ENV_KEYS = [
  'MAIL_HOST',
  'MAIL_PORT',
  'MAIL_SECURE',
  'MAIL_INSECURE_TEST',
  'MAIL_USER',
  'MAIL_PASSWORD',
  'MAIL_FROM',
  'PUBLIC_BASE_URL',
] as const;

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

function saveEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

function configureMailEnv(smtp: { host: string; port: number }): void {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.MAIL_HOST = smtp.host;
  process.env.MAIL_PORT = String(smtp.port);
  process.env.MAIL_SECURE = 'false';
  process.env.MAIL_INSECURE_TEST = 'true';
  process.env.MAIL_USER = 'jotbury-no-reply@example.com';
  process.env.MAIL_PASSWORD = 'smtp-secret-password-links';
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com/';
}

function extractHtmlPart(rawBody: string): string {
  const idx = rawBody.search(/content-type:\s*text\/html/i);
  assert.ok(idx !== -1, 'text/html part present');
  const afterHeader = rawBody.slice(idx);
  const sep = afterHeader.indexOf('\r\n\r\n');
  assert.ok(sep !== -1, 'text/html part has body');
  return decodeQuotedPrintable(afterHeader.slice(sep + 4));
}

async function registerUser(
  app: App,
  name: string,
): Promise<{ token: string; workspaceId: string; userId: string; email: string }> {
  const email = `maillink-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register failed: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: `Bearer ${body.accessToken}` },
  });
  assert.equal(wsRes.statusCode, 200);
  const ws = JSON.parse(wsRes.body) as { id: string }[];
  return { token: body.accessToken, workspaceId: ws[0].id, userId: body.user.id, email };
}

async function addMemberToWorkspace(
  app: App,
  ownerToken: string,
  workspaceId: string,
  role: 'owner' | 'admin' | 'editor' | 'viewer',
  name: string,
): Promise<{ token: string; userId: string; email: string }> {
  const member = await registerUser(app, name);
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { workspaceId, email: member.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite failed: ${inv.body}`);
  const inviteToken = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: { authorization: `Bearer ${member.token}` },
    payload: { token: inviteToken },
  });
  assert.equal(acc.statusCode, 200, `accept invite failed: ${acc.body}`);
  return { token: member.token, userId: member.userId, email: member.email };
}

let app: App;
let superC: pg.Client;
let smtp: FakeSmtpServer;

before(async () => {
  app = buildApp();
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
});

test('comment_mention, comment_reply, doc_mention and share_notice emails link to <base>/page/<pageId>', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Link Owner');
    const teammate = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Link Teammate');

    const pageRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/pages`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { title: 'Deep Link Target', visibility: 'workspace' },
    });
    assert.equal(pageRes.statusCode, 200, pageRes.body);
    const page = JSON.parse(pageRes.body) as { id: string };
    const expectedUrl = `https://jotbury.example.com/page/${encodeURIComponent(page.id)}`;

    // 1. comment_mention email
    smtp.clear();
    const mentionCommentRes = await app.inject({
      method: 'POST',
      url: `/pages/${page.id}/comments`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { body: 'Ping @teammate', mentions: [teammate.userId] },
    });
    assert.equal(mentionCommentRes.statusCode, 200, mentionCommentRes.body);
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [teammate.email]);
    assert.ok(extractHtmlPart(smtp.messages[0].body).includes(expectedUrl), 'comment_mention links to /page/<id>');

    // 2. comment_reply email (teammate replies to owner's top-level comment)
    const rootComment = JSON.parse(mentionCommentRes.body) as { id: string };
    smtp.clear();
    const replyRes = await app.inject({
      method: 'POST',
      url: `/pages/${page.id}/comments`,
      headers: { authorization: `Bearer ${teammate.token}` },
      payload: { body: 'Got it!', parentId: rootComment.id },
    });
    assert.equal(replyRes.statusCode, 200, replyRes.body);
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [owner.email]);
    assert.ok(extractHtmlPart(smtp.messages[0].body).includes(expectedUrl), 'comment_reply links to /page/<id>');

    // 3. doc_mention email (owner mentions teammate in a doc block)
    smtp.clear();
    const docContent = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'mention', attrs: { kind: 'user', id: teammate.userId, label: 'Link Teammate' } },
          ],
        },
      ],
    });
    const blockRes = await app.inject({
      method: 'POST',
      url: '/blocks',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { pageId: page.id, type: 'doc', content: docContent },
    });
    assert.equal(blockRes.statusCode, 200, blockRes.body);
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [teammate.email]);
    assert.ok(extractHtmlPart(smtp.messages[0].body).includes(expectedUrl), 'doc_mention links to /page/<id>');

    // 4. share_notice email ("Open page"): a private page shared with a member of the workspace
    const secret = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/pages`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { title: 'Shared by hand', visibility: 'private' },
    });
    assert.equal(secret.statusCode, 200, secret.body);
    const { id: sharedId } = JSON.parse(secret.body) as { id: string };
    smtp.clear();
    const grant = await app.inject({
      method: 'PUT',
      url: `/pages/${sharedId}/access/grants`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: teammate.userId, role: 'viewer' },
    });
    assert.equal(grant.statusCode, 200, grant.body);
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [teammate.email]);
    assert.ok(
      extractHtmlPart(smtp.messages[0].body).includes(`href="https://jotbury.example.com/page/${encodeURIComponent(sharedId)}"`),
      'share_notice links to /page/<id>',
    );
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

// What apps/web/src/main.tsx knows; anything else opens the start page, whatever the link promised.
const WEB_ADDRESSES = [/^\/$/, /^\/page\/[^/]+$/, /^\/invite\/[^/]+$/, /^\/forgot-password$/, /^\/reset-password$/, /^\/settings\/notifications$/];

test('every link in the sample of every email is an address of the web app, and the server answers it with the web app', async () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-mail-links-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<title>the web app</title>');
  process.env.WEB_DIST = dist;
  const served = buildApp();
  try {
    const seen = new Set<string>();
    for (const [id, template] of Object.entries(TEMPLATES) as [string, TemplateEntry<unknown>][]) {
      const mail: RenderedEmail = template.render(template.fixture);
      for (const [, href] of mail.html.matchAll(/href="([^"]+)"/g)) {
        const { pathname } = new URL(href);
        assert.ok(WEB_ADDRESSES.some((address) => address.test(pathname)), `${id}: ${href}`);
        const answer = await served.inject({ method: 'GET', url: pathname });
        assert.equal(answer.statusCode, 200, `${id}: ${href}`);
        assert.match(answer.body, /the web app/, `${id}: ${href}`);
        seen.add(pathname);
      }
    }
    assert.ok(seen.has('/page/sample-page'), 'links were found');
  } finally {
    delete process.env.WEB_DIST;
    await served.close();
    fs.rmSync(dist, { recursive: true, force: true });
  }
});
