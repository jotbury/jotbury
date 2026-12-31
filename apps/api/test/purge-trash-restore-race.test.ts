// Audit run-7 (jotbury.images.purge-trash-unlinks-restored-page-files): the expired-trash purge must unlink the image
// files of the pages it actually deleted, never those of a page restored while the purge was running.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { runPurgeTrash } from '../scripts/sweep-orphan-images.ts';

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-purge-images-'));
const SUPER_CFG: pg.ClientConfig = process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL }
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

let app: ReturnType<typeof buildApp>;
let sup: pg.Client; // the privileged purge client
let other: pg.Client; // the "restoring user" connection
let workspaceId: string;
let userId: string;

before(async () => {
  app = buildApp();
  await app.ready();
  sup = new pg.Client(SUPER_CFG);
  other = new pg.Client(SUPER_CFG);
  await sup.connect();
  await other.connect();
  const email = `purge${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'Purge' } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  userId = body.user.id;
  const ws = await app.inject({ method: 'GET', url: '/workspaces', headers: { authorization: `Bearer ${body.accessToken}` } });
  workspaceId = (JSON.parse(ws.body) as { id: string }[])[0].id;
});

after(async () => {
  await app?.close();
  await sup?.end();
  await other?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
  fs.rmSync(IMAGE_DIR, { recursive: true, force: true });
});

/** A page trashed `days` days ago with one image row and file. */
async function trashedPageWithImage(days: number, ext = 'png'): Promise<{ pageId: string; imageId: string; file: string }> {
  const pageId = crypto.randomUUID();
  const imageId = crypto.randomUUID();
  await sup.query(
    `INSERT INTO pages (id, workspace_id, title, position, created_by, updated_by, updated_at, deleted_at, visibility)
     VALUES ($1, $2, 'purge test', 'a0', $3, $3, now(), now() - ($4 || ' days')::interval, 'workspace')`,
    [pageId, workspaceId, userId, String(days)],
  );
  await sup.query(
    `INSERT INTO images (id, workspace_id, page_id, mime, ext, size_bytes, sha256, created_by)
     VALUES ($1, $2, $3, 'image/png', $4, 3, 'x', $5)`,
    [imageId, workspaceId, pageId, ext, userId],
  );
  const file = path.join(IMAGE_DIR, `${imageId}.${ext}`);
  fs.writeFileSync(file, 'abc');
  return { pageId, imageId, file };
}

async function purge(client: pg.Client, apply = true): Promise<Record<string, unknown>> {
  const log = mock.method(console, 'log', () => {});
  try {
    await runPurgeTrash(client, IMAGE_DIR, apply);
    return JSON.parse(String(log.mock.calls.at(-1)?.arguments[0])) as Record<string, unknown>;
  } finally {
    log.mock.restore();
  }
}

const pageExists = async (id: string) => (await sup.query('SELECT 1 FROM pages WHERE id = $1', [id])).rowCount === 1;
const imageRowExists = async (id: string) => (await sup.query('SELECT 1 FROM images WHERE id = $1', [id])).rowCount === 1;

/** A client whose `nth` query (1-based) first runs `before` (e.g. a user restoring the page), then goes through. */
function interceptNth(client: pg.Client, nth: number, before: () => Promise<void>): pg.Client {
  const real = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
  let n = 0;
  return new Proxy(client, {
    get(target, prop, recv) {
      if (prop !== 'query') return Reflect.get(target, prop, recv);
      return async (...args: unknown[]) => {
        n++;
        if (n === nth) await before();
        return real(...args);
      };
    },
  });
}

test('purge-trash: a page restored while the purge runs keeps its image row AND its file', async () => {
  const { pageId, imageId, file } = await trashedPageWithImage(31);
  // The 2nd statement of the purge is the first step after it listed the expired pages: restore the page there.
  const racing = interceptNth(sup, 2, async () => {
    await other.query('UPDATE pages SET deleted_at = NULL WHERE id = $1', [pageId]);
  });
  const out = await purge(racing);
  assert.equal(out.deletedPages, 0, 'the restored page was not deleted');
  assert.equal(out.deletedImages, 0, 'no file of a restored page may be unlinked');
  assert.ok(await pageExists(pageId));
  assert.ok(await imageRowExists(imageId));
  assert.ok(fs.existsSync(file), 'the restored page keeps its image file');
});

test('purge-trash: an expired page is deleted with its image row and file; younger trash stays', async () => {
  const expired = await trashedPageWithImage(31);
  const young = await trashedPageWithImage(5);
  const dry = await purge(sup, false);
  assert.equal(dry.dryRun, true);
  assert.ok(fs.existsSync(expired.file), 'a dry run deletes nothing');
  const out = await purge(sup);
  assert.ok(Number(out.deletedPages) >= 1);
  assert.ok(Number(out.deletedImages) >= 1);
  assert.ok(!(await pageExists(expired.pageId)));
  assert.ok(!(await imageRowExists(expired.imageId)));
  assert.ok(!fs.existsSync(expired.file));
  assert.ok(await pageExists(young.pageId));
  assert.ok(fs.existsSync(young.file));
});

test('purge-trash: nothing expired is a no-op', async () => {
  await purge(sup); // clear whatever the other tests left expired
  const out = await purge(sup);
  assert.equal(out.expiredTrashCount, 0);
  assert.equal(out.deletedPages, 0);
});

test('purge-trash: a failed delete rolls back, deletes no page and unlinks no file', async () => {
  const { pageId, imageId, file } = await trashedPageWithImage(31);
  const failing = new Proxy(sup, {
    get(target, prop, recv) {
      if (prop !== 'query') return Reflect.get(target, prop, recv);
      return async (...args: unknown[]) => {
        if (typeof args[0] === 'string' && /^\s*DELETE FROM pages/.test(args[0])) throw new Error('boom');
        return (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
      };
    },
  });
  await assert.rejects(runPurgeTrash(failing, IMAGE_DIR, true), /boom/);
  assert.ok(await pageExists(pageId));
  assert.ok(await imageRowExists(imageId));
  assert.ok(fs.existsSync(file));
  // The same client is usable afterwards (the transaction was rolled back, not left open).
  const out = await purge(sup);
  assert.ok(Number(out.deletedPages) >= 1);
  assert.ok(!fs.existsSync(file));
});

test('purge-trash: a missing file, an odd extension and an unlink error do not stop the purge', async () => {
  const missing = await trashedPageWithImage(31);
  fs.unlinkSync(missing.file); // already gone: ENOENT is fine
  const odd = await trashedPageWithImage(31, 'bin'); // not an image name this tool may unlink
  const blocked = await trashedPageWithImage(31);
  fs.unlinkSync(blocked.file);
  fs.mkdirSync(blocked.file); // unlink of a directory fails with a code other than ENOENT
  const err = mock.method(console, 'error', () => {});
  try {
    const out = await purge(sup);
    assert.ok(Number(out.deletedPages) >= 3);
    assert.ok(err.mock.calls.some((c) => String(c.arguments[0]).includes('trash image unlink failed')));
  } finally {
    err.mock.restore();
    fs.rmSync(blocked.file, { recursive: true, force: true });
  }
  assert.ok(fs.existsSync(odd.file), 'a file with a name outside the image pattern is never unlinked');
});

// Lock order (repo rule, page-locks.ts): a transaction that locks several pages takes them in ONE statement in
// page_lock_key order, so it can never wait on a page while a waiter of its own holds a lower one.
test('purge-trash: locks the expired pages in the global page_lock_key order', async () => {
  await purge(sup); // nothing else expired
  const probe = new pg.Client(SUPER_CFG);
  await probe.connect();
  try {
    const made = [];
    for (let i = 0; i < 3; i++) made.push(await trashedPageWithImage(31));
    const ids = made.map((m) => m.pageId).sort((a, b) => (a < b ? -1 : 1));
    const [low, , high] = ids;
    // Heap order is the opposite of key order: an unordered scan would reach the highest page first.
    await sup.query(`UPDATE pages SET created_at = now() WHERE id = ANY($1::text[])`, [ids]);
    await other.query('BEGIN');
    await other.query('SELECT id FROM pages WHERE id = $1 FOR NO KEY UPDATE', [high]); // the purge will block here
    const running = purge(sup);
    // The purge must already hold the LOWEST page while it waits for the highest.
    let heldLow = false;
    for (let i = 0; i < 100 && !heldLow; i++) {
      await probe.query('BEGIN');
      try {
        await probe.query('SELECT id FROM pages WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [low]);
      } catch (e) {
        heldLow = (e as { code?: string }).code === '55P03';
      }
      await probe.query('ROLLBACK');
      if (!heldLow) await new Promise((r) => setTimeout(r, 50));
    }
    await other.query('ROLLBACK');
    await running;
    assert.ok(heldLow, 'the purge takes page locks in ascending page_lock_key order');
  } finally {
    await probe.end();
  }
});

test('purge-trash: the page-locking statement uses the repo lock-order clause', async () => {
  await trashedPageWithImage(31);
  const seen: string[] = [];
  const spy = new Proxy(sup, {
    get(target, prop, recv) {
      if (prop !== 'query') return Reflect.get(target, prop, recv);
      return (...args: unknown[]) => {
        if (typeof args[0] === 'string') seen.push(args[0]);
        return (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
      };
    },
  });
  await purge(spy);
  const lockSql = seen.find((q) => /FOR (NO KEY )?UPDATE/.test(q));
  assert.ok(lockSql, 'the purge locks pages');
  assert.match(lockSql, /ORDER BY public\.page_lock_key\(p\.database_id, p\.id\) COLLATE "C"\s+FOR NO KEY UPDATE OF p/);
});
