import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import * as Y from 'yjs';
import {
  CODE_LANGUAGES,
  COLORABLE_BLOCKS,
  IMAGE_LAYOUTS,
  MAX_STORED_COLUMNS,
  MAX_TODO_INDENT,
  STORED_COLOR_NAMES,
} from '@jotbury/shared';
import { sanitizeDocContent } from '../src/blocks/service.ts';
import { blockAsSeeded } from '../src/collab/rooms.ts';
import { docJsonToYDoc } from '../src/collab/seed.ts';
import { isLink } from '../../web/src/editor/refused-links.ts';
import { docHasGuestUnsafeNodes } from '../src/guests/service.ts';
import { DEFAULT_SETTINGS, validateDocJson, validateYDoc, yXmlFragmentToDocJson } from '../src/collab/validate.ts';
import { loadEditorSchema, REQUIRED_ATTRS, type PmNode, type PmType } from './helpers/editor-schema.ts';

// The live-editing server refuses an update when its sanitiser would strip or change anything in it, and a refusal
// costs the person their live session. So whatever the editor makes by itself must pass. On 2026-12-15 (6f9c584) that
// stopped being true for a new to-do (`indent: 0`, which the sanitiser leaves out) and nothing noticed. These tests
// take every node and mark from the editor's REAL schema, with every attribute at its default, and put them through the
// editor's own Yjs writer and the server's validator. An attribute added to the editor later, with a default the server
// drops, fails here without anyone having to remember to extend a list.

const ID = '3f0e8a52-6a43-4a5e-9c1d-0b6f4f1a2b3c';

const editor = await loadEditorSchema();
const { schema } = editor;

const REQUIRED_MARK_ATTRS: Record<string, Record<string, unknown>> = {
  link: { href: 'https://example.com/' },
  textStyle: { color: 'red' },
  highlight: { color: 'yellow' },
};

/** A whole page holding one node of `type`: the node with its default content, inside the wrappers the schema asks for. */
function pageWith(type: PmType, attrs: Record<string, unknown> = {}, content?: unknown): PmNode {
  const required = REQUIRED_ATTRS[type.name];
  let node = type.createAndFill({ ...required, ...attrs }, content);
  assert.ok(node, `${type.name} cannot be made from its defaults`);
  if (type.isInline) node = schema.nodes.paragraph.createChecked(null, node);
  const wrappers = schema.nodes.doc.contentMatch.findWrapping(node.type);
  assert.ok(wrappers, `no way to place ${type.name} on a page`);
  for (const wrapper of [...wrappers].reverse()) {
    node = wrapper.createAndFill(null, node); // fills what the wrapper needs besides, such as a second column
    assert.ok(node, `${wrapper.name} cannot hold ${type.name}`);
  }
  return schema.nodes.doc.createChecked(null, node);
}

function page(...blocks: unknown[]): PmNode {
  return schema.nodeFromJSON({ type: 'doc', content: blocks });
}
const text = (value: string, ...marks: unknown[]) => ({ type: 'text', text: value, ...(marks.length > 0 ? { marks } : {}) });
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });

/** The server's verdict on the update the live editor would send for this page. */
function verdict(doc: PmNode) {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, editor.toUpdate(doc));
  return validateYDoc(ydoc);
}

/** Every element of a live document with the attributes written there, in order. */
function written(parent: Y.XmlFragment | Y.XmlElement): Array<[string, Record<string, unknown>]> {
  return parent.toArray().flatMap((child) =>
    child instanceof Y.XmlElement ? [[child.nodeName, child.getAttributes()] as [string, Record<string, unknown>], ...written(child)] : [],
  );
}

/** The same of a stored page. What is null there has no place in a live document. */
function storedAttrs(node: Record<string, unknown>): Array<[string, Record<string, unknown>]> {
  return ((node.content ?? []) as Record<string, unknown>[]).filter(({ type }) => type !== 'text').flatMap((child) => [
    [child.type as string, Object.fromEntries(Object.entries(child.attrs ?? {}).filter(([, value]) => value !== null))] as [string, Record<string, unknown>],
    ...storedAttrs(child),
  ]);
}

