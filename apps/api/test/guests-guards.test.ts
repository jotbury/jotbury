// Guests: guard tests that do NOT trust the gate's own allow-list (section 10 of the guests design, item 7).
// The enumeration test in guests-gate.test.ts skips every route that is allow-listed, so widening the allow-list
// would never fail it. These tests pin the allow-list itself and probe the sensitive routes (export, API tokens,
// connections, webhooks, admin, history, access, members) by name: each must answer a guest with the 404 body.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { GUEST_ROUTES, USER_SCOPED_GUEST_ROUTES } from '../src/guests/gate.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  auth,
  createPage,
  inviteNewGuest,
  paragraph,
  registerActor,
  writeDoc,
} from './guests-helpers.ts';

process.env.JOTBURY_GUESTS = '1';

let app: App;
let superC: pg.Client;
let owner: Actor;
let guest: Actor;
let pageG: string;
let blockG: string;

const NOT_FOUND = JSON.stringify({ error: 'not found' });

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  owner = await registerActor(app, 'guard-owner');
  pageG = await createPage(app, owner, 'Guard page');
  blockG = (await writeDoc(app, owner, pageG, paragraph('guard'))).id;
  guest = await inviteNewGuest(app, superC, owner, pageG, 'editor', 'guard');
});

after(async () => {
  await app.close();
  await superC.end();
});

test('the guest allow-lists are exactly the reviewed set (widening them must be a deliberate test change)', () => {
  assert.deepEqual(Object.keys(GUEST_ROUTES).sort(), [
    'GET /blocks/:id/version',
    'GET /files/:id',
    'GET /files/:id/meta',
    'GET /images/:id',
    'GET /pages/:id',
    'GET /pages/:id/ancestors',
    'GET /pages/:id/mention-candidates',
    'GET /pages/:pageId/blocks',
    'GET /pages/:pageId/comments',
    'PATCH /blocks/:id',
    'POST /blocks',
    'POST /collab/ticket',
    'POST /files/:id/stream-url',
    'POST /pages/:id/visit',
    'POST /pages/:pageId/comments',
  ]);
  assert.deepEqual([...USER_SCOPED_GUEST_ROUTES].sort(), [
    'GET /auth/me',
    // Gap 9: the invite page asks whether a link is for the signed-in account (match / no match only).
    'GET /invites/:token/for-me',
    'GET /me/shared-pages',
    'GET /notification-preferences',
    // Gap 9 (review): the caller's own invite notifications, bound to its id and email by definer functions.
    'GET /notifications',
    'GET /workspaces',
    'POST /auth/change-password',
    'POST /guest-invites/accept',
    'POST /invites/accept',
    'POST /notifications/:id/accept',
    'POST /notifications/:id/decline',
    'PUT /notification-preferences/:kind',
  ]);
});

test('a guest gets the 404 body from export, API tokens, connections, webhooks, admin, history, access and members', async () => {
  const ws = owner.workspaceId!;
  const probes: Array<{ method: 'GET' | 'POST' | 'DELETE' | 'PATCH'; url: string; payload?: unknown }> = [
    // Export (the granted page itself, and the whole workspace).
    { method: 'GET', url: `/pages/${pageG}/export` },
    { method: 'GET', url: `/api/pages/${pageG}/export?format=markdown` },
    { method: 'GET', url: `/workspaces/${ws}/export.zip` },
    // API tokens and connections: a guest can neither mint nor list them.
    { method: 'POST', url: `/workspaces/${ws}/tokens`, payload: { name: 't', scopes: ['read'] } },
    { method: 'GET', url: `/workspaces/${ws}/tokens` },
    { method: 'DELETE', url: '/tokens/00000000-0000-4000-8000-000000000009' },
    { method: 'POST', url: `/workspaces/${ws}/connections`, payload: { name: 'c' } },
    { method: 'GET', url: `/workspaces/${ws}/connections` },
    { method: 'GET', url: `/workspaces/${ws}/webhooks` },
    // Instance and workspace administration.
    { method: 'GET', url: '/admin/accounts' },
    { method: 'GET', url: '/admin/mail/status' },
    { method: 'GET', url: `/workspaces/${ws}/audit/export.csv` },
    { method: 'GET', url: `/workspaces/${ws}/members` },
    { method: 'GET', url: `/workspaces/${ws}/guests` },
    // Page metadata and history of the granted page (section 10, items 3 and 5).
    { method: 'GET', url: `/pages/${pageG}/access` },
    { method: 'GET', url: `/pages/${pageG}/versions` },
    // (GET /blocks/:id/version answers {id, version} for the granted doc block only: guests-fixes.test.ts.)
    // Workspace listing (the guest is a member nowhere).
    { method: 'GET', url: `/pages?workspaceId=${ws}` },
    { method: 'GET', url: `/search?workspaceId=${ws}&q=guard` },
  ];
  const leaks: string[] = [];
  for (const p of probes) {
    const res = await app.inject({
      method: p.method,
      url: p.url,
      headers: auth(guest.token),
      ...(p.payload === undefined ? {} : { payload: p.payload as Record<string, unknown> }),
    });
    if (res.statusCode !== 404 || res.body !== NOT_FOUND) leaks.push(`${p.method} ${p.url} -> ${res.statusCode} ${res.body.slice(0, 80)}`);
  }
  assert.deepEqual(leaks, []);
  // The same guest does reach the page itself, so the 404s above are the gate, not a broken fixture.
  const ok = await app.inject({ method: 'GET', url: `/pages/${pageG}`, headers: auth(guest.token) });
  assert.equal(ok.statusCode, 200, ok.body);
});

test('a guest editor\'s REST write is sanitised: script hrefs and event attributes never reach storage', async () => {
  const dirty = {
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { level: 2, onclick: 'alert(1)', style: 'position:fixed' },
        content: [{ type: 'text', text: 'kept heading' }],
      },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'kept link', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)', onmouseover: 'x' } }] },
        ],
      },
    ],
  };
  const res = await app.inject({
    method: 'PATCH',
    url: `/blocks/${blockG}`,
    headers: auth(guest.token),
    payload: { content: JSON.stringify(dirty) },
  });
  assert.equal(res.statusCode, 200, res.body);
  // Read back what was stored (superuser, so nothing in the read path can mask what the write path let through).
  const stored = await superC.query<{ content: string }>(`SELECT content::text AS content FROM blocks WHERE id = $1`, [blockG]);
  const text = stored.rows[0].content;
  assert.match(text, /kept heading/);
  assert.match(text, /kept link/);
  assert.doesNotMatch(text, /javascript:/i);
  assert.doesNotMatch(text, /onclick|onmouseover/i);
  assert.doesNotMatch(text, /position:fixed/);
});
