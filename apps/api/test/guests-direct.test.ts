// Guests: the two exported service entry points that no HTTP route calls since the uniform-invite change (dedbccb):
// sendGuestShareMail (the grant-scoped share notice) and grantGuest without a caller transaction (it opens its own,
// flushes the page's live edits first and applies the role change to live sockets after commit). Both stay part of
// the module's contract, so they are driven directly here. This file replaces the collab hooks with recorders; node
// --test runs every test file in its own process, so no other file sees them.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { decodeQuotedPrintable, startFakeSmtp } from './fake-smtp.ts';
import {
  CollabFlushError,
  registerPermissionInvalidators,
  registerRoomFlusher,
  registerUserPageRevoker,
} from '../src/collab/invalidate.ts';
import { grantGuest, sendGuestShareMail } from '../src/guests/service.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  createPage,
  inviteNewGuest,
  registerActor,
} from './guests-helpers.ts';
import { buildApp } from '../src/app.ts';

process.env.JOTBURY_GUESTS = '1';

const MAIL_KEYS = ['MAIL_HOST', 'MAIL_PORT', 'MAIL_SECURE', 'MAIL_INSECURE_TEST', 'PUBLIC_BASE_URL'] as const;
const BASE = 'https://jotbury.example.test';

let app: App;
let superC: pg.Client;
let owner: Actor;

const flushed: string[] = [];
const revoked: Array<{ pageId: string; userId: string; reason: string }> = [];
const rechecked: string[] = [];
let flushFailure: Error | null = null;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  // Recorders in place of the room hooks rooms.ts registers (registered after buildApp so they win).
  registerRoomFlusher(async (pageId) => {
    flushed.push(pageId);
    if (flushFailure) throw flushFailure;
  });
  registerUserPageRevoker((pageId, userId, reason) => {
    revoked.push({ pageId, userId, reason });
  });
  registerPermissionInvalidators({
    onWorkspaceUserChange: () => {},
    onPageAccessChange: async (pageId) => {
      rechecked.push(pageId);
    },
  });
  owner = await registerActor(app, 'direct-owner');
});

after(async () => {
  await app.close();
  await superC.end();
});

beforeEach(() => {
  flushed.length = 0;
  revoked.length = 0;
  rechecked.length = 0;
  flushFailure = null;
});

const ctx = { ip: '127.0.0.1', requestId: 'direct-test' };

async function grantRole(pageId: string, userId: string): Promise<string | null> {
  const { rows } = await superC.query<{ role: string }>(
    `SELECT role FROM page_permissions WHERE page_id = $1 AND user_id = $2`,
    [pageId, userId],
  );
  return rows[0]?.role ?? null;
}