/**
 * The server accepts some attributes in two spellings, for tabs that still run older code. The version before 2026-12-22
 * opens a page whose live document has a to-do with `indent: 0` empty, and for reading only. So that a release can be
 * taken back, what the editor itself writes has one spelling, the stored one. Two differences every version knows: an
 * image without a description is stored with '', and a NUL is not stored.
 */
function assertOneSpelling(sent: PmNode, what: string): void {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, editor.toUpdate(sent));
  const live = written(ydoc.getXmlFragment('default')).map(([type, attrs]) => [type, type === 'image' ? { alt: '', ...attrs } : attrs]);
  assert.deepEqual(withoutNul(live), storedAttrs(JSON.parse(validateYDoc(ydoc).sanitizedJson!) as Record<string, unknown>), `${what}: written as it is stored`);
}

function assertAccepted(doc: PmNode, what: string): void {
  const result = verdict(doc);
  assert.equal(result.valid, true, `${what}: ${result.reason}\n${JSON.stringify(doc.toJSON())}`);
  // Accepted has to mean kept: opening what was stored gives the same page, attribute for attribute.
  const stored = JSON.parse(result.sanitizedJson!) as unknown;
  assert.deepEqual(schema.nodeFromJSON(stored).toJSON(), schema.nodeFromJSON(canonical(doc.toJSON())).toJSON(), what);
  // The editor's own rules leave alone what the server would store: they must not take anything from a page.
  assert.equal(verdict(editor.storable(doc)).sanitizedJson, result.sanitizedJson, `${what}: rules of the editor`);
  assertOneSpelling(editor.storable(doc), what);
  // And so does the web app's own clean-up of a page it reads over REST: it may not drop what the server keeps.
  assert.deepEqual(schema.nodeFromJSON(editor.sanitizeDoc(stored)).toJSON(), schema.nodeFromJSON(stored).toJSON(), `${what}: web clean-up`);
  // Opening the page is no edit: what a live session has stored beside the document is recognised as the same, whether
  // the document was typed live or saved over REST (with every default the editor spells out) and opened after that.
  assert.equal(blockAsSeeded(result.sanitizedJson), result.sanitizedJson, `${what}: typed live, opened again`);
  const saved = sanitizeDocContent('doc', JSON.stringify(doc.toJSON())) as string;
  const reopened = new Y.Doc();
  Y.applyUpdate(reopened, Y.encodeStateAsUpdate(docJsonToYDoc(JSON.parse(saved))));
  assert.equal(blockAsSeeded(saved), validateYDoc(reopened).sanitizedJson, `${what}: saved over REST, opened again`);
}

/** The three spellings the server rewrites on purpose: an image without alt text is '', a language alias is its id, a to-do's indent 0 is none. */
const ALIASES: Record<string, string> = { js: 'javascript', 'c++': 'cpp', Python: 'python' };
function canonical(node: Record<string, unknown>): Record<string, unknown> {
  const attrs = node.attrs as Record<string, unknown> | undefined;
  return {
    ...node,
    ...(node.type === 'image' && attrs?.alt === null ? { attrs: { ...attrs, alt: '' } } : {}),
    ...(node.type === 'codeBlock' && ALIASES[attrs?.language as string] ? { attrs: { ...attrs, language: ALIASES[attrs?.language as string] } } : {}),
    ...(node.type === 'taskItem' && attrs?.indent === 0 ? { attrs: { ...attrs, indent: null } } : {}),
    ...(Array.isArray(node.content) ? { content: (node.content as Record<string, unknown>[]).map(canonical) } : {}),
  };
}

test('the schema under test is the editor schema, whole', () => {
  // If the loader ever returned a cut-down schema, the tests below would pass by testing nothing.
  for (const name of ['taskItem', 'toggle', 'callout', 'columnList', 'tableCell', 'mention', 'bookmark', 'embed', 'mathInline', 'databaseView', 'image']) {
    assert.ok(schema.nodes[name], `node ${name}`);
  }
  for (const name of ['bold', 'link', 'textStyle', 'highlight', 'underline']) assert.ok(schema.marks[name], `mark ${name}`);
});

