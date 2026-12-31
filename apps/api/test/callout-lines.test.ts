// A callout holds text only in the editor. One that comes with blocks inside (the Notion import wrote every callout with a
// paragraph, and the API takes any JSON) used to be stored as it came, and the live editor then left it out of the page:
// its words were gone from the screen and, a moment later, from the stored page. blocks/callout-lines.ts makes lines of
// its paragraphs and puts what is no paragraph below it, on every way into a page and for pages stored before.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { INLINE_NODES, splitCallouts } from '../src/blocks/callout-lines.ts';
import type { DocNode } from '../src/blocks/doc-edit.ts';
import { editPageDoc, sanitizeDocContent } from '../src/blocks/service.ts';
import { closeAllCollabRooms, flushRoomState } from '../src/collab/rooms.ts';
import { validateDocJson } from '../src/collab/validate.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, addMember, createPage, registerActor, SUPER_CFG, writeDoc } from './guests-helpers.ts';
import { bold, br, callout, doc, formula, inOrder, link, mention, n, p, RULES, toggle, ul } from './helpers/callout-shapes.ts';
import { loadEditorSchema } from './helpers/editor-schema.ts';
import { connectEditor, until } from './helpers/live-editor.ts';

const editor = await loadEditorSchema();
const { schema } = editor;

const stored = (page: DocNode): DocNode => JSON.parse(sanitizeDocContent('doc', JSON.stringify(page)) as string) as DocNode;

for (const [name, [came, kept]] of Object.entries(RULES)) {
  test(`a callout with blocks inside: ${name}`, () => {
    const page = stored(doc(p('above'), ...came, p('below')));
    assert.deepEqual(page, doc(p('above'), ...kept, p('below')));
    assert.equal(inOrder(page), inOrder(doc(p('above'), ...came, p('below'))), 'every word, in its order');
    assert.doesNotThrow(() => schema.nodeFromJSON(page).check(), 'the editor can hold it');
    assert.equal(validateDocJson(page).valid, true, 'the live server takes it');
    assert.deepEqual(stored(page), page, 'and it stays as it is from then on');
  });
}

test('an empty column inside a callout in a column leaves nothing behind', () => {
  const page = (...blocks: DocNode[]) => doc(n('columnList', n('column', ...blocks)));
  assert.deepEqual(splitCallouts(page(callout(p('one'), n('columnList', n('column'), n('column', p('two')))))), page(callout('one'), p('two')));
});

test('a page that is right already is stored as it came, byte for byte', () => {
  const page = JSON.stringify(
    doc(callout('one'), callout(), callout('a ', bold, br, mention, link, formula), toggle(callout('in a toggle')), { ...callout(), content: [] }, ul('two'), p()),
  );
  assert.equal(sanitizeDocContent('doc', page), page);
});

test('what counts as text in a line is what the editor puts into one', () => {
  assert.deepEqual([...INLINE_NODES].sort(), Object.values(schema.nodes).filter((type) => type.isInline).map((type) => type.name).sort());
});

// ---------------------------------------------------------------------------------------------------------------------
// A page that was stored that way before.

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;
let url: string;
let ann: Actor;
let vic: Actor;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  ann = await registerActor(app, 'callout-ann');
  vic = await registerActor(app, 'callout-vic');
  await addMember(app, ann, vic, 'viewer');
});

after(async () => {
  await app?.close();
  await superC?.end();
  await closeDatabasePools();
});

const OLD = doc(p('above'), callout(p('one'), ul('two')), p('below'));
const NOW = doc(p('above'), callout('one'), ul('two'), p('below'));

/** A page as the server stored it before: `page` in its block and in its history. */
async function oldPage(page: DocNode): Promise<string> {
  const id = await createPage(app, ann, 'Old', { visibility: 'workspace' });
  await writeDoc(app, ann, id, doc(p('placeholder')));
  await superC.query(`UPDATE blocks SET content = $2 WHERE page_id = $1 AND type = 'doc'`, [id, JSON.stringify(page)]);
  await superC.query(`UPDATE page_versions SET content = $2 WHERE page_id = $1`, [id, JSON.stringify(page)]);
  return id;
}
const block = async (id: string) => {
  const { rows } = await superC.query(`SELECT content, version FROM blocks WHERE page_id = $1 AND type = 'doc'`, [id]);
  return { doc: JSON.parse(rows[0].content as string) as DocNode, version: rows[0].version as number };
};
const history = async (id: string) =>
  (await superC.query('SELECT content FROM page_versions WHERE page_id = $1 ORDER BY created_at', [id])).rows.map((row) => inOrder(row.content as DocNode));

test('an old page opens live with the words of its callout, for a viewer and for an editor, and opening it saves nothing', async () => {
  const id = await oldPage(OLD);
  const before = { block: await block(id), history: await history(id) };
  const viewer = await connectEditor(url, vic.token, id);
  const writer = await connectEditor(url, ann.token, id);
  for (const { text } of [viewer, writer]) {
    assert.match(text(), /<callout [^>]*>one<\/callout><bulletlist><listitem><paragraph>two<\/paragraph><\/listitem><\/bulletlist><paragraph>below/);
  }
  await flushRoomState(id);
  await closeAllCollabRooms();
  assert.deepEqual({ block: await block(id), history: await history(id) }, before);

  const again = await connectEditor(url, ann.token, id);
  again.type('typed');
  await until('it is saved', async () => {
    await flushRoomState(id);
    return inOrder((await block(id)).doc) === 'typed above one two below';
  });
  assert.deepEqual((await block(id)).doc, doc(p('typed'), ...NOW.content!));
  const versions = await history(id);
  assert.ok(versions.length > 0 && versions.every((version) => version.endsWith('above one two below')), 'no version without its words');
  await closeAllCollabRooms();
});

test('an edit of a part of an old page is not refused, and counts the blocks as the page was read', async () => {
  const id = await oldPage(doc(...OLD.content!, toggle(callout(p('inside')))));
  // As a job does it that has read the page: behind the second of its four blocks.
  await editPageDoc(ann.userId, id, (page) => ({ ...page, content: [...page.content!.slice(0, 2), p('job'), ...page.content!.slice(2)] }), {});
  assert.deepEqual((await block(id)).doc, doc(p('above'), callout('one'), ul('two'), p('job'), p('below'), toggle(callout('inside'))));
  // What the sanitiser would throw away still stops it.
  const other = await oldPage(doc(callout(p('one'), n('marquee', 'gone'))));
  await assert.rejects(editPageDoc(ann.userId, other, (page) => ({ ...page, content: [...page.content!, p('job')] }), {}), /edit refused/);
});