async function withMailEnv<T>(env: Partial<Record<(typeof MAIL_KEYS)[number], string>>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of MAIL_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const k of MAIL_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('sendGuestShareMail mails the granted guest a share notice that links the page, and sends nothing without a public base URL', async () => {
  const pageId = await createPage(app, owner, 'Direct mail page');
  const guest = await inviteNewGuest(app, superC, owner, pageId, 'viewer', 'direct-mail');
  assert.equal(await grantRole(pageId, guest.userId), 'viewer');
  const smtp = await startFakeSmtp();
  try {
    const smtpEnv = { MAIL_HOST: smtp.host, MAIL_PORT: String(smtp.port), MAIL_SECURE: 'false', MAIL_INSECURE_TEST: 'true' };
    // No PUBLIC_BASE_URL: no link can be built, so nothing is sent even though mail is configured.
    const none = await withMailEnv(smtpEnv, () => sendGuestShareMail(owner.userId, pageId, guest.userId, owner.workspaceId!));
    assert.deepEqual(none, { sent: false });
    assert.equal(smtp.messages.length, 0, 'nothing reaches the mail server without a base URL');

    const sent = await withMailEnv({ ...smtpEnv, PUBLIC_BASE_URL: BASE }, () =>
      sendGuestShareMail(owner.userId, pageId, guest.userId, owner.workspaceId!),
    );
    assert.equal(sent.sent, true);
    assert.equal(smtp.messages.length, 1);
    const msg = smtp.messages[0];
    assert.deepEqual(msg.rcptTo, [guest.email], 'only the guest receives it');
    assert.equal(msg.headers.subject, `${owner.name} shared Direct mail page on Jotbury`);
    const body = decodeQuotedPrintable(msg.body);
    assert.ok(body.includes(`${BASE}/?page=${encodeURIComponent(pageId)}`), 'the notice links the shared page');
    assert.ok(body.includes(`${BASE}/settings/notifications`), 'and the notification preferences');
    const outbox = await superC.query<{ template: string; status: string }>(
      `SELECT template, status FROM email_outbox WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [owner.workspaceId],
    );
    assert.deepEqual(outbox.rows[0], { template: 'share_notice', status: 'sent' });
  } finally {
    await smtp.close();
  }
});

test('grantGuest without a caller transaction flushes live edits, grants in its own transaction and applies role changes to live sockets after commit', async () => {
  const pageId = await createPage(app, owner, 'Direct grant page');
  const target = await registerActor(app, 'direct-target');

  const first = await grantGuest(owner.userId, pageId, target.userId, 'editor', ctx);
  assert.deepEqual(first, { created: true, workspaceId: owner.workspaceId, previousRole: null });
  assert.deepEqual(flushed, [pageId], 'the live edits were flushed before the grant');
  assert.equal(await grantRole(pageId, target.userId), 'editor');
  const guestRow = await superC.query(`SELECT 1 FROM workspace_guests WHERE workspace_id = $1 AND user_id = $2`, [
    owner.workspaceId,
    target.userId,
  ]);
  assert.equal(guestRow.rowCount, 1, 'the account became a guest of the workspace');
  const auditRow = await superC.query<{ meta: { event: string; role: string } }>(
    `SELECT meta FROM audit_log WHERE target_id = $1 AND actor_user_id = $2 AND meta->>'granteeId' = $3 ORDER BY created_at DESC LIMIT 1`,
    [pageId, owner.userId, target.userId],
  );
  assert.equal(auditRow.rows[0].meta.event, 'guest.added');
  assert.equal(revoked.length + rechecked.length, 0, 'a first grant touches no live socket');

  // A downgrade hard-closes the guest's sockets on the page.
  const down = await grantGuest(owner.userId, pageId, target.userId, 'viewer', ctx);
  assert.deepEqual(down, { created: false, workspaceId: owner.workspaceId, previousRole: 'editor' });
  assert.equal(await grantRole(pageId, target.userId), 'viewer');
  assert.deepEqual(revoked, [{ pageId, userId: target.userId, reason: 'access_changed' }]);
  assert.deepEqual(rechecked, []);

  // An upgrade re-checks the page's live sockets instead.
  revoked.length = 0;
  const up = await grantGuest(owner.userId, pageId, target.userId, 'commenter', ctx);
  assert.equal(up.previousRole, 'viewer');
  assert.equal(await grantRole(pageId, target.userId), 'commenter');
  assert.deepEqual(revoked, []);
  assert.deepEqual(rechecked, [pageId]);

  // The same role again changes nothing live.
  rechecked.length = 0;
  const same = await grantGuest(owner.userId, pageId, target.userId, 'commenter', ctx);
  assert.equal(same.previousRole, 'commenter');
  assert.deepEqual(revoked, []);
  assert.deepEqual(rechecked, []);

  // A database refusal is mapped inside the own-transaction path too (the caller cannot grant themselves).
  await assert.rejects(grantGuest(owner.userId, pageId, owner.userId, 'viewer', ctx), { name: 'GuestRuleError' });
});

test('grantGuest without a caller transaction: a failed flush refuses a first guest grant and rolls it back, but not a change on a page guests already reach', async () => {
  const fresh = await createPage(app, owner, 'Direct flush fails');
  const target = await registerActor(app, 'direct-flush');
  flushFailure = new CollabFlushError();
  await assert.rejects(grantGuest(owner.userId, fresh, target.userId, 'viewer', ctx), (e: unknown) => e === flushFailure);
  assert.deepEqual(flushed, [fresh]);
  assert.equal(await grantRole(fresh, target.userId), null, 'no grant was written');
  const guestRow = await superC.query(`SELECT 1 FROM workspace_guests WHERE workspace_id = $1 AND user_id = $2`, [
    owner.workspaceId,
    target.userId,
  ]);
  assert.equal(guestRow.rowCount, 0, 'the account did not become a guest');
  assert.equal(revoked.length + rechecked.length, 0, 'nothing live was touched');

  // The page already reaches a guest: nothing is rebuilt, so the flush failure does not block the change.
  flushFailure = null;
  const reached = await createPage(app, owner, 'Direct flush reached');
  const existing = await inviteNewGuest(app, superC, owner, reached, 'editor', 'direct-reached');
  flushFailure = new CollabFlushError();
  flushed.length = 0;
  const r = await grantGuest(owner.userId, reached, existing.userId, 'viewer', ctx);
  assert.deepEqual(r, { created: false, workspaceId: owner.workspaceId, previousRole: 'editor' });
  assert.deepEqual(flushed, [reached]);
  assert.equal(await grantRole(reached, existing.userId), 'viewer');
  assert.deepEqual(revoked, [{ pageId: reached, userId: existing.userId, reason: 'access_changed' }]);
});
