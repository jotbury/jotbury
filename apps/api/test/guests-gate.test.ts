// Guests: the default-deny authorization pre-handler (section 10 of the guests design, item 7) and the pure
// helpers. The enumeration test walks EVERY registered authenticated route, so a route added later is covered
// automatically: unless it is deliberately allow-listed in src/guests/gate.ts it must answer a guest with 404.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { requireAuth } from '../src/middleware/auth.ts';
import {
  GUEST_ROUTES,
  USER_SCOPED_GUEST_ROUTES,
  guestWriteError,
  missingAsNull,
  normalizeRoute,
  orNotFound,
  resolveTarget,
} from '../src/guests/gate.ts';
import { mapGuestRouteError } from '../src/routes/guests.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import { startFakeSmtp } from './fake-smtp.ts';
import type { FastifyReply } from 'fastify';
import { DEFAULT_GUEST_CAP, guestCap, guestsEnabled } from '../src/guests/config.ts';
import { MailInputError } from '../src/mail/mailer.ts';
import {
  GuestRuleError,
  bestEffortMail,
  sendGuestShareMail,
  docHasGuestUnsafeNodes,
  isDowngrade,
  isGuestCleanDocError,
  mapGuestDbError,
} from '../src/guests/service.ts';
import { ForbiddenError, NotFoundError } from '../src/permissions.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  acceptPendingGuestInvite,
  addMember,
  auth,
  createPage,
  inviteNewGuest,
  paragraph,
  registerActor,
  writeDoc,
} from './guests-helpers.ts';

process.env.JOTBURY_GUESTS = '1';

interface RouteInfo {
  method: string;
  url: string;
  authed: boolean;
  websocket: boolean;
}

let app: App;
let superC: pg.Client;
let owner: Actor;
let member: Actor;
let guest: Actor;
let pageG: string;
let blockG: string;
let commentG: string;
const routes: RouteInfo[] = [];

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  app.addHook('onRoute', (opts) => {
    const pre = opts.preHandler;
    const list = Array.isArray(pre) ? pre : pre ? [pre] : [];
    const methods = Array.isArray(opts.method) ? opts.method : [opts.method];
    for (const m of methods) {
      routes.push({
        method: String(m),
        url: opts.url,
        authed: list.includes(requireAuth as never),
        websocket: Boolean((opts as { websocket?: boolean }).websocket),
      });
    }
  });
  await app.ready();
  owner = await registerActor(app, 'gate-owner');
  member = await registerActor(app, 'gate-member');
  await addMember(app, owner, member, 'editor');
  pageG = await createPage(app, owner, 'Gate page');
  blockG = (await writeDoc(app, owner, pageG, paragraph('gate'))).id;
  const c = await app.inject({ method: 'POST', url: `/pages/${pageG}/comments`, headers: auth(owner.token), payload: { body: 'c' } });
  commentG = (JSON.parse(c.body) as { thread?: { id: string }; id?: string }).id ?? '';
  guest = await inviteNewGuest(app, superC, owner, pageG, 'editor', 'gate');
});

after(async () => {
  await app.close();
  await superC.end();
});

function concreteUrl(url: string): string {
  const route = normalizeRoute(url);
  const first = route.split('/')[1];
  return url.replace(/:([A-Za-z]+)/g, (_m, name: string, offset: number) => {
    const isFirstParam = url.indexOf(':') === offset;
    if (!isFirstParam) return '00000000-0000-4000-8000-000000000001';
    if (first === 'pages' || first === 'rows') return pageG;
    if (first === 'blocks') return blockG;
    if (first === 'comments') return commentG;
    if (first === 'workspaces') return owner.workspaceId!;
    void name;
    return '00000000-0000-4000-8000-000000000002';
  });
}

