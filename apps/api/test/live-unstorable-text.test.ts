// Live editing and the characters Postgres cannot store. A NUL (U+0000), which some programs leave in copied text,
// travels through Yjs unchanged; half an emoji arrives as U+FFFD, except in the address of a link. The page's block and its
// history get the text without the NUL and with U+FFFD, and nobody's session ends over it. Real server and WebSockets.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, flushRoomState } from '../src/collab/rooms.ts';
import { isUserBannedFromCollab } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, addMember, createPage, registerActor, SUPER_CFG } from './guests-helpers.ts';
import { loadEditorSchema } from './helpers/editor-schema.ts';
import { connectEditor, until } from './helpers/live-editor.ts';

const NUL = '\u0000';
const HALF_EMOJI = '\ud83d';

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;
let url: string;
let ann: Actor;
let ben: Actor;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  ann = await registerActor(app, 'nul-ann');
  ben = await registerActor(app, 'nul-ben');
  await addMember(app, ann, ben, 'editor');
});

after(async () => {
  await app?.close();
  await superC?.end();
  await closeDatabasePools();
});

/** The words of the page's stored block, and of its newest history entry. */
async function stored(pageId: string): Promise<{ block: string; history: string }> {
  const words = (doc: unknown): string => [...JSON.stringify(doc).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join('|');
  const block = await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [pageId]);
  const history = await superC.query('SELECT content FROM page_versions WHERE page_id = $1 ORDER BY created_at DESC LIMIT 1', [pageId]);
  return { block: words(JSON.parse(block.rows[0]?.content ?? 'null')), history: words(history.rows[0]?.content ?? null) };
}

test('a NUL and half an emoji in everything a person can type or paste into: both sessions go on, and all of it is stored', async () => {
  const page = await createPage(app, ann, 'Pasted', { visibility: 'workspace' });
  const a = await connectEditor(url, ann.token, page);
  const b = await connectEditor(url, ben.token, page);
  const ID = '3f0e8a52-6a43-4a5e-9c1d-0b6f4f1a2b3c';
  const odd = (words: string) => `${words}${NUL}${HALF_EMOJI}`;
  const text = (words: string, type: string, attrs: object) => ({ type: 'text', text: words, marks: [{ type, attrs }] });
  const { schema, storable, toUpdate } = await loadEditorSchema();
  // As the web editor sends it: marks travel as JSON, which carries half an emoji unchanged, unlike everything else.
  const pasted = storable(schema.nodeFromJSON({ type: 'doc', content: [
    { type: 'paragraph', attrs: { blockColor: { background: odd('red') } }, content: [
      text('address', 'link', { href: `https://example.com/${HALF_EMOJI}`, target: odd('_self'), rel: odd('author'), class: odd('button') }),
      text('address with a NUL', 'link', { href: odd('https://example.com/') }),
      text('colour', 'textStyle', { color: odd('red') }),
      text('marker', 'highlight', { color: odd('yellow') }),
      { type: 'mention', attrs: { kind: 'page', id: ID, label: odd('label') } },
      { type: 'mathInline', attrs: { latex: odd('inline') } },
    ] },
    { type: 'mathBlock', attrs: { latex: odd('formula') } },
    { type: 'codeBlock', attrs: { language: odd('python') }, content: [{ type: 'text', text: odd('code') }] },
    { type: 'callout', attrs: { icon: odd('x') }, content: [{ type: 'text', text: odd('callout') }] },
    { type: 'image', attrs: { imageId: ID, alt: odd('image') } },
    { type: 'video', attrs: { fileId: ID, caption: odd('video') } },
    { type: 'audio', attrs: { fileId: ID, caption: odd('audio') } },
    { type: 'fileBlock', attrs: { fileId: ID, caption: odd('file') } },
    { type: 'bookmark', attrs: { url: odd('https://example.com/page'), title: odd('title'), description: odd('description'), siteName: odd('site') } },
    { type: 'embed', attrs: { url: odd('https://www.youtube.com/watch?v=dQw4w9WgXcQ') } },
  ] }));
  Y.applyUpdate(a.doc, toUpdate(pasted));
  await until('Ben sees the paste', () => b.text().includes('bookmark'));
  b.type('Ben goes on');
  await until('Ann sees what Ben types', () => a.text().includes('Ben goes on'));

  await flushRoomState(page);
  const words = ['label', 'inline', 'formula', 'code', 'callout', 'image', 'video', 'audio', 'file', 'title', 'description', 'site'].map((w) => `"${w}\ufffd"`);
  for (const sql of [
    `SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`,
    'SELECT content::text FROM page_versions WHERE page_id = $1 ORDER BY created_at DESC LIMIT 1',
  ]) {
    const { content } = (await superC.query(sql, [page])).rows[0] as { content: string };
    for (const part of ['"Ben goes on"', '"https://example.com/\ufffd"', ...words]) assert.ok(content.includes(part), `${part} in ${content}`);
    assert.doesNotMatch(content, /\\u(0000|d83d)/);
  }
  for (const [who, editor] of [[ann, a], [ben, b]] as const) {
    assert.equal(isUserBannedFromCollab(page, who.userId), false);
    assert.equal(editor.ws.readyState, 1, 'the connection is open');
    editor.ws.close();
  }
});

test('one editor pastes text with a NUL: both sessions go on, and the block and the history get the text without it', async () => {
  const page = await createPage(app, ann, 'Pasted', { visibility: 'workspace' });
  const a = await connectEditor(url, ann.token, page);
  const b = await connectEditor(url, ben.token, page);
  a.type('before');
  await until('Ben sees it', () => b.text().includes('before'));
  a.type(`from ${NUL}a PDF${NUL}`);
  await until('Ben sees the paste', () => b.text().includes('a PDF'));
  b.type('Ben goes on');
  await until('Ann sees what Ben types', () => a.text().includes('Ben goes on'));
  a.type('and so does Ann');
  await until('Ben sees what Ann types', () => b.text().includes('and so does Ann'));

  await flushRoomState(page);
  const words = 'and so does Ann|Ben goes on|from a PDF|before';
  assert.deepEqual(await stored(page), { block: words, history: words });
  for (const [who, editor] of [[ann, a], [ben, b]] as const) {
    assert.equal(isUserBannedFromCollab(page, who.userId), false);
    assert.equal(editor.ws.readyState, 1, 'the connection is open');
    assert.ok(!editor.told.includes('reload'), editor.told.join());
  }
  const refused = await superC.query(`SELECT 1 FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`, [page]);
  assert.equal(refused.rowCount, 0);

  // Everybody leaves, and the page is opened again: the same text, once.
  a.ws.close();
  b.ws.close();
  await closeAllCollabRooms();
  const again = await connectEditor(url, ben.token, page);
  assert.equal(again.text().replaceAll(NUL, ''), words.split('|').map((w) => `<paragraph>${w}</paragraph>`).join(''));
  again.type('the next day');
  await until('it is saved', async () => {
    await flushRoomState(page);
    return (await stored(page)).block === `the next day|${words}`;
  });
  again.ws.close();
});
