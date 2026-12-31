import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Schema, Slice, type NodeSpec } from '@tiptap/pm/model';
import { EditorState, Plugin } from '@tiptap/pm/state';
import { ySyncPluginKey } from 'y-prosemirror';
import { Storable, storableChange } from '../src/editor/storable.ts';

// Each rule by itself. That they cover every attribute of the editor's real schema, and that the server agrees with
// every one of them, is proven in apps/api/test/collab-editor-schema.test.ts.

const ID = '3f0e8a52-6a43-4a5e-9c1d-0b6f4f1a2b3c';
const OTHER = '9b2f6c1e-1d2a-4b7c-8e3f-5a6b7c8d9e0f';
const LINK = { target: '_blank', rel: 'noopener noreferrer nofollow', class: null };

const block = (content: string, ...attrs: string[]): NodeSpec => ({
  group: content === 'text' ? 'inline' : 'block',
  inline: content === 'text',
  content: content === 'text' ? '' : content,
  attrs: Object.fromEntries(attrs.map((name) => [name, { default: null }])),
});
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: block('inline*', 'blockColor'),
    heading: block('inline*', 'level', 'collapsible', 'open'),
    orderedList: block('block*', 'start', 'type'),
    codeBlock: block('inline*', 'language'),
    taskItem: block('inline*', 'checked', 'indent'),
    toggle: block('block*', 'open'),
    callout: block('block*', 'icon', 'color'),
    tableCell: block('block*', 'colspan', 'rowspan', 'colwidth'),
    tableHeader: block('block*', 'colspan', 'rowspan', 'colwidth'),
    image: block('', 'imageId', 'alt', 'width', 'layout'),
    databaseView: block('', 'databaseId', 'viewId'),
    video: block('', 'fileId', 'caption'),
    audio: block('', 'fileId', 'caption'),
    fileBlock: block('', 'fileId', 'caption'),
    mathBlock: block('', 'latex'),
    bookmark: block('', 'url', 'title', 'description', 'image', 'siteName'),
    embed: block('', 'url', 'provider'),
    mathInline: block('text', 'latex'),
    mention: block('text', 'kind', 'id', 'label'),
    pageLink: block('text', 'pageId'),
    text: { group: 'inline' },
  },
  marks: {
    bold: {},
    link: { attrs: { href: {}, target: { default: null }, rel: { default: null }, class: { default: null } } },
    textStyle: { attrs: { color: { default: null } } },
    highlight: { attrs: { color: { default: null } } },
  },
});

type Attrs = Record<string, unknown>;
const page = (...content: unknown[]) => schema.nodeFromJSON({ type: 'doc', content });
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });
/** The page as it is sent after `content` was put on an empty one. */
function sent(...content: unknown[]) {
  const doc = page(...content);
  return storableChange(page({ type: 'paragraph' }), EditorState.create({ doc }))?.doc ?? doc;
}

function becomes(type: string, attrs: Attrs, expected: Attrs | null): void {
  const inline = schema.nodes[type].isInline;
  const first = sent(inline ? paragraph({ type, attrs }) : { type, attrs }).firstChild!;
  const node = inline ? first.firstChild : first;
  if (expected === null) assert.ok(inline ? node === null : node!.type.name === 'paragraph', `${type} ${JSON.stringify(attrs)} is taken out`);
  else for (const [key, value] of Object.entries(expected)) assert.deepEqual(node!.attrs[key], value, `${type} ${key} of ${JSON.stringify(attrs)}`);
}

test('a code block keeps a listed language, in the server\'s spelling, and no other', () => {
  for (const [typed, stored] of [['js', 'javascript'], ['typescript', 'typescript'], ['mermaid', null], ['', null], [7, null]] as const) {
    becomes('codeBlock', { language: typed }, { language: stored });
  }
});