test('every node the editor can make is accepted with its default attributes', () => {
  const seen = new Set<string>(['doc', 'text']);
  for (const type of Object.values(schema.nodes)) {
    if (type.name === 'doc' || type.isText) continue;
    // A toggle's two parts only exist inside a toggle, which brings them along.
    if (type.name === 'toggleSummary' || type.name === 'toggleContent') continue;
    const doc = pageWith(type);
    doc.descendants((node) => void seen.add(node.type.name));
    assertAccepted(doc, type.name);
  }
  assert.deepEqual([...seen].sort(), Object.keys(schema.nodes).sort(), 'every node type of the schema was tried');
});

test('every block that may stand on a page is accepted in a column too, but for columns', () => {
  const second = { type: 'column', content: [paragraph()] };
  for (const type of Object.values(schema.nodes)) {
    if (type.name === 'columnList' || !schema.nodes.doc.contentMatch.matchType(type)) continue;
    const block = type.createAndFill(REQUIRED_ATTRS[type.name]);
    assert.ok(block, type.name);
    assertAccepted(page({ type: 'columnList', content: [{ type: 'column', content: [paragraph(text('a')), block.toJSON()] }, second] }), `${type.name} in a column`);
  }
});

test('every mark the editor can make is accepted with its default attributes, on text and inside every block with text', () => {
  for (const mark of Object.values(schema.marks)) {
    const attrs = REQUIRED_MARK_ATTRS[mark.name];
    const marked = text('words', { type: mark.name, ...(attrs ? { attrs } : {}) });
    assertAccepted(page(paragraph(marked)), mark.name);
    assertAccepted(page({ type: 'taskList', content: [{ type: 'taskItem', content: [marked] }] }), `${mark.name} in a to-do`);
    assertAccepted(page({ type: 'heading', content: [marked] }), `${mark.name} in a heading`);
    // Selecting a whole line and pressing the shortcut marks what is not text on it too. Yjs carries marks on text only,
    // so those are not sent; what matters is that the line is accepted.
    const line = [marked, { type: 'hardBreak', marks: marked.marks }, { type: 'mention', attrs: REQUIRED_ATTRS.mention, marks: marked.marks }];
    assert.equal(verdict(page(paragraph(...line))).valid, true, `${mark.name} over a line break and a mention`);
  }
});

test('what the editor sets on a to-do is accepted and stored: ticked or not, at every indent', () => {
  for (const checked of [false, true]) {
    for (let indent = 0; indent <= MAX_TODO_INDENT; indent++) {
      const doc = pageWith(schema.nodes.taskItem, { checked, indent }, schema.nodeFromJSON(text('Buy milk')));
      assertAccepted(doc, `checked ${checked}, indent ${indent}`);
    }
  }
});

test('what the editor sets on headings, toggles, lists, code, callouts, images and tables is accepted', () => {
  for (const level of [1, 2, 3, 4]) assertAccepted(pageWith(schema.nodes.heading, { level }), `heading ${level}`);
  for (const level of [1, 2, 3]) {
    for (const open of [true, false]) {
      assertAccepted(pageWith(schema.nodes.heading, { level, collapsible: true, open }), `toggle heading ${level}, open ${open}`);
    }
  }
  for (const open of [true, false]) assertAccepted(pageWith(schema.nodes.toggle, { open }), `toggle, open ${open}`);
  assertAccepted(pageWith(schema.nodes.orderedList, { start: 7 }), 'a list that starts at 7');
  for (const { id } of CODE_LANGUAGES) assertAccepted(pageWith(schema.nodes.codeBlock, { language: id || null }), `code: ${id || 'plain'}`);
  for (const alias of Object.keys(ALIASES)) assertAccepted(pageWith(schema.nodes.codeBlock, { language: alias }), `code: ${alias}`);
  assertAccepted(pageWith(schema.nodes.callout, { icon: '🔥', color: 'blue' }), 'callout');
  assertAccepted(pageWith(schema.nodes.callout, { icon: '🧾' }), 'a callout with an emoji the picker does not offer');
  for (const layout of IMAGE_LAYOUTS) {
    for (const width of [10, 55, 100]) assertAccepted(pageWith(schema.nodes.image, { layout, width, alt: 'A cat' }), `image ${layout} ${width}`);
  }
  for (const cell of ['tableCell', 'tableHeader']) {
    assertAccepted(pageWith(schema.nodes[cell], { colspan: 2, rowspan: 3, colwidth: [120, 200] }), `${cell} spanning`);
  }
  for (let n = 2; n <= MAX_STORED_COLUMNS; n++) {
    const column = { type: 'column', content: [paragraph(text('side'))] };
    assertAccepted(page({ type: 'columnList', content: Array.from({ length: n }, () => column) }), `${n} columns`);
  }
});

