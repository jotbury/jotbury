// A signed hook that the server refused, or did not finish, may be sent again: the sender is told so (503, Retry-After).
// (Review 2026-12-22: the delivery was marked as done before the write, in a step of its own, so the retry got 409
// "duplicate" and the text was lost.) What was written is written once, however often and however close together it comes.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type pg from 'pg';
import { OWN_CONNECTIONS } from './helpers/own-connections.ts';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import { hookDeliveriesUnderWay } from '../src/connections/service.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { signWebhookPayload, signWebhookPayloadV2 } from '../src/webhooks/crypto.ts';
import { type Actor, addMember, type App, auth, createPage, paragraph, registerActor, uniq, writeDoc } from './guests-helpers.ts';
import { openSuper } from './helpers/collab-server.ts';
import { eventually, pageById } from './helpers/collab-room.ts';

let app: App;
let superC: pg.Client;
let owner: Actor;
let savedKey: string | undefined;

before(async () => {
  savedKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  superC = await openSuper();
  app = buildApp();
  owner = await registerActor(app, 'hook-owner');
});

beforeEach(resetHookRateLimiter);

afterEach(async () => {
  setCollabWriterForTest(null);
  clearCollabTicketState();
  await closeAllCollabRooms();
});

after(async () => {
  if (savedKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedKey;
  resetHookRateLimiter();
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

type Level = 'edit' | 'suggest';
type Send = () => Promise<{ status: number; body: string; retryAfter: number }>;

async function connection(level: Level): Promise<{ id: string; signingSecret: string }> {
  const res = await app.inject({ method: 'POST', url: `/workspaces/${owner.workspaceId}/connections`, headers: auth(owner.token), payload: { name: 'Sender', kind: 'custom', level } });
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body);
}

/** One delivery, signed once, `ago` seconds ago; each call sends exactly the same. */
function delivery(conn: { id: string; signingSecret: string }, payload: object, version: 'v1' | 'v2' = 'v2', id: string = crypto.randomUUID(), ago = 0): Send {
  const [body, ts] = [JSON.stringify(payload), String(Math.floor(Date.now() / 1000) - ago)];
  const signature = version === 'v2' ? signWebhookPayloadV2(conn.signingSecret, ts, id, body) : signWebhookPayload(conn.signingSecret, ts, body);
  return async () => {
    const headers = { 'content-type': 'application/json', 'x-jotbury-signature': signature, 'x-jotbury-timestamp': ts, 'x-jotbury-delivery': id };
    const res = await app.inject({ method: 'POST', url: `/hooks/${conn.id}`, headers, payload: body });
    return { status: res.statusCode, body: res.body, retryAfter: Number(res.headers['retry-after']) };
  };
}

/** Those of our own connections that wait for a lock, whoever has waited longest first. */
const waiting = async () =>
  (await superC.query(`SELECT pid, query FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock' ORDER BY query_start`, [OWN_CONNECTIONS])).rows as Array<{ pid: number; query: string }>;

const newText = () => `hooktext${uniq()}x`;

async function page(): Promise<string> {
  const id = await createPage(app, owner, 'Hook target');
  await writeDoc(app, owner, id, paragraph('before'));
  return id;
}

/** How often a text was written: in documents, and as suggestions. */
async function written(text: string): Promise<number> {
  const { rows } = await superC.query(
    `SELECT (SELECT count(*) FROM blocks WHERE content::text LIKE $1) + (SELECT count(*) FROM page_suggestions WHERE proposed_content::text LIKE $1) AS n`,
    [`%${text}%`],
  );
  return Number(rows[0].n);
}

const actions: Array<{ level: Level; status: number; payload: (pageId: string, text: string) => object }> = [
  { level: 'edit', status: 200, payload: (pageId, text) => ({ action: 'append', pageId, document: paragraph(text) }) },
  { level: 'suggest', status: 202, payload: (pageId, text) => ({ action: 'append', pageId, document: paragraph(text) }) },
  { level: 'edit', status: 201, payload: (parentId, text) => ({ action: 'create', parentId, title: 'New', document: paragraph(text) }) },
  { level: 'suggest', status: 202, payload: (parentId, text) => ({ action: 'create', parentId, title: 'New', document: paragraph(text) }) },
];

for (const version of ['v1', 'v2'] as const) {
  test(`refused because live edits cannot be saved right now (signature ${version}): the same delivery is accepted later, once`, async () => {
    const [conn, id, text] = [await connection('edit'), await page(), newText()];
    const editor = await registerActor(app, 'hook-editor');
    await addMember(app, owner, editor, 'editor');
    const [types, sees] = [await pageById(id, owner.workspaceId!).join(editor), await pageById(id, owner.workspaceId!).join(owner)];
    setCollabWriterForTest({ materializeDoc: () => Promise.reject(new Error('projector down')) });
    types.type('live');
    await eventually('the live word is accepted', () => sees.text().includes('live'));
    const send = delivery(conn, actions[0].payload(id, text), version);
    const refused = await send();
    assert.equal(refused.status, 503, refused.body);
    assert.ok(refused.retryAfter > 0);
    assert.equal(await written(text), 0);
    setCollabWriterForTest(null);
    const accepted = await send();
    assert.equal(accepted.status, 200, accepted.body);
    assert.match(accepted.body, /live/);
    assert.equal((await send()).status, 409);
    assert.equal(await written(text), 1);
  });
}

for (const version of ['v1', 'v2'] as const) {
  test(`a sender that signs its retry anew, with the same delivery id (signature ${version}): written once`, async () => {
    const [conn, id, text, deliveryId] = [await connection('edit'), await page(), newText(), crypto.randomUUID()];
    assert.equal((await delivery(conn, actions[0].payload(id, text), version, deliveryId, 5)()).status, 200);
    assert.equal((await delivery(conn, actions[0].payload(id, text), version, deliveryId)()).status, 409);
    assert.equal(await written(text), 1);
  });
}

for (const { level, status, payload } of actions) {
  const name = `${(payload('', '') as { action: string }).action}, ${level}`;

  /** Sends the same delivery twice while the first one cannot finish, and says how both ended. */
  async function twoAtOnce(whileBothWait: (first: number) => Promise<unknown>): Promise<{ results: number[]; send: Send; text: string }> {
    const [conn, id, text] = [await connection(level), await page(), newText()];
    const send = delivery(conn, payload(id, text));
    const holder = await openSuper();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE'); // each of the writes ends with an entry there
      const first = send();
      await eventually('the first one waits at its end', async () => (await waiting()).length === 1);
      const second = send();
      await eventually('the second one waits', async () => (await waiting()).length === 2);
      assert.match((await waiting())[1].query, /record_connection_hook_delivery/, 'before it does anything');
      await whileBothWait((await waiting())[0].pid);
      await holder.query('COMMIT');
      return { results: (await Promise.all([first, second])).map((r) => r.status), send, text };
    } finally {
      await holder.end();
    }
  }

  test(`${name}: a second copy that arrives while the first is under way waits for it, and is a duplicate`, async () => {
    const { results, send, text } = await twoAtOnce(async () => undefined);
    assert.deepEqual(results, [status, 409]);
    assert.equal((await send()).status, 409);
    assert.equal(await written(text), 1);
  });

  test(`${name}: the first copy breaks off, and the second one that was waiting is written`, async () => {
    const { results, send, text } = await twoAtOnce((pid) => superC.query('SELECT pg_terminate_backend($1)', [pid]));
    assert.deepEqual(results, [500, status]);
    assert.equal((await send()).status, 409);
    assert.equal(await written(text), 1);
  });

  test(`${name}: refused because the page is in the trash, restored, sent again`, async () => {
    const [conn, id, text] = [await connection(level), await page(), newText()];
    const send = delivery(conn, payload(id, text));
    await superC.query(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [id]);
    assert.equal((await send()).status, 404);
    await superC.query(`UPDATE pages SET deleted_at = NULL WHERE id = $1`, [id]);
    assert.equal((await send()).status, status);
    assert.equal((await send()).status, 409);
    assert.equal(await written(text), 1);
  });
}

for (const version of ['v1', 'v2'] as const) {
  test(`many copies of a delivery whose first copy hangs (signature ${version}): four are in the database, the others are told to come again, and it is written once`, async () => {
    const [conn, id, text] = [await connection('edit'), await page(), newText()];
    const deliveryId = crypto.randomUUID();
    const send = delivery(conn, actions[0].payload(id, text), version, deliveryId);
    const forged = delivery({ ...conn, signingSecret: crypto.randomUUID() }, actions[0].payload(id, text), version, deliveryId);
    const holder = await openSuper();
    const answers: number[] = [];
    const toldToWait = () => answers.filter((status) => status === 503).length;
    const copies: Array<Promise<unknown>> = [];
    const sendCopies = (count: number) => {
      for (let i = 0; i < count; i++) {
        copies.push(send().then(({ status, retryAfter }) => {
          answers.push(status);
          assert.equal(retryAfter > 0, status === 503);
        }));
      }
    };
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [id]);
      sendCopies(1);
      await eventually('the first one hangs', async () => (await waiting()).length === 1);
      const [{ pid: first }] = await waiting();
      // Whoever cannot sign it takes none of the places.
      for (const { status } of await Promise.all(Array.from({ length: 6 }, forged))) assert.equal(status, 401);
      sendCopies(19);
      await eventually('three wait, and sixteen have their answer', async () => toldToWait() === 16 && (await waiting()).length === 4);
      assert.equal((await app.inject({ method: 'GET', url: `/pages/${id}`, headers: auth(owner.token) })).statusCode, 200, 'the others are served');
      // The first one breaks off: the next one takes its turn, and there is room for one more.
      await superC.query('SELECT pg_terminate_backend($1)', [first]);
      await eventually('it has its answer', () => answers.includes(500));
      sendCopies(3);
      await eventually('one more waits', async () => toldToWait() === 18 && (await waiting()).length === 4);
      await holder.query('COMMIT');
      await Promise.all(copies);
    } finally {
      await holder.end();
    }
    assert.deepEqual(answers.filter((status) => status !== 503).sort(), [200, 409, 409, 409, 500]);
    assert.equal((await send()).status, 409, 'whoever was told to come again learns that it is written');
    assert.equal(await written(text), 1);
    assert.equal(hookDeliveriesUnderWay(), 0);
  });
}

test('a delivery that takes long does not hold up others of the same sender, and old marks are cleared', async () => {
  const [conn, first, second] = [await connection('edit'), await page(), await page()];
  await superC.query(`INSERT INTO connection_hook_deliveries (connection_id, delivery_id, received_at) SELECT $1, 'v2:old' || n, now() - interval '11 minutes' FROM generate_series(1, 5) n`, [conn.id]);
  const holder = await openSuper();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [first]);
    const slow = delivery(conn, actions[0].payload(first, newText()))();
    await eventually('it waits for the page', async () => (await waiting()).length === 1);
    const others = await Promise.all(Array.from({ length: 5 }, () => delivery(conn, actions[0].payload(second, newText()))()));
    assert.deepEqual(others.map((answer) => answer.status), [200, 200, 200, 200, 200]);
    await holder.query('COMMIT');
    assert.equal((await slow).status, 200);
  } finally {
    await holder.end();
  }
  assert.equal((await superC.query(`SELECT count(*)::int AS n FROM connection_hook_deliveries WHERE connection_id = $1 AND delivery_id LIKE 'v2:old%'`, [conn.id])).rows[0].n, 0);
});
