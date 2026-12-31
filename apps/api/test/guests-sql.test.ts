// Guests: the page-pinned SQL helpers (section 10 of the guests design, items 1 and 2), called directly from the
// guest's own database session. Each helper is shown to ALLOW exactly the granted case and DENY every neighbour:
// another page in the same workspace, a weaker role, a locked page, a member caller, and the flag off.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  addMember,
  auth,
  createPage,
  inviteNewGuest,
  paragraph,
  registerActor,
  shareWithGuest,
  sqlAs,
  writeDoc,
} from './guests-helpers.ts';

process.env.JOTBURY_GUESTS = '1';

let app: App;
let superC: pg.Client;
let owner: Actor;
let member: Actor;
let guest: Actor;
let ws: string;
let pV: string; // viewer grant
let pC: string; // commenter grant
let pE: string; // editor grant
let sibling: string; // same workspace, no grant

/** A superuser statement in a transaction with the guest flag set as the API sets it (triggers still fire). */
async function superTx(flagOn: boolean, sql: string, params: unknown[]): Promise<void> {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  try {
    await c.query('BEGIN');
    if (flagOn) await c.query(`SELECT set_config('app.guests_enabled', 'on', true)`);
    await c.query(sql, params);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    await c.end();
  }
}

async function bool(userId: string, sql: string, ...args: unknown[]): Promise<boolean> {
  const rows = await sqlAs<{ ok: boolean }>(userId, `SELECT (${sql}) AS ok`, ...args);
  return rows[0].ok;
}

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  owner = await registerActor(app, 'sql-owner');
  member = await registerActor(app, 'sql-member');
  await addMember(app, owner, member, 'editor');
  ws = owner.workspaceId!;
  pV = await createPage(app, owner, 'SQL viewer page');
  pC = await createPage(app, owner, 'SQL commenter page');
  pE = await createPage(app, owner, 'SQL editor page');
  sibling = await createPage(app, owner, 'SQL sibling');
  for (const p of [pV, pC, pE, sibling]) await writeDoc(app, owner, p, paragraph('x'));
  guest = await inviteNewGuest(app, superC, owner, pV, 'viewer', 'sql');
  assert.equal((await shareWithGuest(app, owner, pC, guest, 'commenter')).statusCode, 200);
  assert.equal((await shareWithGuest(app, owner, pE, guest, 'editor')).statusCode, 200);
});

after(async () => {
  await app.close();
  await superC.end();
});

test('can_guest_read_page / can_guest_comment_page / can_guest_edit_page_content: granted page and role only', async () => {
  const read = (u: string, p: string) => bool(u, `public.can_guest_read_page($1, $2)`, p, ws);
  const comment = (u: string, p: string) => bool(u, `public.can_guest_comment_page($1, $2)`, p, ws);
  const edit = (u: string, p: string) => bool(u, `public.can_guest_edit_page_content($1, $2)`, p, ws);

  // Allow: every granted page is readable; comment needs commenter or editor; edit needs editor.
  assert.deepEqual([await read(guest.userId, pV), await read(guest.userId, pC), await read(guest.userId, pE)], [true, true, true]);
  assert.deepEqual([await comment(guest.userId, pV), await comment(guest.userId, pC), await comment(guest.userId, pE)], [false, true, true]);
  assert.deepEqual([await edit(guest.userId, pV), await edit(guest.userId, pC), await edit(guest.userId, pE)], [false, false, true]);
  // Deny: the ungranted sibling, the right page under the wrong workspace id, and a member (members use the member helpers).
  assert.deepEqual([await read(guest.userId, sibling), await comment(guest.userId, sibling), await edit(guest.userId, sibling)], [false, false, false]);
  assert.equal(await bool(guest.userId, `public.can_guest_read_page($1, $2)`, pE, member.workspaceId!), false);
  assert.deepEqual([await read(member.userId, pE), await comment(member.userId, pE), await edit(member.userId, pE)], [false, false, false]);
  // A locked page: still readable, no longer editable.
  await superC.query(`UPDATE pages SET locked = true WHERE id = $1`, [pE]);
  try {
    assert.equal(await read(guest.userId, pE), true);
    assert.equal(await edit(guest.userId, pE), false);
  } finally {
    await superC.query(`UPDATE pages SET locked = false WHERE id = $1`, [pE]);
  }
  // Flag off: every guest helper closes.
  delete process.env.JOTBURY_GUESTS;
  try {
    assert.deepEqual([await read(guest.userId, pE), await comment(guest.userId, pE), await edit(guest.userId, pE)], [false, false, false]);
  } finally {
    process.env.JOTBURY_GUESTS = '1';
  }
});