test('a table as the editor makes it even (apps/web/src/editor/table.ts) is accepted: wide and high cells, and rows without a cell', () => {
  const cell = (colspan = 1, rowspan = 1, type = 'tableCell') => ({ type, attrs: { colspan, rowspan, colwidth: null }, content: [paragraph(text('x'))] });
  const table = (...rows: unknown[][]) => page({ type: 'table', content: rows.map((content) => ({ type: 'tableRow', content })) });
  assertAccepted(table([cell(), cell(), cell()], [cell(), cell(2)]), 'a row whose last cell is two columns wide');
  assertAccepted(table([cell(1, 1, 'tableHeader'), cell(2, 1, 'tableHeader')], [cell(), cell(), cell()]), 'a header row like that');
  const none = Array.from({ length: 19 }, () => []);
  assertAccepted(table([cell(1, 20), cell(20, 20)], ...none, [cell(20), cell()]), 'the largest cells, over rows without a cell');
});

test('every colour is accepted on text, as a highlight and on every block that can have one', () => {
  for (const color of STORED_COLOR_NAMES) {
    assertAccepted(page(paragraph(text('a', { type: 'textStyle', attrs: { color } }, { type: 'highlight', attrs: { color } }))), color);
    for (const name of COLORABLE_BLOCKS) {
      for (const blockColor of [{ text: color }, { background: color }, { text: color, background: color }]) {
        assertAccepted(pageWith(schema.nodes[name], { blockColor }), `${name} ${JSON.stringify(blockColor)}`);
      }
    }
  }
});

test('an attribute the server does not know is still refused, whatever its value', () => {
  // The proof that the tests above can fail: one new attribute with a default, as a later change might add.
  for (const value of [0, false, '', 'x', 1]) {
    for (const type of Object.values(schema.nodes)) {
      if (type.name === 'doc' || type.isText || type.name === 'toggleSummary' || type.name === 'toggleContent') continue;
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, editor.toUpdate(pageWith(type)));
      const target = find(ydoc.getXmlFragment('default'), type.name);
      assert.ok(target, type.name);
      target.setAttribute('addedLater', value as never);
      const result = validateYDoc(ydoc);
      assert.deepEqual([result.valid, result.kind], [false, 'content'], `${type.name} addedLater=${JSON.stringify(value)}`);
    }
  }
});

