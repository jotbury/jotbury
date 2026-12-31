import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { validateDocJson, validateYDoc } from '../src/collab/validate.ts';

const VALID_UUID = '11111111-1111-4111-8111-111111111111';

test('validateDocJson accepts valid Tiptap document with allowed nodes and marks', () => {
  const doc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Hello ', marks: [{ type: 'bold' }, { type: 'underline' }] },
          {
            type: 'text',
            text: 'link',
            marks: [
              {
                type: 'link',
                attrs: {
                  href: 'https://example.com/path',
                  target: '_blank',
                  rel: 'noopener noreferrer nofollow',
                  class: null,
                },
              },
            ],
          },
          {
            type: 'text',
            text: ' color',
            marks: [{ type: 'textStyle', attrs: { color: '#2563eb' === '#2563eb' ? '#337ea9' : '#787774' } }],
          },
          {
            type: 'text',
            text: ' hi',
            marks: [{ type: 'highlight', attrs: { color: '#fef3c7' } }],
          },
        ],
      },
      { type: 'image', attrs: { imageId: VALID_UUID, alt: 'photo', width: 80, layout: 'center' } },
      { type: 'pageLink', attrs: { pageId: VALID_UUID } },
      {
        type: 'table',
        attrs: {},
        content: [
          {
            type: 'tableRow',
            attrs: {},
            content: [
              {
                type: 'tableHeader',
                attrs: { colspan: 1, rowspan: 1, colwidth: null },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col' }] }],
              },
            ],
          },
        ],
      },
    ],
  };

  const res = validateDocJson(doc);
  assert.equal(res.valid, true, res.reason);
  assert.ok(res.sanitizedJson);
});

test('validateYDoc accepts valid Y.XmlFragment("default") document', () => {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment('default');
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  t.insert(0, 'Hello ');
  t.insert(6, 'world', { bold: {} });
  p.insert(0, [t]);
  frag.insert(0, [p]);

  const res = validateYDoc(ydoc);
  assert.equal(res.valid, true, res.reason);
  const parsed = JSON.parse(res.sanitizedJson!);
  assert.equal(parsed.content[0].type, 'paragraph');
  assert.equal(parsed.content[0].content[1].marks[0].type, 'bold');
});

test('validateYDoc rejects unknown node names (script, iframe, svg)', () => {
  for (const tag of ['script', 'iframe', 'svg']) {
    const ydoc = new Y.Doc();
    const frag = ydoc.getXmlFragment('default');
    const bad = new Y.XmlElement(tag);
    frag.insert(0, [bad]);
    const res = validateYDoc(ydoc);
    assert.equal(res.valid, false, `${tag} must be rejected`);
  }
});

test('validateYDoc rejects javascript: and data: link hrefs', () => {
  for (const href of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
    const ydoc = new Y.Doc();
    const frag = ydoc.getXmlFragment('default');
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    t.insert(0, 'click', { link: { href } });
    p.insert(0, [t]);
    frag.insert(0, [p]);
    const res = validateYDoc(ydoc);
    assert.equal(res.valid, false, `${href} must be rejected`);
  }
});

test('validateYDoc rejects style injection in textStyle / highlight color attrs', () => {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment('default');
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  t.insert(0, 'styled', { textStyle: { color: 'red; background-image: url(https://evil.test)' } });
  p.insert(0, [t]);
  frag.insert(0, [p]);

  const res = validateYDoc(ydoc);
  assert.equal(res.valid, false);
});

test('validateYDoc rejects image with src attribute or non-UUID imageId', () => {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment('default');
  const img = new Y.XmlElement('image');
  img.setAttribute('imageId', VALID_UUID);
  img.setAttribute('src', 'https://evil.test/x.png');
  frag.insert(0, [img]);

  const res = validateYDoc(ydoc);
  assert.equal(res.valid, false);
});

test('validateYDoc rejects deeply nested documents (> MAX_DOC_DEPTH)', () => {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment('default');
  let parent: Y.XmlElement | Y.XmlFragment = frag;
  for (let i = 0; i < 70; i++) {
    const bq = new Y.XmlElement('blockquote');
    parent.insert(0, [bq]);
    parent = bq;
  }
  const res = validateYDoc(ydoc);
  assert.equal(res.valid, false);
});

test('validateYDoc rejects huge text (> 200,000 chars)', () => {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment('default');
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  t.insert(0, 'a'.repeat(200_005));
  p.insert(0, [t]);
  frag.insert(0, [p]);

  const res = validateYDoc(ydoc);
  assert.equal(res.valid, false);
});

test('validateDocJson rejects prototype-pollution keys (__proto__, constructor)', () => {
  const protoPayload = JSON.parse('{"type":"doc","content":[{"type":"paragraph","attrs":{"__proto__":{"polluted":true}}}]}');
  assert.equal(validateDocJson(protoPayload).valid, false);

  const ctorPayload = {
    type: 'doc',
    content: [{ type: 'paragraph', attrs: { constructor: { prototype: {} } } }],
  };
  assert.equal(validateDocJson(ctorPayload).valid, false);
});

test('validateYDoc rejects prototype-pollution attribute keys on Y.XmlElement', () => {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment('default');
  const p = new Y.XmlElement('paragraph');
  p.setAttribute('constructor', 'evil');
  frag.insert(0, [p]);

  const res = validateYDoc(ydoc);
  assert.equal(res.valid, false);
});