test('collab_get_ydoc: a guest loads the stored state of a granted page only', async () => {
  for (const p of [pE, sibling]) {
    await superC.query(
      `INSERT INTO page_ydocs (page_id, state, state_vector, doc_block_version, byte_size, updated_at)
       VALUES ($1, '\\x00'::bytea, NULL, 1, 1, now())
       ON CONFLICT (page_id) DO NOTHING`,
      [p],
    );
  }
  const granted = await sqlAs<{ byte_size: number }>(guest.userId, `SELECT byte_size FROM public.collab_get_ydoc($1)`, pE);
  assert.equal(granted.length, 1, 'allow: granted page');
  const other = await sqlAs<{ byte_size: number }>(guest.userId, `SELECT byte_size FROM public.collab_get_ydoc($1)`, sibling);
  assert.equal(other.length, 0, 'deny: ungranted sibling');
  const asMember = await sqlAs<{ byte_size: number }>(member.userId, `SELECT byte_size FROM public.collab_get_ydoc($1)`, sibling);
  assert.equal(asMember.length, 1, 'members keep the member path');
  await superC.query(`DELETE FROM page_ydocs WHERE page_id = ANY($1::text[])`, [[pE, sibling]]);
});

test('is_workspace_guest and page_has_guest_access: true only for the guest and their pages', async () => {
  assert.equal(await bool(guest.userId, `public.is_workspace_guest($1, $2)`, ws, guest.userId), true);
  assert.equal(await bool(guest.userId, `public.is_workspace_guest($1, $2)`, ws, member.userId), false);
  assert.equal(await bool(guest.userId, `public.is_workspace_guest($1, $2)`, member.workspaceId!, guest.userId), false);
  assert.equal(await bool(owner.userId, `public.page_has_guest_access($1)`, pE), true);
  assert.equal(await bool(owner.userId, `public.page_has_guest_access($1)`, sibling), false);
});

test('guest_database_row_guard: only a guest-reachable page is refused as a database row; flag off it is inert and fails closed', async () => {
  const db = await app.inject({
    method: 'POST',
    url: `/workspaces/${ws}/databases`,
    headers: auth(owner.token),
    payload: { name: 'Row guard DB' },
  });
  assert.equal(db.statusCode, 200, db.body);
  const dbId = (JSON.parse(db.body) as { id: string }).id;
  // Allow: a page no guest can reach becomes a database row.
  const plain = await createPage(app, owner, 'Plain page');
  await superTx(true, `UPDATE pages SET database_id = $2 WHERE id = $1`, [plain, dbId]);
  assert.equal((await superC.query(`SELECT database_id FROM pages WHERE id = $1`, [plain])).rows[0].database_id, dbId);
  // Deny: a guest-reachable page is refused while the flag is on.
  const shared = await createPage(app, owner, 'Shared page');
  await writeDoc(app, owner, shared, paragraph('s'));
  assert.equal((await shareWithGuest(app, owner, shared, guest, 'viewer')).statusCode, 200);
  await assert.rejects(superTx(true, `UPDATE pages SET database_id = $2 WHERE id = $1`, [shared, dbId]), /guest_database_refused/);
  assert.equal((await superC.query(`SELECT database_id FROM pages WHERE id = $1`, [shared])).rows[0].database_id, null);
  // Flag off: the guard is inert, and the guest helpers then fail closed on the converted page.
  await superTx(false, `UPDATE pages SET database_id = $2 WHERE id = $1`, [shared, dbId]);
  assert.equal(await bool(guest.userId, `public.can_guest_read_page($1, $2)`, shared, ws), false);
});