test('only the same thing in other words is accepted: what the sanitiser would strip or change is refused as before', () => {
  const todo = (attrs: Record<string, unknown>) => withAttrs(schema.nodes.taskItem, 'taskItem', attrs);
  const code = (language: unknown) => withAttrs(schema.nodes.codeBlock, 'codeBlock', { language });
  for (const [what, ydoc] of [
    ['an indent past the limit', todo({ indent: MAX_TODO_INDENT + 1 })],
    ['a negative indent', todo({ indent: -1 })],
    ['a broken indent', todo({ indent: 1.5 })],
    ['an indent that is not a number', todo({ indent: '0' })],
    ['no indent, as false', todo({ indent: false })],
    ['no indent, as an empty text', todo({ indent: '' })],
    ['no indent, as an object', todo({ indent: {} })],
    ['a tick that is not true or false', todo({ checked: 1 })],
    ['a script in the language', code('"><img src=x onerror=alert(1)>')],
    ['an alias with something behind it', code('js onload=alert(1)')],
    ['a second class name in the language', code('mermaid hidden')],
    ['a language in other letters', code('mermаid')], // the "а" is Cyrillic
    ['a language with a line break behind it', code('mermaid\n')],
    ['a language longer than 32 characters', code('m'.repeat(33))],
    ['a language that is not text', code(['mermaid'])],
    ['a number as language', code(7)],
    ['an empty language', code('')],
  ] as const) {
    const result = validateYDoc(ydoc);
    assert.deepEqual([result.valid, result.kind], [false, 'content'], what);
  }
  // indent 0 is only "no indent" on a to-do.
  assert.equal(validateYDoc(withAttrs(schema.nodes.paragraph, 'paragraph', { indent: 0 })).valid, false);
  assert.equal(validateYDoc(withAttrs(schema.nodes.paragraph, 'paragraph', { language: 'js' })).valid, false);
});

/** A page holding one node of `type`, of which this setting is missing. */
function without(type: PmType, attr: string): Y.Doc {
  const ydoc = withAttrs(type, type.name, {});
  find(ydoc.getXmlFragment('default'), type.name)!.removeAttribute(attr);
  return ydoc;
}

test('a page with a missing setting is accepted only where the editor shows it as the server stores it', () => {
  const refused: string[] = [];
  for (const type of Object.values(schema.nodes)) {
    if (type.name === 'doc' || type.isText || type.name === 'toggleSummary' || type.name === 'toggleContent') continue;
    for (const attr of Object.keys(type.spec.attrs ?? {})) {
      const ydoc = without(type, attr);
      const result = validateYDoc(ydoc);
      if (!result.valid) {
        assert.equal(result.kind, 'content', `${type.name}.${attr}`);
        refused.push(`${type.name}.${attr}`);
        continue;
      }
      // y-prosemirror hands the editor what is in the live document, and the editor's schema fills in what is missing.
      const shown = canonical(schema.nodeFromJSON(yXmlFragmentToDocJson(ydoc.getXmlFragment('default')).doc).toJSON());
      const stored = schema.nodeFromJSON(JSON.parse(result.sanitizedJson!)).toJSON();
      // Only whether a toggle is open differs, and folding is no content: the editor opens it, the server stores it closed.
      if (type.name === 'toggle') {
        const { attrs } = (stored.content as Array<{ attrs: Record<string, unknown> }>)[0];
        assert.equal(attrs.open, false);
        attrs.open = true;
      }
      assert.deepEqual(stored, schema.nodeFromJSON(shown).toJSON(), `${type.name}.${attr}`);
    }
  }
  assert.deepEqual(refused.sort(), [
    // embed.provider: the server finds it out by itself.
    // All others: the server stores nothing of the block without it.
    'audio.fileId', 'bookmark.url', 'databaseView.databaseId', 'embed.provider', 'embed.url', 'fileBlock.fileId', 'image.imageId',
    'mathBlock.latex', 'mathInline.latex', 'mention.id', 'mention.kind', 'pageLink.pageId', 'video.fileId',
  ]);
});

test('what a missing setting counts as is the default of the editor and the one of the sanitiser, and no other value counts', () => {
  for (const [name, defaults] of DEFAULT_SETTINGS) {
    const type = schema.nodes[name];
    for (const [attr, value] of Object.entries(defaults)) {
      assert.deepEqual(type.spec.attrs![attr]?.default, name === 'toggle' ? true : value, `${name}.${attr}: the editor`);
      const live = yXmlFragmentToDocJson(without(type, attr).getXmlFragment('default')).doc;
      const stored = storedAttrs(JSON.parse(sanitizeDocContent('doc', JSON.stringify(live)) as string) as Record<string, unknown>);
      assert.deepEqual(stored.find(([stored]) => stored === name)![1][attr], value, `${name}.${attr}: the sanitiser`);
      for (const wrong of [null, undefined, -1, 1.5, {}, ['x']]) {
        const result = validateYDoc(withAttrs(type, name, { [attr]: wrong }));
        assert.deepEqual([result.valid, result.kind], [false, 'content'], `${name}.${attr} = ${inspect(wrong)}`);
      }
    }
  }
  const heading = (attrs?: unknown) => validateDocJson({ type: 'doc', content: [{ type: 'heading', ...(attrs === undefined ? {} : { attrs }), content: [text('words')] }] }).valid;
  assert.deepEqual([undefined, {}, null, [], 'x', 1].map(heading), [true, true, false, false, false, false], 'no settings at all, and what is no list of settings');
});