// y-prosemirror omits null attrs, so a Tiptap table cell/header arrives from Y as {colspan,rowspan}
// (no colwidth) while the sanitiser emits colwidth:null. These tests build Y docs the way y-prosemirror does.
function yCell(tag: 'tableCell' | 'tableHeader', attrs: Record<string, unknown> = { colspan: 1, rowspan: 1 }, text = 'x') {
  const cell = new Y.XmlElement(tag);
  for (const [k, v] of Object.entries(attrs)) cell.setAttribute(k, v as never);
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  t.insert(0, text);
  p.insert(0, [t]);
  cell.insert(0, [p]);
  return cell;
}

function yTable(cellAttrs?: Record<string, unknown>) {
  const table = new Y.XmlElement('table');
  const rows: Y.XmlElement[] = [];
  for (let r = 0; r < 3; r++) {
    const row = new Y.XmlElement('tableRow');
    const cells: Y.XmlElement[] = [];
    for (let c = 0; c < 3; c++) cells.push(yCell(r === 0 ? 'tableHeader' : 'tableCell', cellAttrs));
    row.insert(0, cells);
    rows.push(row);
  }
  table.insert(0, rows);
  return table;
}

function yParagraph(text: string) {
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  t.insert(0, text);
  p.insert(0, [t]);
  return p;
}

test('validateYDoc accepts paragraph text plus a 3x3 table with a header row (y-prosemirror null-attr omission)', () => {
  const ydoc = new Y.Doc();
  ydoc.getXmlFragment('default').insert(0, [yParagraph('hello'), yTable()]);
  const res = validateYDoc(ydoc);
  assert.equal(res.valid, true, res.reason);
});

test('validateYDoc accepts a table-only document', () => {
  const ydoc = new Y.Doc();
  ydoc.getXmlFragment('default').insert(0, [yTable()]);
  const res = validateYDoc(ydoc);
  assert.equal(res.valid, true, res.reason);
});

test('validateYDoc accepts a table whose cells carry real colwidth and span values', () => {
  const ydoc = new Y.Doc();
  ydoc.getXmlFragment('default').insert(0, [yTable({ colspan: 1, rowspan: 1, colwidth: [120] })]);
  const res = validateYDoc(ydoc);
  assert.equal(res.valid, true, res.reason);
});

test('validateYDoc still rejects unknown cell attrs and malformed colwidth', () => {
  for (const attrs of [
    { colspan: 1, rowspan: 1, onclick: 'alert(1)' },
    { colspan: 1, rowspan: 1, colwidth: 'abc' },
    { colspan: 1, rowspan: 1, colwidth: [-5] },
  ]) {
    const ydoc = new Y.Doc();
    ydoc.getXmlFragment('default').insert(0, [yTable(attrs)]);
    const res = validateYDoc(ydoc);
    assert.equal(res.valid, false, `${JSON.stringify(attrs)} must be rejected`);
  }
});

test('validateDocJson: colwidth null is equivalent to absent only on tableCell/tableHeader', () => {
  const mk = (cellType: string, attrs: Record<string, unknown>) => ({
    type: 'doc',
    content: [
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [{ type: cellType, attrs, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] }],
          },
        ],
      },
    ],
  });
  for (const t of ['tableCell', 'tableHeader']) {
    assert.equal(validateDocJson(mk(t, { colspan: 1, rowspan: 1 })).valid, true, `${t} without colwidth`);
    assert.equal(validateDocJson(mk(t, { colspan: 1, rowspan: 1, colwidth: null })).valid, true, `${t} null colwidth`);
    assert.equal(validateDocJson(mk(t, { colspan: 1, rowspan: 1, colwidth: [80] })).valid, true, `${t} real colwidth`);
  }
});

function ydocWithMark(mark: string, attrs: Record<string, unknown>): Y.Doc {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment('default');
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  t.insert(0, 'x', { [mark]: attrs });
  p.insert(0, [t]);
  frag.insert(0, [p]);
  return ydoc;
}

test('validateYDoc accepts named colours, legacy palette hex and an href without a trailing slash', () => {
  for (const name of ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']) {
    assert.equal(validateYDoc(ydocWithMark('textStyle', { color: name })).valid, true, `text ${name}`);
    assert.equal(validateYDoc(ydocWithMark('highlight', { color: name })).valid, true, `bg ${name}`);
  }
  // documents written before named colours keep validating (the stored form becomes the name)
  const legacy = validateYDoc(ydocWithMark('textStyle', { color: '#337ea9' }));
  assert.equal(legacy.valid, true);
  assert.match(legacy.sanitizedJson ?? '', /"color":"blue"/);
  assert.equal(validateYDoc(ydocWithMark('highlight', { color: '#fef3c7' })).valid, true);
  // the editor's autolink produces this exact string
  assert.equal(
    validateYDoc(ydocWithMark('link', { href: 'https://example.com', target: '_blank', rel: 'noopener noreferrer nofollow' })).valid,
    true,
  );
});

test('validateYDoc rejects colours outside the fixed names', () => {
  for (const bad of ['default', 'chartreuse', '#ff0000', 'var(--x)', 'blue; x:y']) {
    assert.equal(validateYDoc(ydocWithMark('textStyle', { color: bad })).valid, false, `text ${bad}`);
    assert.equal(validateYDoc(ydocWithMark('highlight', { color: bad })).valid, false, `bg ${bad}`);
  }
  // text hex is not a highlight colour
  assert.equal(validateYDoc(ydocWithMark('highlight', { color: '#337ea9' })).valid, false);
});