test('every authenticated route outside the guest allow-list answers a guest with 404', async () => {
  const authed = routes.filter(
    (r) => r.authed && !r.websocket && r.method !== 'HEAD' && !/^\/(api\/)?(v1|mcp)(\/|$)/.test(r.url),
  );
  assert.ok(authed.length > 150, `expected the whole route table, got ${authed.length}`);
  const allowed = new Set([...Object.keys(GUEST_ROUTES), ...USER_SCOPED_GUEST_ROUTES]);
  const leaks: string[] = [];
  let checked = 0;
  for (const r of authed) {
    const key = `${r.method} ${normalizeRoute(r.url)}`;
    if (allowed.has(key)) continue;
    const res = await app.inject({
      method: r.method as 'GET',
      url: concreteUrl(r.url),
      headers: auth(guest.token),
      ...(r.method === 'GET' || r.method === 'DELETE' ? {} : { payload: { pageId: pageG, workspaceId: owner.workspaceId } }),
    });
    checked++;
    if (res.statusCode !== 404 || res.body !== JSON.stringify({ error: 'not found' })) {
      leaks.push(`${key} -> ${res.statusCode} ${res.body.slice(0, 80)}`);
    }
  }
  assert.ok(checked > 140);
  assert.deepEqual(leaks, []);
});

test('the allow-listed routes do answer a guest (so the enumeration above is meaningful)', async () => {
  const ok = await app.inject({ method: 'GET', url: `/api/pages/${pageG}`, headers: auth(guest.token) });
  assert.equal(ok.statusCode, 200);
  const blocks = await app.inject({ method: 'GET', url: `/pages/${pageG}/blocks`, headers: auth(guest.token) });
  assert.equal(blocks.statusCode, 200);
  const ticket = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(guest.token), payload: { pageId: pageG } });
  assert.equal(ticket.statusCode, 200, ticket.body);
  assert.equal(JSON.parse(ticket.body).readOnly, false, 'editor guest gets a writable ticket');
  const me = await app.inject({ method: 'GET', url: '/auth/me', headers: auth(guest.token) });
  assert.equal(me.statusCode, 200);
  const ws = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(guest.token) });
  assert.deepEqual(JSON.parse(ws.body), []);
});

test('guest editor REST writes: create when no doc exists, conflicts, forbidden types, clean-doc and size rules', async () => {
  const empty = await createPage(app, owner, 'Empty guest page');
  const share = await app.inject({
    method: 'POST',
    url: `/pages/${empty}/guests`,
    headers: auth(owner.token),
    payload: { email: guest.email, role: 'editor' },
  });
  assert.equal(share.statusCode, 200, share.body);
  assert.equal((await acceptPendingGuestInvite(app, guest, empty)).statusCode, 200);
  const bad = await app.inject({ method: 'POST', url: '/blocks', headers: auth(guest.token), payload: { pageId: empty, type: 'text' } });
  assert.equal(bad.statusCode, 400);
  const linked = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(guest.token),
    payload: { pageId: empty, type: 'doc', content: JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: pageG } }] }) },
  });
  assert.equal(linked.statusCode, 400);
  const notJson = await app.inject({ method: 'POST', url: '/blocks', headers: auth(guest.token), payload: { pageId: empty, type: 'doc', content: '{nope' } });
  assert.equal(notJson.statusCode, 400);
  const created = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(guest.token),
    payload: { pageId: empty, type: 'doc', content: JSON.stringify(paragraph('first')) },
  });
  assert.equal(created.statusCode, 200, created.body);
  const block = JSON.parse(created.body) as { id: string; version: number };
  const again = await app.inject({ method: 'POST', url: '/blocks', headers: auth(guest.token), payload: { pageId: empty, type: 'doc', content: null } });
  assert.equal(again.statusCode, 409, 'a doc block already exists');
  const stale = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(guest.token),
    payload: { content: JSON.stringify(paragraph('stale')), baseVersion: block.version + 5 },
  });
  assert.equal(stale.statusCode, 409);
  const forced = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(guest.token),
    payload: { content: JSON.stringify(paragraph('forced')), baseVersion: block.version + 5, force: true },
  });
  assert.equal(forced.statusCode, 200);
  const extra = await app.inject({ method: 'PATCH', url: `/blocks/${block.id}`, headers: auth(guest.token), payload: { content: null, props: { x: 1 } } });
  assert.equal(extra.statusCode, 400, 'only content/baseVersion/force are accepted');
  const deep = { type: 'doc', content: [] as unknown[] };
  let cur: { type: string; content: unknown[] } = deep;
  for (let i = 0; i < 80; i++) {
    const n = { type: 'blockquote', content: [] as unknown[] };
    cur.content.push(n);
    cur = n;
  }
  const tooDeep = await app.inject({ method: 'PATCH', url: `/blocks/${block.id}`, headers: auth(guest.token), payload: { content: JSON.stringify(deep) } });
  assert.equal(tooDeep.statusCode, 400);
  // A locked page is not editable by a guest; a viewer guest cannot create the doc block either.
  await superC.query(`UPDATE pages SET locked = true WHERE id = $1`, [empty]);
  const locked = await app.inject({ method: 'PATCH', url: `/blocks/${block.id}`, headers: auth(guest.token), payload: { content: JSON.stringify(paragraph('l')) } });
  assert.equal(locked.statusCode, 403);
  const lockedCreate = await app.inject({ method: 'POST', url: '/blocks', headers: auth(guest.token), payload: { pageId: empty, type: 'doc' } });
  assert.equal(lockedCreate.statusCode, 403);
  await superC.query(`UPDATE pages SET locked = false WHERE id = $1`, [empty]);
  // A block id on a page the guest cannot read, and a body page they cannot read.
  const other = await createPage(app, owner, 'Not shared');
  const otherBlock = await writeDoc(app, owner, other, paragraph('n'));
  const oth = await app.inject({ method: 'PATCH', url: `/blocks/${otherBlock.id}`, headers: auth(guest.token), payload: { content: null } });
  assert.equal(oth.statusCode, 404);
  const othCreate = await app.inject({ method: 'POST', url: '/blocks', headers: auth(guest.token), payload: { pageId: other, type: 'doc' } });
  assert.equal(othCreate.statusCode, 404);
});