test('an unlisted language with a plain name counts as no language, which is what is stored', () => {
  // Editors opened before 2026-12-22 send what was typed after the ``` or what VS Code calls the language.
  for (const language of ['mermaid', 'text', 'plaintext', 'typescriptreact', 'objective-c', 'F#', 'asp.net', 'm'.repeat(32), 'constructor', '__proto__']) {
    const result = verdict(pageWith(schema.nodes.codeBlock, { language }));
    assert.equal(result.valid, true, `${language}: ${result.reason}`);
    const stored = JSON.parse(result.sanitizedJson!) as { content: Array<Record<string, unknown>> };
    assert.deepEqual(stored.content[0].attrs, { language: null }, language);
  }
});

test('whatever typing, pasting or a command puts into an attribute, the editor sends what the server stores', () => {
  const odd: unknown[] = [
    null, '', ' ', 'x', '\0', 'a\0b', '\0red', 'https://example.com/\0', 'java\0script:alert(1)', 'a\ud83d', 'red\ud83d', 'https://example.com/\ud83d', '0', '7', 'a', 'mermaid', 'js', 'red', 'RED', '#d44c47', 'rgb(1, 2, 3)', 'x'.repeat(5000),
    'javascript:alert(1)', 'data:text/html,x', 'tel:123', '/pages/1', 'https://example.com', 'http://user:pw@example.com/', 'https://youtu.be/dQw4w9WgXcQ',
    ID, ID.toUpperCase(), '2026-02-30', '2026-12-22', '_self', 'noopener', 'button primary',
    0, -1, 1, 5, 6, 1.5, 21, 5000, 2_000_000, NaN, Infinity, true, false,
    [], [0], [100], [100, 5000], [NaN], Array.from({ length: 21 }, () => 100), {}, { text: 'red' }, { text: 'red', background: 'RED' }, { background: 'rgb(0,0,0)' }, { style: 'x' },
  ];
  let tried = 0;
  const attempt = (doc: PmNode, what: string) => {
    const sent = editor.storable(doc);
    sent.check();
    const result = verdict(sent);
    assert.equal(result.valid, true, `${what}: ${result.reason}\n${JSON.stringify(sent.toJSON()).slice(0, 500)}`);
    assert.doesNotMatch(result.sanitizedJson!, /\\u(0000|d83d)/, `${what}: the page history (jsonb) refuses these`);
    assert.equal(editor.storable(sent), sent, `${what}: nothing is left to change`);
    assertOneSpelling(sent, what);
    tried += 1;
  };
  for (const type of Object.values(schema.nodes)) {
    if (type.name === 'doc' || type.isText || type.name === 'toggleSummary' || type.name === 'toggleContent') continue;
    for (const attr of Object.keys(type.spec.attrs ?? {})) {
      for (const value of odd) attempt(pageWith(type, { [attr]: value }), `${type.name} ${attr}=${inspect(value).slice(0, 80)}`);
    }
  }
  for (const mark of Object.values(schema.marks)) {
    for (const attr of Object.keys(mark.spec.attrs ?? {})) {
      for (const value of odd) {
        const marked = text('words', { type: mark.name, attrs: { ...REQUIRED_MARK_ATTRS[mark.name], [attr]: value } });
        attempt(page(paragraph(marked)), `${mark.name} ${attr}=${inspect(value).slice(0, 80)}`);
      }
    }
  }
  // A mention of a day is checked in another way than one of a page.
  for (const value of odd) attempt(pageWith(schema.nodes.mention, { kind: 'date', id: value }), `date ${inspect(value).slice(0, 80)}`);
  assert.ok(tried > 1000, `${tried} values tried`);
});