test('headings, lists, to-dos, toggles and callouts', () => {
  becomes('heading', { level: 6, collapsible: true, open: false }, { level: 4, collapsible: false, open: false });
  becomes('heading', { level: 2, collapsible: true, open: null }, { level: 2, collapsible: true, open: true });
  becomes('heading', { level: '2', collapsible: 'yes' }, { level: 1, collapsible: false });
  becomes('orderedList', { start: 7, type: 'a' }, { start: 7, type: null });
  for (const [start, stored] of [[0, 1], [NaN, 1], [Infinity, 1], [2_000_000, 1_000_000], [2.4, 2]]) becomes('orderedList', { start }, { start: stored });
  becomes('taskItem', { checked: 'true', indent: 9 }, { checked: false, indent: 4 });
  becomes('taskItem', { checked: true, indent: 2 }, { checked: true, indent: 2 });
  becomes('taskItem', { checked: true, indent: 0 }, { checked: true, indent: null }); // the version before cannot open a 0
  becomes('toggle', { open: 1 }, { open: false });
  becomes('toggle', { open: true }, { open: true });
  becomes('callout', { icon: '🔥', color: 'blue' }, { icon: '🔥', color: 'blue' });
  becomes('callout', { icon: '🧾', color: null }, { icon: '🧾', color: null }); // an emoji the picker does not offer
  becomes('callout', { icon: '<b>', color: { background: 'blue' } }, { icon: '💡', color: null });
  becomes('callout', { icon: '🔥', color: '#123456' }, { color: null });
  becomes('paragraph', { blockColor: { text: 'red', background: 'mauve' } }, { blockColor: { text: 'red' } });
  becomes('paragraph', { blockColor: 'mauve' }, { blockColor: null });
});

test('table cells', () => {
  for (const type of ['tableCell', 'tableHeader']) {
    becomes(type, { colspan: 2, rowspan: 3, colwidth: [100, 200] }, { colspan: 2, rowspan: 3, colwidth: [100, 200] });
    becomes(type, { colspan: 30, rowspan: 0, colwidth: [10] }, { colspan: 20, rowspan: 1, colwidth: null });
    for (const colwidth of [[2001], [100.5], [NaN], Array.from({ length: 21 }, () => 100), '100']) becomes(type, { colwidth }, { colwidth: null });
  }
});

test('pasted table cells are in their stored form before a table takes them; the rest of what is pasted is as it was', () => {
  const [{ props }] = (Storable.config.addProseMirrorPlugins as unknown as () => Plugin[])();
  const paste = (slice: Slice) => (props.transformPasted as (slice: Slice) => Slice)(slice);
  const huge = { colspan: 1000, rowspan: 65_000, colwidth: [5] };
  const marked = paragraph({ type: 'text', text: 'words', marks: [{ type: 'bold' }] }, { type: 'mention', attrs: { kind: 'user', id: 'nobody' } });
  const put = (cell: Attrs) =>
    new Slice(page({ type: 'toggle', attrs: { open: 1 }, content: [{ type: 'tableCell', attrs: cell, content: [marked, { type: 'tableHeader', attrs: cell }] }] }, marked).content, 1, 1);
  const slice = paste(put(huge));
  assert.deepEqual(slice.toJSON(), put({ colspan: 20, rowspan: 20, colwidth: null }).toJSON());
  const fine = put({ colspan: 2, rowspan: 3, colwidth: [100, 200] });
  assert.ok(paste(fine).eq(fine));
});

