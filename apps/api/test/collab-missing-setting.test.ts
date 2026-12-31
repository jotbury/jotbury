// Two people change the same setting of a block at the same moment (every open tab does, when it repairs a table), and the
// one whose value stayed undoes the change. Yjs does not bring the value from before back then, so the setting is missing.
// The server took such a page for one with foreign content: everybody was sent away and the undo was lost (2026-12-22).

import { test, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import type { Actor, App } from './guests-helpers.ts';
import { openSuper, savedText } from './helpers/collab-server.ts';
import { eventually, newPage, type Page, type Peer, team } from './helpers/collab-room.ts';

let app: App;
let superC: pg.Client;
let people: [Actor, ...Actor[]];

before(async () => {
  app = buildApp();
  superC = await openSuper();
  people = await team(app, 2);
});

beforeEach(() => {
  clearCollabTicketState();
  setCollabWriterForTest({ materializeDebounceMs: 100 }); // what is typed is on the page after 0.1 s, not 3 s
});
afterEach(async () => {
  setCollabWriterForTest(null);
  await closeAllCollabRooms();
});

after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

function element(name: string, attrs: Record<string, unknown>, ...content: Array<Y.XmlElement | Y.XmlText>): Y.XmlElement {
  const el = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value as string);
  el.insert(0, content);
  return el;
}

function find(parent: Y.XmlFragment | Y.XmlElement, name: string): Y.XmlElement {
  const inside = parent.toArray().filter((child) => child instanceof Y.XmlElement);
  return inside.find((el) => el.nodeName === name) ?? find(inside[0], name);
}
const setting = (doc: Y.Doc, block: string, name: string): unknown => find(doc.getXmlFragment('default'), block).getAttribute(name);

const words = (text: string) => element('paragraph', {}, new Y.XmlText(text));
const CASES: Array<{ block: string; name: string; before: unknown; after: unknown; make: () => Y.XmlElement }> = [
  {
    block: 'tableCell', name: 'colspan', before: 1, after: 2,
    make: () => element('table', {}, element('tableRow', {}, element('tableCell', { colspan: 1, rowspan: 1 }, words('Buy milk')))),
  },
  {
    block: 'taskItem', name: 'checked', before: false, after: true,
    make: () => element('taskList', {}, element('taskItem', { checked: false }, new Y.XmlText('Buy milk'))),
  },
  {
    block: 'toggle', name: 'open', before: false, after: true,
    make: () => element('toggle', { open: false }, element('toggleSummary', {}, new Y.XmlText('Buy milk')), element('toggleContent', {}, words('two bottles'))),
  },
];

/** Everybody on the page has set the same thing at the same moment, and the one whose value stayed has undone it. */
async function setAtOnceAndUndone({ block, name, before, after, make }: (typeof CASES)[number]): Promise<{ page: Page; peers: Peer[] }> {
  const page = await newPage(app, people[0]);
  const peers: Peer[] = [];
  for (const person of people) peers.push(await page.join(person));
  peers[0].type((root) => root.push([make()]));
  await eventually('everybody has the block', () => peers.every((p) => p.text().includes('Buy milk')));
  const histories = peers.map(({ doc }) => new Y.UndoManager(doc.getXmlFragment('default')));
  // In one go: no answer of the server comes in between.
  for (const peer of peers) peer.type((root) => find(root, block).setAttribute(name, after as string));
  const setBy = (doc: Y.Doc) => find(doc.getXmlFragment('default'), block)._map.get(name)!.id.client;
  await eventually('everybody has it from everybody', () => peers.every(({ doc }) => doc.store.clients.size === peers.length));
  assert.deepEqual(peers.map(({ doc }) => setting(doc, block, name)), people.map(() => after));
  const winner = peers.findIndex(({ doc }) => doc.clientID === setBy(doc));
  histories[winner].undo();
  assert.equal(setting(peers[winner].doc, block, name), undefined, `not ${String(before)} again: that is what this is about`);
  return { page, peers };
}

for (const one of CASES) {
  test(`${one.block}.${one.name}, set by three people at once and undone by one: everybody stays, and the page is stored as it is shown`, async () => {
    const { page, peers } = await setAtOnceAndUndone(one);
    await eventually('the undo reaches everybody', () => peers.every(({ doc }) => setting(doc, one.block, one.name) === undefined));
    for (const [i, peer] of peers.entries()) peer.type(`words of ${i}`);
    await eventually('and so does what they type after it', () => peers.every((p) => peers.every((_, i) => p.text().includes(`words of ${i}`))));
    assert.deepEqual(peers.map((p) => p.closes), peers.map(() => []));
    assert.deepEqual(peers.flatMap((p) => p.control).filter(({ type }) => type === 'reload' || type === 'error'), []);
    await eventually('the page is stored', async () => (await savedText(superC, page.id)).includes('words of 2'));
    const stored = await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [page.id]);
    assert.match(stored.rows[0].content as string, new RegExp(`"${one.name}":${String(one.before)}[,}]`));
  });

  test(`${one.block}.${one.name} missing in the stored live document: the page opens as usual and can be edited`, async () => {
    const { page, peers } = await setAtOnceAndUndone(one);
    peers[0].type('typed before');
    await eventually('the page is stored', async () => (await savedText(superC, page.id)).includes('typed before'));
    await closeAllCollabRooms();
    const [again, other] = [await page.join(people[0]), await page.join(people[1])];
    await eventually('the page is there', () => /Buy milk/.test(again.text()) && /typed before/.test(again.text()));
    assert.equal(setting(again.doc, one.block, one.name), undefined, 'opened from the stored live document');
    assert.equal(again.control.find(({ type }) => type === 'ready')?.readOnly, false);
    again.type('typed after');
    await eventually('others get what is typed', () => other.text().includes('typed after'));
    await eventually('and it is stored', async () => (await savedText(superC, page.id)).includes('typed after'));
    assert.deepEqual([again.closes, other.closes], [[], []]);
  });
}