/** Every text in `value`, at any depth, without its NUL characters; names (keys) stay as they are. */
const withoutNul = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll('\\u0000', '')) as T;

test('a NUL in a text or an attribute: accepted only as what is stored of it, and never as another address or name', () => {
  const NUL = '\u0000';
  const accepted: string[] = [];
  const attempt = (doc: PmNode, what: string) => {
    const live = verdict(doc);
    if (!live.valid) {
      assert.equal(live.kind, 'content', what);
      return;
    }
    accepted.push(what);
    assert.ok(!live.sanitizedJson!.includes('\\u0000'), what);
    // Stored is what the same page without the NUL would store, and that page is an ordinary one.
    const clean = verdict(schema.nodeFromJSON(withoutNul(doc.toJSON())));
    assert.deepEqual([clean.valid, live.sanitizedJson], [true, clean.sanitizedJson], what);
  };
  for (const [kind, types, required] of [['node', schema.nodes, REQUIRED_ATTRS], ['mark', schema.marks, REQUIRED_MARK_ATTRS]] as const) {
    for (const type of Object.values(types)) {
      if (['doc', 'text', 'toggleSummary', 'toggleContent'].includes(type.name)) continue;
      for (const [attr, { default: byDefault }] of Object.entries(type.spec.attrs ?? {})) {
        const usual = required[type.name]?.[attr] ?? byDefault;
        for (const value of [...(typeof usual === 'string' && usual ? [usual] : []), 'words', 'red', 'js', 'https://example.com/', '//evil.example/']) {
          for (const odd of [NUL + value, value[0] + NUL + value.slice(1), value + NUL]) {
            const attrs = { ...required[type.name], [attr]: odd };
            const doc = kind === 'node' ? pageWith(type as PmType, attrs) : page(paragraph(text('words', { type: type.name, attrs })));
            attempt(doc, `${type.name}.${attr}`);
          }
        }
      }
    }
  }
  assert.deepEqual([...new Set(accepted)].sort(), [
    'audio.caption', 'bookmark.description', 'bookmark.siteName', 'bookmark.title', 'bookmark.url', 'embed.url', 'fileBlock.caption',
    'image.alt', 'mathBlock.latex', 'mathInline.latex', 'mention.label', 'video.caption',
  ]);
  for (const href of [`java${NUL}script:alert(1)`, `${NUL}javascript:alert(1)`, `https:/${NUL}/example.com`]) {
    assert.equal(verdict(page(paragraph(text('words', { type: 'link', attrs: { href } })))).valid, false, href);
  }
  for (const [what, name] of [['a node', { type: `para${NUL}graph` }], ['a mark', paragraph({ type: 'text', text: 'x', marks: [{ type: `bo${NUL}ld` }] })], ['an attribute', { ...paragraph(), attrs: { [`block${NUL}Color`]: 'red' } }]] as const) {
    assert.equal(validateDocJson({ type: 'doc', content: [paragraph(text('x')), name] }).valid, false, `a NUL in the name of ${what}`);
  }
});

test('half an emoji, wherever it stands, is accepted as the U+FFFD that is stored of it', () => {
  const HALF = '\ud83d';
  const link = (href: string) => page(paragraph(text('words', { type: 'link', attrs: { href } })));
  // A mark travels as JSON, which carries half an emoji unchanged; text and the attributes of blocks arrive as U+FFFD.
  for (const [what, doc] of [
    ['text', page(paragraph(text(`words ${HALF}`)))],
    ['a link', link(`https://example.com/${HALF}`)],
    ['an image description', pageWith(schema.nodes.image, { alt: `words ${HALF}` })],
  ] as const) {
    const live = verdict(doc);
    assert.equal(live.valid, true, `${what}: ${live.reason}`);
    assert.ok(live.sanitizedJson!.includes('\ufffd') && !live.sanitizedJson!.includes('\\ud83d'), what);
  }
  for (const href of [`java${HALF}script:alert(1)`, `${HALF}javascript:alert(1)`]) assert.equal(verdict(link(href)).valid, false, href);
});

