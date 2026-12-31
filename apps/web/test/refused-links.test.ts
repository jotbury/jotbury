import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Schema } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { prosemirrorToYDoc } from 'y-prosemirror';
import * as Y from 'yjs';
import { pageWithoutLinks, takeLinksOut, withoutLinks } from '../src/editor/refused-links.ts';

// Page links, mentions and databases that got on a page which takes none, because a guest can reach it. That the server
// refuses the same ones: apps/api/test/collab-editor-schema.test.ts. In a browser: apps/e2e/tests/guest-mentions.spec.ts.

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    columns: { group: 'block', content: 'column+' },
    column: { content: 'block+' },
    pageLink: { group: 'block', attrs: { pageId: {} } },
    databaseView: { group: 'block', attrs: { databaseId: {} } },
    mention: { group: 'inline', inline: true, attrs: { label: {} } },
    text: { group: 'inline' },
  },
});
const text = (value: string) => ({ type: 'text', text: value });
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', ...(content.length > 0 ? { content } : {}) });
const mention = { type: 'mention', attrs: { label: 'Olive Owner' } };
const link = { type: 'pageLink', attrs: { pageId: 'p' } };
const columns = (...each: unknown[][]) => ({ type: 'columns', content: each.map((content) => ({ type: 'column', content })) });
const page = (...content: unknown[]) => ({ type: 'doc', content });

const WITH = page(
  paragraph(mention, text('first')),
  paragraph(text('Ask '), mention, text(' soon'), mention),
  link,
  columns([link], [paragraph(text('beside')), { type: 'databaseView', attrs: { databaseId: 'd' } }]),
  paragraph(mention),
);
const WITHOUT = page(
  paragraph(text('first')),
  paragraph(text('Ask  soon')),
  paragraph(),
  columns([paragraph()], [paragraph(text('beside')), paragraph()]),
  paragraph(),
);
test('they are taken out of the editor, a page as it is sent and a live document alike: no word goes, and no column is left empty', () => {
  const { doc } = withoutLinks(new Transform(schema.nodeFromJSON(WITH)));
  doc.check();
  assert.deepEqual(doc.toJSON(), WITHOUT);
  // Its texts stay in pieces, and an empty line may say that it is: the same page.
  const sent = pageWithoutLinks(JSON.stringify(WITH)).replace('Ask "},{"type":"text","text":"', 'Ask ').replace(',"content":[]', '');
  assert.equal(sent, JSON.stringify(WITHOUT));

  const live = prosemirrorToYDoc(schema.nodeFromJSON(WITH), 'default');
  live.transact(() => takeLinksOut(live.getXmlFragment('default')));
  const wanted = prosemirrorToYDoc(schema.nodeFromJSON(WITHOUT), 'default');
  assert.equal(live.getXmlFragment('default').toString(), wanted.getXmlFragment('default').toString());
  assert.doesNotMatch(new TextDecoder().decode(Y.encodeStateAsUpdate(live)), /Olive Owner/);
});

test('a page without any stays as it is', () => {
  assert.equal(withoutLinks(new Transform(schema.nodeFromJSON(WITHOUT))).docChanged, false);
  const plain = JSON.stringify({ ...WITHOUT, attrs: { width: null, type: 'a', of: [null, 1] } });
  assert.equal(pageWithoutLinks(plain), plain);
  const live = prosemirrorToYDoc(schema.nodeFromJSON(WITHOUT), 'default');
  const before = Y.encodeStateVector(live);
  takeLinksOut(live.getXmlFragment('default'));
  assert.deepEqual(Y.encodeStateVector(live), before);
});

test('in a live document the texts around a mention become one, with their formatting, whatever stands beside it', () => {
  const live = new Y.Doc();
  const line = new Y.XmlElement('paragraph');
  live.getXmlFragment('default').insert(0, [line]);
  const words = (value: string, bold = false) => {
    const part = new Y.XmlText();
    part.insert(0, value, bold ? { bold: {} } : {});
    return part;
  };
  const olive = () => new Y.XmlElement('mention');
  line.insert(0, [olive(), words('a', true), olive(), olive(), words('b'), words('c', true), olive(), new Y.XmlElement('mathInline'), olive(), words('d')]);
  takeLinksOut(live.getXmlFragment('default'));
  assert.deepEqual(line.toArray().map((part) => (part instanceof Y.XmlText ? part.toDelta() : (part as Y.XmlElement).nodeName)), [
    [{ insert: 'a', attributes: { bold: {} } }, { insert: 'b' }],
    [{ insert: 'c', attributes: { bold: {} } }],
    'mathInline',
    [{ insert: 'd' }],
  ]);
});
