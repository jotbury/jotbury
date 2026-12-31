// Shared fixtures for the guests test files (the guests design). Not a test file itself.
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

export type App = ReturnType<typeof buildApp>;

export interface Actor {
  userId: string;
  email: string;
  name: string;
  token: string;
  workspaceId: string | null;
}

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

export const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

export function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

export function uniq(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export async function registerActor(app: App, label: string): Promise<Actor> {
  const email = `gst-${label}-${uniq()}@example.com`;
  const name = `G ${label}`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name } });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return { userId: body.user.id, email, name, token: body.accessToken, workspaceId: workspaces[0]?.id ?? null };
}

export async function addMember(app: App, owner: Actor, member: Actor, role: string): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, email: member.email, role },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(member.token), payload: { token } });
  assert.equal(acc.statusCode, 200, acc.body);
}

export async function createPage(
  app: App,
  actor: Actor,
  title: string,
  opts: { visibility?: 'private' | 'workspace'; parentId?: string } = {},
): Promise<string> {
  const res = opts.visibility
    ? await app.inject({
        method: 'POST',
        url: `/workspaces/${actor.workspaceId}/pages`,
        headers: auth(actor.token),
        payload: { title, visibility: opts.visibility, ...(opts.parentId ? { parentId: opts.parentId } : {}) },
      })
    : await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(actor.token),
        payload: { workspaceId: actor.workspaceId, title, ...(opts.parentId ? { parentId: opts.parentId } : {}) },
      });
  assert.equal(res.statusCode, 200, `createPage: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

export async function writeDoc(app: App, actor: Actor, pageId: string, doc: unknown): Promise<{ id: string; version: number }> {
  const blocks = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(actor.token) })).body,
  ) as Array<{ id: string; type: string; version: number }>;
  const existing = blocks.find((b) => b.type === 'doc');
  const res = existing
    ? await app.inject({
        method: 'PATCH',
        url: `/blocks/${existing.id}`,
        headers: auth(actor.token),
        payload: { content: JSON.stringify(doc) },
      })
    : await app.inject({
        method: 'POST',
        url: '/blocks',
        headers: auth(actor.token),
        payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
      });
  assert.equal(res.statusCode, 200, `writeDoc: ${res.body}`);
  return JSON.parse(res.body) as { id: string; version: number };
}

export function paragraph(text: string) {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

/** Share a page with an EXISTING account as a guest (the account is not a member of the page's workspace). */
/** The signed-in account accepts its newest pending guest invite for `pageId` (read from the database: links are only mailed). */
export async function acceptPendingGuestInvite(app: App, guest: Actor, pageId: string) {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  let token: string;
  try {
    const { rows } = await c.query<{ token: string }>(
      `SELECT token FROM invites WHERE lower(email) = lower($1) AND kind = 'guest' AND page_id = $2 AND accepted_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
      [guest.email, pageId],
    );
    token = rows[0].token;
  } finally {
    await c.end();
  }
  return app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(guest.token), payload: { token } });
}

/**
 * Share a page with an existing account as a guest: the manager invites the address (the same uniform invite every
 * address gets) and the account, signed in, accepts it. Returns the invite response, or the acceptance response when
 * the invite went through but the acceptance did not.
 */
export async function shareWithGuest(app: App, manager: Actor, pageId: string, guest: Actor, role: string) {
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/guests`,
    headers: auth(manager.token),
    payload: { email: guest.email, role },
  });
  if (res.statusCode !== 200) return res;
  const acc = await acceptPendingGuestInvite(app, guest, pageId);
  return acc.statusCode === 200 ? res : acc;
}

/** Invite a brand-new address as a guest, read the token from the database, and register through it. */
export async function inviteNewGuest(
  app: App,
  superC: pg.Client,
  manager: Actor,
  pageId: string,
  role: string,
  label = 'new',
): Promise<Actor & { inviteToken: string }> {
  const email = `gst-${label}-${uniq()}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/guests`,
    headers: auth(manager.token),
    payload: { email, role },
  });
  assert.equal(res.statusCode, 200, `invite new guest: ${res.body}`);
  const { rows } = await superC.query<{ token: string }>(
    `SELECT token FROM invites WHERE lower(email) = $1 AND kind = 'guest' ORDER BY created_at DESC LIMIT 1`,
    [email],
  );
  const inviteToken = rows[0].token;
  const acc = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: inviteToken, name: `G ${label}`, password: 'password123' },
  });
  assert.equal(acc.statusCode, 200, `accept guest invite: ${acc.body}`);
  const body = JSON.parse(acc.body) as { accessToken: string; user: { id: string } };
  return { userId: body.user.id, email, name: `G ${label}`, token: body.accessToken, workspaceId: null, inviteToken };
}

export async function sqlAs<T extends Record<string, unknown>>(userId: string, sql: string, ...args: unknown[]): Promise<T[]> {
  return withIdentity(userId, (tx) => tx.$queryRawUnsafe<T[]>(sql, ...args));
}

export async function sqlFailsAs(userId: string, sql: string, ...args: unknown[]): Promise<boolean> {
  try {
    await withIdentity(userId, (tx) => tx.$executeRawUnsafe(sql, ...args));
    return false;
  } catch {
    return true;
  }
}