test('a guest\'s reads 404 once the grant is gone (handlers re-check, never trust the gate row alone)', async () => {
  const p = await createPage(app, owner, 'Revoked reads');
  await writeDoc(app, owner, p, paragraph('r'));
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'revoked');
  const keep = await createPage(app, owner, 'Keeps guest row');
  await app.inject({ method: 'POST', url: `/pages/${keep}/guests`, headers: auth(owner.token), payload: { email: g.email, role: 'viewer' } });
  assert.equal((await acceptPendingGuestInvite(app, g, keep)).statusCode, 200);
  await app.inject({ method: 'DELETE', url: `/pages/${p}/access/grants/${g.userId}`, headers: auth(owner.token) });
  for (const [method, url] of [
    ['GET', `/pages/${p}`],
    ['GET', `/pages/${p}/blocks`],
    ['GET', `/pages/${p}/ancestors`],
    ['POST', `/pages/${p}/visit`],
    ['GET', `/pages/${p}/comments`],
    ['POST', `/pages/${p}/comments`],
  ] as const) {
    const res = await app.inject({ method, url, headers: auth(g.token), ...(method === 'POST' ? { payload: { body: 'x' } } : {}) });
    assert.equal(res.statusCode, 404, `${method} ${url}`);
  }
});

test('flag off: a member\'s responses are byte-for-byte the same with and without the flag', async () => {
  const urls = [`/pages/${pageG}`, `/pages/${pageG}/blocks`, `/workspaces`, `/pages/${pageG}/ancestors`, `/pages?workspaceId=${owner.workspaceId}`];
  const on: string[] = [];
  for (const u of urls) on.push((await app.inject({ method: 'GET', url: u, headers: auth(member.token) })).body);
  delete process.env.JOTBURY_GUESTS;
  try {
    for (const [i, u] of urls.entries()) {
      const off = await app.inject({ method: 'GET', url: u, headers: auth(member.token) });
      assert.equal(off.body, on[i], u);
    }
    // And the guest account with the flag off gets today's answers from the routes themselves.
    const t = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(guest.token), payload: { pageId: pageG } });
    assert.equal(t.statusCode, 404);
    assert.deepEqual(JSON.parse(t.body), { error: 'page not found' });
  } finally {
    process.env.JOTBURY_GUESTS = '1';
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers.
// ---------------------------------------------------------------------------------------------------------------

test('resolveTarget: first collection segment, then body.pageId, then a workspaceId; nothing else', () => {
  assert.deepEqual(resolveTarget('/pages/:id', { id: 'p1' }, {}, {}), { kind: 'page', id: 'p1' });
  assert.deepEqual(resolveTarget('/pages/:pageId/blocks', { pageId: 'p2' }, {}, {}), { kind: 'page', id: 'p2' });
  assert.deepEqual(resolveTarget('/rows/:pageId', { pageId: 'r' }, {}, {}), { kind: 'page', id: 'r' });
  assert.deepEqual(resolveTarget('/blocks/:id/version', { id: 'b' }, {}, {}), { kind: 'block', id: 'b' });
  assert.deepEqual(resolveTarget('/workspaces/:id/trash', { id: 'w' }, {}, {}), { kind: 'workspace', id: 'w' });
  assert.deepEqual(resolveTarget('/collab/ticket', {}, {}, { pageId: 'p3' }), { kind: 'page', id: 'p3' });
  assert.deepEqual(resolveTarget('/search', {}, { workspaceId: 'w2' }, undefined), { kind: 'workspace', id: 'w2' });
  assert.deepEqual(resolveTarget('/pages', {}, null, { workspaceId: 'w3' }), { kind: 'workspace', id: 'w3' });
  assert.equal(resolveTarget('/tokens/:id', { id: 't' }, {}, {}), null, 'unknown collections resolve to nothing');
  assert.equal(resolveTarget('/pages/:id', {}, {}, {}), null, 'missing param');
  assert.equal(resolveTarget('/pages/:id', undefined, {}, ['x']), null);
  assert.equal(resolveTarget('/pages/:id', { id: 'x'.repeat(201) }, {}, {}), null, 'absurd ids are ignored');
  assert.equal(resolveTarget('/auth/me', {}, {}, { pageId: 7 }), null);
  assert.equal(normalizeRoute('/api/pages/:id'), '/pages/:id');
  assert.equal(normalizeRoute('/pages/:id'), '/pages/:id');
});

test('docHasGuestUnsafeNodes finds page links and mentions anywhere; unparseable is unsafe', () => {
  assert.equal(docHasGuestUnsafeNodes(''), false);
  assert.equal(docHasGuestUnsafeNodes('{bad'), true);
  assert.equal(docHasGuestUnsafeNodes(JSON.stringify(paragraph('x'))), false);
  assert.equal(docHasGuestUnsafeNodes({ type: 'doc', content: [{ type: 'table', content: [{ type: 'mention' }] }] }), true);
  assert.equal(docHasGuestUnsafeNodes([{ type: 'pageLink' }]), true);
  assert.equal(docHasGuestUnsafeNodes(null), false);
  assert.equal(docHasGuestUnsafeNodes({ type: 7 }), false);
});

test('config: flag and cap parsing', () => {
  const saved = process.env.JOTBURY_GUEST_CAP;
  try {
    delete process.env.JOTBURY_GUEST_CAP;
    assert.equal(guestCap(), DEFAULT_GUEST_CAP);
    process.env.JOTBURY_GUEST_CAP = ' 7 ';
    assert.equal(guestCap(), 7);
    process.env.JOTBURY_GUEST_CAP = '0';
    assert.equal(guestCap(), DEFAULT_GUEST_CAP);
    process.env.JOTBURY_GUEST_CAP = 'lots';
    assert.equal(guestCap(), DEFAULT_GUEST_CAP);
  } finally {
    if (saved === undefined) delete process.env.JOTBURY_GUEST_CAP;
    else process.env.JOTBURY_GUEST_CAP = saved;
  }
  assert.equal(guestsEnabled(), true);
  process.env.JOTBURY_GUESTS = 'true';
  assert.equal(guestsEnabled(), false, 'only the exact value 1 turns it on');
  process.env.JOTBURY_GUESTS = '1';
});

test('mapGuestDbError and friends map database refusals and rethrow the unknown', () => {
  assert.throws(() => mapGuestDbError(new Error('ERROR: guest_cap')), (e) => e instanceof GuestRuleError && /limit/.test(e.message));
  assert.throws(() => mapGuestDbError({ message: 'x', meta: { message: 'guest_is_member' } }), GuestRuleError);
  assert.throws(() => mapGuestDbError(new Error('Code: `42501` forbidden')), ForbiddenError);
  assert.throws(() => mapGuestDbError(new Error('invalid_invite')), NotFoundError);
  assert.throws(() => mapGuestDbError(new Error('guests disabled')), NotFoundError);
  const odd = new Error('something else');
  assert.throws(() => mapGuestDbError(odd), (e) => e === odd);
  assert.throws(() => mapGuestDbError('plain string'), (e) => e === 'plain string');
  assert.equal(isGuestCleanDocError(new Error('P0001 guest_clean_doc')), true);
  assert.equal(isGuestCleanDocError(new Error('other')), false);
  assert.equal(isDowngrade(null, 'viewer'), false);
  assert.equal(isDowngrade('editor', 'viewer'), true);
  assert.equal(isDowngrade('viewer', 'editor'), false);
  assert.equal(isDowngrade('bogus', 'nonsense'), false);
});

test('mail: an existing account and a new address both get the invite link; the caller never does', async () => {
  const keys = ['MAIL_HOST', 'MAIL_PORT', 'MAIL_SECURE', 'MAIL_INSECURE_TEST', 'PUBLIC_BASE_URL'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const smtp = await startFakeSmtp();
  try {
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.test';
    const p = await createPage(app, owner, 'Mail page');
    const existing = await registerActor(app, 'mail-existing');
    const added = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: existing.email, role: 'viewer' } });
    assert.equal(added.statusCode, 200, added.body);
    assert.equal(JSON.parse(added.body).emailSent, true);
    const existingTok = (await superC.query(`SELECT token FROM invites WHERE email = $1 AND page_id = $2`, [existing.email, p])).rows[0]
      .token as string;
    const notice = smtp.messages.find((m) => m.rcptTo.includes(existing.email));
    assert.ok(notice && notice.body.replace(/=\r?\n/g, '').includes(existingTok), 'the existing account gets the invite link');
    assert.ok(!added.body.includes(existingTok), 'and never the caller');
    assert.equal((await acceptPendingGuestInvite(app, existing, p)).statusCode, 200);
    // Changing the role of an existing guest through the grant route sends nothing new.
    smtp.clear();
    await app.inject({ method: 'PUT', url: `/pages/${p}/access/grants`, headers: auth(owner.token), payload: { userId: existing.userId, role: 'editor' } });
    assert.equal(smtp.messages.length, 0);
    const email = `gst-mail-${Date.now()}@example.com`;
    const invited = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email, role: 'commenter' } });
    assert.equal(invited.statusCode, 200);
    assert.equal(JSON.parse(invited.body).emailSent, true);
    const tok = (await superC.query(`SELECT token FROM invites WHERE email = $1`, [email])).rows[0].token as string;
    const inviteMail = smtp.messages.find((m) => m.rcptTo.includes(email));
    assert.ok(inviteMail && inviteMail.body.replace(/=\r?\n/g, '').includes(tok), 'the invite link goes to the mailbox');
    assert.ok(!invited.body.includes(tok), 'and never to the caller');
  } finally {
    await smtp.close();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('best-effort mail, the 404 helpers and the route error mapper rethrow or swallow exactly as documented', async () => {
  assert.deepEqual(await bestEffortMail(async () => ({ sent: true })), { sent: true });
  assert.deepEqual(
    await bestEffortMail(async () => {
      throw new Error('smtp down');
    }),
    { sent: false },
  );
  assert.deepEqual(
    await bestEffortMail(async () => {
      throw new MailInputError('bad header');
    }),
    { sent: false },
  );
  const sent: unknown[] = [];
  const reply = { status: () => ({ send: (b: unknown) => (sent.push(b), 'replied') }) } as unknown as FastifyReply;
  assert.equal(await orNotFound(reply, async () => 7), 7);
  assert.equal(
    await orNotFound(reply, async () => {
      throw new NotFoundError();
    }),
    'replied',
  );
  await assert.rejects(
    orNotFound(reply, async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(missingAsNull(new NotFoundError()), null);
  assert.throws(() => missingAsNull(new Error('x')), /x/);
  assert.equal(mapGuestRouteError(reply, new NotFoundError()), 'replied');
  assert.equal(mapGuestRouteError(reply, new ForbiddenError()), 'replied');
  assert.equal(mapGuestRouteError(reply, new GuestRuleError('r')), 'replied');
  assert.throws(() => mapGuestRouteError(reply, new Error('unknown')), /unknown/);
  // A refused guest write: 'forbidden' -> 403, page gone -> 404, and an unknown database error is NOT swallowed
  // into a 403/404 (it reaches the 500 handler with its original identity).
  const codes: number[] = [];
  const statusReply = {
    status: (c: number) => (codes.push(c), { send: () => 'replied' }),
  } as unknown as FastifyReply;
  assert.equal(guestWriteError(statusReply, new Error('ERROR: forbidden')), 'replied');
  assert.equal(guestWriteError(statusReply, new Error('ERROR: page not found')), 'replied');
  assert.deepEqual(codes, [403, 404]);
  const unknownDbError = new Error('deadlock detected 40P01');
  assert.throws(() => guestWriteError(statusReply, unknownDbError), (e) => e === unknownDbError);
  assert.deepEqual(codes, [403, 404]);
});

test('collab access: a member of another workspace who is a guest here, and a disabled guest', async () => {
  const p = await createPage(app, owner, 'Mixed collab');
  await writeDoc(app, owner, p, paragraph('m'));
  const mixed = await registerActor(app, 'mixed-collab');
  await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: mixed.email, role: 'commenter' } });
  assert.equal((await acceptPendingGuestInvite(app, mixed, p)).statusCode, 200);
  const a = await checkCollabAccess(mixed.userId, p);
  assert.equal(a.allowed, true);
  assert.equal(a.canWrite, false);
  assert.equal(a.workspaceId, owner.workspaceId);
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'disabled');
  await superC.query(`UPDATE users SET disabled_at = now() WHERE id = $1`, [g.userId]);
  assert.equal((await checkCollabAccess(g.userId, p)).allowed, false);
  await superC.query(`UPDATE users SET disabled_at = now() WHERE id = $1`, [mixed.userId]);
  assert.equal((await checkCollabAccess(mixed.userId, p)).allowed, false);
});

