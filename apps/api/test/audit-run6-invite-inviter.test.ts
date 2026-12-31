// Security audit run-6 (2026-12-18), finding jotbury.invites.workspace-invite-outlives-inviter.
//
// The member-removal trigger deleted only the removed member's pending GUEST invites, so an admin about to be removed
// could pre-plant a workspace invite (up to admin) to an address they control and rejoin through it afterwards. Now the
// trigger deletes every pending invite the member created in that workspace, workspace and guest alike, whether the
// member is removed or leaves. Invites created by other members stay.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';
import { SUPER_CFG } from './guests-helpers.ts';
import { ensureRls } from './helpers/rls.ts';

type App = ReturnType<typeof buildApp>;
interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

let app: App;
let superC: pg.Client;
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);
  app = buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `run6-inv-${label}-${uniq}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: `Run6 ${label}` } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{ id: string }>;
  return { userId: body.user.id, email, jwt: body.accessToken, workspaceId: ws[0].id };
}

async function invite(inviter: Actor, workspaceId: string, email: string, role: 'admin' | 'editor') {
  const inv = await app.inject({ method: 'POST', url: '/invites', headers: auth(inviter.jwt), payload: { workspaceId, email, role } });
  assert.equal(inv.statusCode, 200, inv.body);
  return mailedInviteToken(inv);
}

async function accept(invitee: Actor, token: string) {
  return app.inject({ method: 'POST', url: '/invites/accept', headers: auth(invitee.jwt), payload: { token } });
}

async function memberRole(workspaceId: string, userId: string): Promise<string | null> {
  const r = await superC.query<{ role: string }>('SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [workspaceId, userId]);
  return r.rows[0]?.role ?? null;
}

/** Owner O with admin A; A plants a workspace admin invite for alt account B; O also invites C. */
async function plant(label: string) {
  const owner = await registerActor(`${label}-o`);
  const admin = await registerActor(`${label}-a`);
  const alt = await registerActor(`${label}-b`);
  const other = await registerActor(`${label}-c`);
  const w = owner.workspaceId;
  const t = await invite(owner, w, admin.email, 'admin');
  assert.equal((await accept(admin, t)).statusCode, 200);
  const planted = await invite(admin, w, alt.email, 'admin');
  const ownersInvite = await invite(owner, w, other.email, 'editor');
  return { owner, admin, alt, other, w, planted, ownersInvite };
}

test('run-6: removing an admin deletes the workspace invites they created, so their alt account cannot rejoin', async () => {
  const s = await plant('removed');
  const removed = await app.inject({ method: 'DELETE', url: `/workspaces/${s.w}/members/${s.admin.userId}`, headers: auth(s.owner.jwt) });
  assert.ok(removed.statusCode === 200 || removed.statusCode === 204, removed.body);
  const res = await accept(s.alt, s.planted);
  assert.notEqual(res.statusCode, 200, `the planted invite is gone: ${res.body}`);
  assert.equal(await memberRole(s.w, s.alt.userId), null);
  const left = await superC.query('SELECT count(*)::int AS n FROM invites WHERE workspace_id = $1 AND created_by = $2', [s.w, s.admin.userId]);
  assert.equal(left.rows[0].n, 0);
  // Another member's pending invite is untouched.
  assert.equal((await accept(s.other, s.ownersInvite)).statusCode, 200);
  assert.equal(await memberRole(s.w, s.other.userId), 'editor');
});

test('run-6: an admin who leaves takes their pending workspace invites with them', async () => {
  const s = await plant('left');
  const left = await app.inject({ method: 'POST', url: `/workspaces/${s.w}/leave`, headers: auth(s.admin.jwt) });
  assert.ok(left.statusCode === 200 || left.statusCode === 204, left.body);
  const res = await accept(s.alt, s.planted);
  assert.notEqual(res.statusCode, 200, res.body);
  assert.equal(await memberRole(s.w, s.alt.userId), null);
});

test('run-6: an inviter who stays keeps their invites working', async () => {
  const s = await plant('stays');
  assert.equal((await accept(s.alt, s.planted)).statusCode, 200);
  assert.equal(await memberRole(s.w, s.alt.userId), 'admin');
});