test('a text of NUL characters only is left out: an editor cannot open a page with an empty text in it', () => {
  for (const nothing of ['\u0000', '\u0000\u0000', '']) {
    const doc = { type: 'doc', content: [paragraph({ type: 'text', text: nothing, marks: [{ type: 'bold' }] }, text('the rest')), paragraph({ type: 'text', text: nothing })] };
    const stored = { type: 'doc', content: [paragraph(text('the rest')), paragraph()] };
    const result = validateDocJson(doc);
    assert.deepEqual([result.valid, result.doc], [true, stored], JSON.stringify(nothing));
    schema.nodeFromJSON(editor.sanitizeDoc(result.doc)).check();
  }
});

test('bringing a page into the stored form keeps what the server stores', () => {
  const sent = (doc: PmNode) => (JSON.parse(JSON.stringify(editor.storable(doc))) as { content: Array<Record<string, unknown>> }).content[0];
  const link = { type: 'link', attrs: { href: 'https://example.com/a?b=c', target: '_self', rel: 'author', class: 'button' } };
  assert.deepEqual(
    (sent(page(paragraph(text('a link', link)))).content as Array<{ marks: unknown }>)[0].marks,
    [{ type: 'link', attrs: { href: 'https://example.com/a?b=c', target: '_blank', rel: 'noopener noreferrer nofollow', class: null } }],
  );
  const phone = { type: 'link', attrs: { href: 'tel:123' } };
  assert.deepEqual(sent(page(paragraph(text('call us', phone, { type: 'bold' })))).content, [{ type: 'text', text: 'call us', marks: [{ type: 'bold' }] }], 'the words stay');
  assert.deepEqual(sent(pageWith(schema.nodes.orderedList, { start: 7, type: 'a' })).attrs, { start: 7, type: null });
  assert.deepEqual(sent(pageWith(schema.nodes.image, { imageId: 'nope' })), { type: 'paragraph', attrs: { blockColor: null } });
});

test('what is stored for an accepted other spelling is the server\'s own', () => {
  const stored = (doc: PmNode) => JSON.parse(verdict(doc).sanitizedJson!) as { content: Array<Record<string, unknown>> };
  assert.deepEqual(stored(pageWith(schema.nodes.codeBlock, { language: 'js' })).content[0].attrs, { language: 'javascript' });
  const list = stored(pageWith(schema.nodes.taskItem, { checked: true, indent: 0 })).content[0];
  assert.deepEqual((list.content as Array<Record<string, unknown>>)[0].attrs, { checked: true });
  // The same document over REST gives the same stored text, so the two ways of saving agree.
  const doc = pageWith(schema.nodes.taskItem, { checked: true });
  assert.equal(sanitizeDocContent('doc', JSON.stringify(doc.toJSON())), verdict(doc).sanitizedJson);
});

function find(parent: Y.XmlFragment | Y.XmlElement, name: string): Y.XmlElement | undefined {
  for (const child of parent.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    const hit = child.nodeName === name ? child : find(child, name);
    if (hit) return hit;
  }
  return undefined;
}

function withAttrs(type: PmType, name: string, attrs: Record<string, unknown>): Y.Doc {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, editor.toUpdate(pageWith(type)));
  const target = find(ydoc.getXmlFragment('default'), name)!;
  for (const [key, value] of Object.entries(attrs)) target.setAttribute(key, value as never);
  return ydoc;
}

test('the editor takes out exactly what the server refuses on a page that a guest can reach (apps/web/src/editor/refused-links.ts)', () => {
  for (const type of Object.values(schema.nodes)) {
    assert.equal(isLink(type.name), docHasGuestUnsafeNodes({ type: 'doc', content: [{ type: type.name, attrs: REQUIRED_ATTRS[type.name] }] }), type.name);
  }
  assert.ok(['mention', 'pageLink', 'databaseView'].every(isLink));
});
