import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { CODE_LANGUAGES } from '@jotbury/shared';
import { validateDocJson, validateYDoc } from '../src/collab/validate.ts';

// Built the way y-prosemirror writes Tiptap nodes: a null attr is omitted, a default (false, true) is present.
function yText(text: string): Y.XmlText {
  const t = new Y.XmlText();
  t.insert(0, text);
  return t;
}
function yEl(name: string, attrs: Record<string, unknown>, children: Array<Y.XmlElement | Y.XmlText>): Y.XmlElement {
  const el = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v as never);
  el.insert(0, children);
  return el;
}
const yP = (text: string) => yEl('paragraph', {}, [yText(text)]);
const yCol = (...kids: Y.XmlElement[]) => yEl('column', {}, kids);
const yHeading = (level: number, attrs: Record<string, unknown> = {}) =>
  yEl('heading', { level, collapsible: false, open: true, ...attrs }, [yText('Head')]);

function yDocOf(...blocks: Y.XmlElement[]): Y.Doc {
  const ydoc = new Y.Doc();
  ydoc.getXmlFragment('default').insert(0, blocks);
  return ydoc;
}

test('Y doc with every new block validates (null attrs omitted by y-prosemirror)', () => {
  const ydoc = yDocOf(
    yHeading(1),
    yHeading(2, { collapsible: true, open: false }),
    yHeading(3, { collapsible: true }),
    yEl('codeBlock', {}, [yText('plain')]),
    yEl('codeBlock', { language: 'python' }, [yText('print(1)')]),
    yEl('columnList', {}, [yCol(yP('a')), yCol(yP('b'))]),
    yEl('columnList', {}, [yCol(yP('a')), yCol(yP('b')), yCol(yP('c'))]),
    yEl('tableOfContents', {}, []),
  );
  const res = validateYDoc(ydoc);
  assert.equal(res.valid, true, res.reason);
});

test('every language in the fixed list validates, in any known spelling, and a plain unlisted name as no language; anything else is rejected', () => {
  for (const { id } of CODE_LANGUAGES) {
    const el = id === '' ? yEl('codeBlock', {}, [yText('x')]) : yEl('codeBlock', { language: id }, [yText('x')]);
    const res = validateYDoc(yDocOf(el));
    assert.equal(res.valid, true, `${id || 'plain'}: ${res.reason}`);
  }
  for (const alias of ['js', 'PYTHON', 'c++']) {
    const res = validateYDoc(yDocOf(yEl('codeBlock', { language: alias }, [yText('x')])));
    assert.equal(res.valid, true, `${alias}: ${res.reason}`);
  }
  for (const unlisted of ['brainfuck', 'js2', 'constructor', 'a'.repeat(32)]) {
    const res = validateYDoc(yDocOf(yEl('codeBlock', { language: unlisted }, [yText('x')])));
    assert.equal(res.valid, true, `${unlisted}: ${res.reason}`);
    assert.doesNotMatch(res.sanitizedJson!, new RegExp(unlisted), 'the name is not stored');
  }
  for (const bad of ['"><img src=x onerror=1>', '', 'two words', 'mermaid\n', 'a'.repeat(33)]) {
    const res = validateYDoc(yDocOf(yEl('codeBlock', { language: bad }, [yText('x')])));
    assert.equal(res.valid, false, `${JSON.stringify(bad)} must be rejected`);
  }
});

test('column layouts: 4 and 5 columns valid as stored; 6 columns, 1 column, hostile attrs, nested layouts and inline children are rejected', () => {
  const cols = (n: number) => yEl('columnList', {}, Array.from({ length: n }, (_, i) => yCol(yP(`${i + 1}`))));
  assert.equal(validateYDoc(yDocOf(cols(4))).valid, true);
  assert.equal(validateYDoc(yDocOf(cols(5))).valid, true);
  assert.equal(validateYDoc(yDocOf(cols(6))).valid, false);
  const one = yEl('columnList', {}, [yCol(yP('1'))]);
  assert.equal(validateYDoc(yDocOf(one)).valid, false);
  const styled = yEl('columnList', { style: 'x', columns: 2 }, [yCol(yP('1')), yCol(yP('2'))]);
  assert.equal(validateYDoc(yDocOf(styled)).valid, false);
  const widthCol = yEl('columnList', {}, [yEl('column', { width: '90%' }, [yP('1')]), yCol(yP('2'))]);
  assert.equal(validateYDoc(yDocOf(widthCol)).valid, false);
  const nested = yEl('columnList', {}, [
    yCol(yEl('columnList', {}, [yCol(yP('n')), yCol(yP('m'))])),
    yCol(yP('2')),
  ]);
  assert.equal(validateYDoc(yDocOf(nested)).valid, false);
  const emptyColumn = yEl('columnList', {}, [yEl('column', {}, []), yCol(yP('2'))]);
  assert.equal(validateYDoc(yDocOf(emptyColumn)).valid, false);
});

test('table of contents carries no attributes and no content', () => {
  assert.equal(validateYDoc(yDocOf(yEl('tableOfContents', { level: 2 }, []))).valid, false);
  assert.equal(validateYDoc(yDocOf(yEl('tableOfContents', {}, [yP('smuggled')]))).valid, false);
});

test('toggle headings: H4 cannot collapse, non-boolean values rejected, extra attrs rejected', () => {
  assert.equal(validateYDoc(yDocOf(yHeading(4, { collapsible: true }))).valid, false);
  assert.equal(validateYDoc(yDocOf(yHeading(2, { collapsible: 'true' }))).valid, false);
  assert.equal(validateYDoc(yDocOf(yHeading(2, { open: 'no' }))).valid, false);
  assert.equal(validateYDoc(yDocOf(yHeading(2, { onclick: 'x' }))).valid, false);
});

test('validateDocJson: JSON documents with the new blocks validate; null attrs equal absent ones', () => {
  const doc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2, collapsible: true, open: true }, content: [{ type: 'text', text: 'h' }] },
      { type: 'codeBlock', attrs: { language: null }, content: [{ type: 'text', text: 'x' }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'x' }] },
      { type: 'codeBlock', attrs: { language: 'go' }, content: [{ type: 'text', text: 'x' }] },
      {
        type: 'columnList',
        content: [
          { type: 'column', content: [{ type: 'paragraph' }] },
          { type: 'column', content: [{ type: 'paragraph' }] },
        ],
      },
      { type: 'tableOfContents' },
    ],
  };
  const res = validateDocJson(doc);
  assert.equal(res.valid, true, res.reason);
});