test('edge paths: grouped shared pages, edited comments, downgrade through the share box, outsiders, bad bodies', async () => {
  // The guest of this file holds two pages in one workspace: one group, two pages.
  const shared = await app.inject({ method: 'GET', url: '/me/shared-pages', headers: auth(guest.token) });
  const groups = (JSON.parse(shared.body) as { groups: Array<{ pages: unknown[] }> }).groups;
  assert.equal(groups.length, 1);
  assert.ok(groups[0].pages.length >= 2);
  // An edited member comment shows editedAt to the guest.
  const c = await app.inject({ method: 'POST', url: `/pages/${pageG}/comments`, headers: auth(owner.token), payload: { body: 'to edit' } });
  const cid = (JSON.parse(c.body) as { id: string }).id;
  const ed = await app.inject({ method: 'PATCH', url: `/comments/${cid}`, headers: auth(owner.token), payload: { body: 'edited' } });
  assert.equal(ed.statusCode, 200, ed.body);
  const list = await app.inject({ method: 'GET', url: `/pages/${pageG}/comments`, headers: auth(guest.token) });
  const t = (JSON.parse(list.body) as Array<{ id: string; editedAt: string | null }>).find((x) => x.id === cid);
  assert.ok(t?.editedAt);
  // Downgrading an existing guest through POST /pages/:id/guests takes effect when the guest accepts.
  const down = await app.inject({ method: 'POST', url: `/pages/${pageG}/guests`, headers: auth(owner.token), payload: { email: guest.email, role: 'viewer' } });
  assert.equal(down.statusCode, 200, down.body);
  assert.equal((await acceptPendingGuestInvite(app, guest, pageG)).statusCode, 200);
  const page = await app.inject({ method: 'GET', url: `/pages/${pageG}`, headers: auth(guest.token) });
  assert.equal(JSON.parse(page.body).role, 'viewer');
  await app.inject({ method: 'POST', url: `/pages/${pageG}/guests`, headers: auth(owner.token), payload: { email: guest.email, role: 'editor' } });
  assert.equal((await acceptPendingGuestInvite(app, guest, pageG)).statusCode, 200);
  // Someone who is neither a member nor a guest of the workspace.
  const stranger = await registerActor(app, 'stranger');
  const roster = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/guests`, headers: auth(stranger.token) });
  assert.equal(roster.statusCode, 404);
  const rm = await app.inject({ method: 'DELETE', url: `/workspaces/${owner.workspaceId}/guests/${guest.userId}`, headers: auth(stranger.token) });
  assert.equal(rm.statusCode, 404);
  const badAccept = await app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(stranger.token), payload: {} });
  assert.equal(badAccept.statusCode, 400);
  // The guest notice mail is grant-scoped: no current guest grant, no recipient (and nothing sent).
  const saved = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.test';
  try {
    assert.deepEqual(await sendGuestShareMail(owner.userId, pageG, stranger.userId, owner.workspaceId!), { sent: false });
  } finally {
    if (saved === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = saved;
  }
});
