// A page of Jotbury that somebody has opened to a guest holds no mention and no link to a page (rls.sql, guest_clean_doc_guard).
// When Notion gets one there, the import keeps the text that is there, says which page it is and why, and goes on.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { listBlocks } from '../src/blocks/service.ts';
import { formatRefreshSummary, isIncomplete } from '../src/migrate/import.ts';
import { jotburyIdFor } from '../src/migrate/jotbury-doc.ts';
import { type Actor, type App, SUPER_CFG, auth, inviteNewGuest, registerActor } from './guests-helpers.ts';
import { block, id, type Json, MONDAY, para, run, TUESDAY, write } from './helpers/made-up-notion.ts';
import { importNotionBundle } from './helpers/whole-bundle.ts';

process.env.JOTBURY_GUESTS = '1';

let app: App;
let superC: pg.Client;
let owner: Actor;
let workspaceId: string;
let tmp: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-import-guests-'));
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  owner = await registerActor(app, 'import-owner');
  const spaces = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(owner.token) });
  workspaceId = (spaces.json() as Array<{ id: string }>)[0].id;
});
after(async () => {
  await app.close();
  await superC.end();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a page with a guest to which Notion adds a link to a page keeps its text and is named in words; the others are copied', async () => {
  const [withGuest, other, target] = [id(), id(), id()];
  const at = (notionId: string) => jotburyIdFor(workspaceId, notionId);
  const toPage = block('paragraph', { rich_text: [run('see '), { type: 'mention', plain_text: 'target', mention: { type: 'page', page: { id: target } } }] });
  const load = async (day: string, more: Json[]) => {
    write(tmp, { pages: [withGuest, other, target].map((p) => ({ id: p, title: 'Page', edited: day, blocks: [para(`text ${day}`), ...(p === target ? [] : more)] })) });
    return importNotionBundle({ bundleDir: tmp, workspaceId, asUserId: owner.userId });
  };
  const text = async (notionId: string) => (await listBlocks(owner.userId, at(notionId))).find((b) => b.type === 'doc')!.content!;
  assert.deepEqual((await load(MONDAY, [])).failures, []);
  await inviteNewGuest(app, superC, owner, at(withGuest), 'viewer', 'import');

  for (let time = 1; time <= 2; time++) {
    const report = await load(TUESDAY, [toPage]);
    assert.deepEqual([report.failures, report.refresh!.withGuest, report.warningsByKind.page_with_guest], [[], [at(withGuest)], 1]);
    assert.equal(isIncomplete(report), true);
    const line = formatRefreshSummary(report).find((l) => l.startsWith('pages with a guest'))!;
    assert.ok(line.includes(at(withGuest)) && line.includes('Take the guest off') && line.includes('leave the text as it is'), line);
    assert.ok((await text(withGuest)).includes(MONDAY));
    assert.ok((await text(other)).includes(TUESDAY));
  }
  await superC.query('DELETE FROM page_permissions WHERE page_id = $1', [at(withGuest)]);
  const report = await load(TUESDAY, [toPage]);
  assert.deepEqual([report.failures, report.refresh!.withGuest], [[], []]);
  assert.ok((await text(withGuest)).includes(TUESDAY));
});