test('what stands for something else needs a real address of it, else it is taken out', () => {
  becomes('image', { imageId: ID, alt: null, width: 200, layout: 'sideways' }, { alt: null, width: 100, layout: 'center' });
  becomes('image', { imageId: ID, alt: 'a'.repeat(1200) }, { alt: 'a'.repeat(1000) });
  becomes('image', { imageId: 'cat.png' }, null);
  becomes('databaseView', { databaseId: ID, viewId: OTHER }, { databaseId: ID, viewId: OTHER });
  becomes('databaseView', { databaseId: ID, viewId: 'all' }, { viewId: null });
  becomes('databaseView', { databaseId: 'all' }, null);
  becomes('pageLink', { pageId: ID }, { pageId: ID });
  becomes('pageLink', { pageId: '/etc' }, null);
  for (const type of ['video', 'audio', 'fileBlock']) {
    becomes(type, { fileId: ID, caption: 'c'.repeat(600) }, { fileId: ID, caption: 'c'.repeat(500) });
    becomes(type, { fileId: null }, null);
  }
  becomes('embed', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', provider: 'other' }, { provider: 'youtube' });
  becomes('embed', { url: 'https://example.com/' }, null);
  for (const type of ['mathInline', 'mathBlock']) becomes(type, { latex: 'x'.repeat(2100) }, { latex: 'x'.repeat(2000) });
  becomes('mathBlock', { latex: 7 }, { latex: '' });
});

test('bookmarks', () => {
  const image = `/api/link-preview/image/${'0'.repeat(64)}`;
  becomes('bookmark', { url: 'https://example.com', title: 't'.repeat(300), description: null, image, siteName: 'Example' }, {
    url: 'https://example.com/', title: 't'.repeat(200), description: '', image, siteName: 'Example',
  });
  becomes('bookmark', { url: 'https://example.com/', image: 'https://example.com/a.png' }, { image: '' });
  for (const url of [null, 'nowhere', 'ftp://example.com/', 'https://me@example.com/', 'https://:pw@example.com/', `https://example.com/${'a'.repeat(2048)}`]) becomes('bookmark', { url }, null);
});

test('mentions', () => {
  for (const kind of ['user', 'page']) {
    becomes('mention', { kind, id: ID, label: 'l'.repeat(300) }, { id: ID, label: 'l'.repeat(200) });
    becomes('mention', { kind, id: 'someone' }, null);
  }
  becomes('mention', { kind: 'date', id: '2026-12-22', label: 'today' }, { id: '2026-12-22', label: 'today' });
  for (const id of ['2026-02-30', '2026-13-01', '2026-12-22T10:00', ID, 7]) becomes('mention', { kind: 'date', id }, null);
  becomes('mention', { kind: 'planet', id: ID }, null);
});

test('links, colours and other marks: the words always stay', () => {
  const marksOf = (...marks: unknown[]) => {
    const text = sent(paragraph({ type: 'text', text: 'words', marks })).firstChild!.firstChild!;
    assert.equal(text.text, 'words');
    return text.marks.map((mark) => ({ type: mark.type.name, attrs: { ...mark.attrs } }));
  };
  const href = 'https://example.com/a?b=c';
  assert.deepEqual(marksOf({ type: 'link', attrs: { href, target: '_self', rel: 'author', class: 'button' } }), [{ type: 'link', attrs: { href, ...LINK } }]);
  assert.deepEqual(marksOf({ type: 'link', attrs: { href, ...LINK } }), [{ type: 'link', attrs: { href, ...LINK } }]);
  for (const bad of ['tel:123', '/pages/1', 'javascript:alert(1)']) assert.deepEqual(marksOf({ type: 'link', attrs: { href: bad } }, { type: 'bold' }), [{ type: 'bold', attrs: {} }]);
  assert.deepEqual(marksOf({ type: 'textStyle', attrs: { color: '#d44c47' } }), [{ type: 'textStyle', attrs: { color: 'red' } }]);
  assert.deepEqual(marksOf({ type: 'textStyle', attrs: { color: 'rgb(1, 2, 3)' } }), []);
  assert.deepEqual(marksOf({ type: 'highlight', attrs: { color: 'yellow' } }), [{ type: 'highlight', attrs: { color: 'yellow' } }]);
  assert.deepEqual(marksOf({ type: 'highlight' }), []);
});

test('several things at once, also inside each other and taken out one after another', () => {
  const doc = sent(
    { type: 'image', attrs: { imageId: 'one' } },
    { type: 'toggle', attrs: { open: true }, content: [{ type: 'codeBlock', attrs: { language: 'py' }, content: [{ type: 'text', text: 'print()' }] }, { type: 'image', attrs: { imageId: 'two' } }] },
    paragraph({ type: 'text', text: 'before ' }, { type: 'pageLink', attrs: { pageId: 'x' } }, { type: 'text', text: ' after' }),
    { type: 'orderedList', attrs: { start: 0, type: 'i' } },
  );
  doc.check();
  assert.deepEqual(doc.content.content.map((node) => node.type.name), ['paragraph', 'toggle', 'paragraph', 'orderedList']);
  assert.deepEqual(doc.child(1).content.content.map((node) => [node.type.name, node.textContent]), [['codeBlock', 'print()'], ['paragraph', '']]);
  assert.equal(doc.child(1).firstChild!.attrs.language, 'python');
  assert.equal(doc.child(2).textContent, 'before  after');
  assert.deepEqual({ ...doc.child(3).attrs }, { start: 1, type: null });
});

test('in the editor: in the same step for what is done here, and never for what arrives from someone else', () => {
  const plugins = (Storable.config.addProseMirrorPlugins as unknown as () => Plugin[]).call({ storage: { linksRefused: false } });
  const start = EditorState.create({ doc: page(paragraph({ type: 'text', text: 'words' })), plugins });
  const code = schema.nodes.codeBlock.create({ language: 'mermaid' });

  const here = start.applyTransaction(start.tr.insert(0, code));
  assert.equal(here.state.doc.firstChild!.attrs.language, null);
  assert.equal(here.transactions.length, 2);

  const remote = start.apply(start.tr.insert(0, code).setMeta(ySyncPluginKey, { isChangeOrigin: true }));
  assert.equal(remote.doc.firstChild!.attrs.language, 'mermaid', 'theirs stays as it came');
  const follower = new Plugin({ appendTransaction: (trs, _before, state) => (trs.length === 1 ? state.tr.setMeta('follow', true) : null) });
  const followed = EditorState.create({ doc: start.doc, plugins: [follower, ...plugins] });
  const both = followed.applyTransaction(followed.tr.insert(0, code).setMeta(ySyncPluginKey, { isChangeOrigin: true }));
  assert.equal(both.transactions.length, 2);
  assert.equal(both.state.doc.firstChild!.attrs.language, 'mermaid', 'also when another plugin answers to it');
  const elsewhere = remote.apply(remote.tr.insertText('more ', remote.doc.content.size - 1));
  assert.equal(elsewhere.doc.firstChild!.attrs.language, 'mermaid', 'also when something is typed elsewhere');
  const inside = remote.apply(remote.tr.insertText('graph', 1));
  assert.equal(inside.doc.firstChild!.attrs.language, null, 'typing in it brings it along');

  // A copy of what stands next to it, put in front of it or behind it, and taken out again.
  const twice = start.apply(start.tr.insert(0, start.doc.firstChild!));
  assert.equal(twice.doc.childCount, 2);
  assert.ok(storableChange(start.doc, twice) === null);
  assert.ok(storableChange(twice.doc, start) === null);

  // Nothing to do: no change, a selection, a deletion.
  assert.ok(storableChange(start.doc, start) === null);
  assert.equal(start.applyTransaction(start.tr.setMeta('x', 1)).transactions.length, 1);
  assert.equal(start.applyTransaction(start.tr.delete(1, 3)).transactions.length, 1);
});

test('on a page that takes no links a mention becomes its words, and a link an empty line; everything else is as ever', () => {
  const before = page({ type: 'paragraph' });
  // As it is sent: attributes of a ProseMirror node are no plain object.
  const change = (...content: unknown[]) => JSON.parse(JSON.stringify(storableChange(before, EditorState.create({ doc: page(...content) }), true)?.doc.toJSON().content));
  const [bold, none] = [[{ type: 'bold' }], { blockColor: null }];
  const mention = (label: string | null) => ({ type: 'mention', attrs: { kind: 'user', id: ID, label }, marks: bold });
  const words = (text: string, marks?: unknown) => ({ type: 'text', ...(marks ? { marks } : {}), text });
  assert.deepEqual(change(paragraph(words('Ask '), mention('Olive Owner'), words(' and '), mention(null), words(' soon'))), [
    { type: 'paragraph', attrs: none, content: [words('Ask '), words('@Olive Owner', bold), words(' and  soon')] },
  ]);
  assert.deepEqual(change({ type: 'databaseView', attrs: { databaseId: ID, viewId: null } }), [{ type: 'paragraph', attrs: none }]);
  assert.deepEqual(change({ type: 'image', attrs: { imageId: null } }), [{ type: 'paragraph', attrs: none }]);
  assert.equal(change({ type: 'codeBlock', attrs: { language: 'mermaid' } })[0].attrs.language, null);
});

test('the editor learns while the page is open that it takes no links, and that it takes them again', () => {
  const storage = { linksRefused: false };
  const plugins = (Storable.config.addProseMirrorPlugins as unknown as () => Plugin[]).call({ storage });
  const state = EditorState.create({ doc: page(paragraph()), plugins });
  const put = () => state.apply(state.tr.insert(1, schema.nodes.mention.create({ kind: 'user', id: ID, label: 'Olive' }))).doc.textContent;
  assert.equal(put(), '');
  storage.linksRefused = true;
  assert.equal(put(), '@Olive');
  storage.linksRefused = false;
  assert.equal(put(), '');
  assert.deepEqual((Storable.config.addStorage as () => object)(), { linksRefused: false });
});
