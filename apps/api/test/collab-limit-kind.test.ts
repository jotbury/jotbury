// Pen test 2026-12-21 F3: a collab rejection caused only by a size limit (text run length, node count, nesting depth)
// must not ban an honest editor who merely crossed it. The validator reports WHY a document failed (a size limit, or
// content the sanitiser refuses), and a limit failure is only reported when the same content with the size limits lifted
// is otherwise allowed, so forbidden content can never hide behind a limit. These are the validator's unit tests; the
// room's handling is in collab-leads-t4.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { ownGrowthBreaksLimit, validateDocJson, validateYDoc } from '../src/collab/validate.ts';
import { InvalidDocumentError, MAX_DOC_NODES, sanitizeDocContent } from '../src/blocks/service.ts';

function para(text: string): Y.XmlElement {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  return p;
}

/** `depth` nested blockquotes under the root; `leaf` (if any) goes in the deepest one. */
function chain(doc: Y.Doc, depth: number, leaf?: Y.XmlElement): void {
  let parent: Y.XmlFragment | Y.XmlElement = doc.getXmlFragment('default');
  for (let i = 0; i < depth; i++) {
    const b = new Y.XmlElement('blockquote');
    parent.insert(0, [b]);
    parent = b;
  }
  if (leaf) parent.insert(0, [leaf]);
}

test('F3: a text run over the length limit is a limit failure; with a forbidden node beside it, a content failure', () => {
  const d = new Y.Doc();
  d.getXmlFragment('default').insert(0, [para('x'.repeat(200_001))]);
  const v = validateYDoc(d);
  assert.equal(v.valid, false);
  assert.equal(v.kind, 'limit');
  d.getXmlFragment('default').insert(1, [new Y.XmlElement('script')]);
  const w = validateYDoc(d);
  assert.equal(w.valid, false);
  assert.equal(w.kind, 'content', 'forbidden content wins over the limit');
});

test('F3: nesting past the limit is a limit failure; forbidden content below it, or nesting past the inspection ceiling, is content', () => {
  const ok = new Y.Doc();
  chain(ok, 34, para('deepest allowed'));
  assert.equal(validateYDoc(ok).valid, true);
  const deep = new Y.Doc();
  chain(deep, 40, para('too deep'));
  assert.equal(validateYDoc(deep).kind, 'limit');
  const hidden = new Y.Doc();
  chain(hidden, 40, new Y.XmlElement('script'));
  assert.equal(validateYDoc(hidden).kind, 'content', 'a script below the depth limit is still found');
  const ceiling = new Y.Doc();
  chain(ceiling, 300, para('past what is inspected'));
  assert.equal(validateYDoc(ceiling).kind, 'content', 'content that cannot be inspected fails closed');
});

test('F3: too many nodes is a limit failure; deep attributes and forbidden nodes are content failures', () => {
  const many = new Y.Doc();
  many.getXmlFragment('default').insert(0, Array.from({ length: MAX_DOC_NODES }, () => new Y.XmlElement('paragraph')));
  const v = validateYDoc(many);
  assert.equal(v.valid, false);
  assert.equal(v.kind, 'limit');
  const runs = new Y.Doc(); // the node budget runs out on a text run, not an element
  runs.getXmlFragment('default').insert(0, [...Array.from({ length: MAX_DOC_NODES - 2 }, () => new Y.XmlElement('paragraph')), para('x')]);
  const r = validateYDoc(runs);
  assert.equal(r.reason, 'document exceeds max node count');
  assert.equal(r.kind, 'limit');
  const attrs = new Y.Doc();
  const p = new Y.XmlElement('paragraph');
  let nested: Record<string, unknown> = {};
  for (let i = 0; i < 100; i++) nested = { a: nested };
  p.setAttribute('blockColor', nested as never);
  attrs.getXmlFragment('default').insert(0, [p]);
  assert.equal(validateYDoc(attrs).kind, 'content');
  const bad = new Y.Doc();
  bad.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
  assert.equal(validateYDoc(bad).kind, 'content');
  assert.equal(validateYDoc(new Y.Doc()).kind, undefined, 'a valid document has no failure kind');
});

test('F3: validateDocJson reports the sanitiser node-count limit as a limit and a forbidden key as content', () => {
  const flat = { type: 'doc', content: Array.from({ length: MAX_DOC_NODES }, () => ({ type: 'paragraph' })) };
  const v = validateDocJson(flat);
  assert.equal(v.valid, false);
  assert.equal(v.kind, 'limit');
  const polluted = JSON.parse('{"type":"doc","content":[],"__proto__":{"x":1}}');
  assert.equal(validateDocJson(polluted).kind, 'content');
});

test('F3: the shared sanitiser says why it refused, and keeps refusing by default', () => {
  const tooDeep = '{"type":"doc","content":[' + '{"type":"blockquote","content":['.repeat(70) + ']}'.repeat(70) + ']}';
  assert.throws(() => sanitizeDocContent('doc', tooDeep), (e: unknown) => e instanceof InvalidDocumentError && e.kind === 'limit');
  assert.throws(() => sanitizeDocContent('doc', '{'), (e: unknown) => e instanceof InvalidDocumentError && e.kind === 'content');
  // With the limits lifted (collab classification only) the same document is sanitised, and long text is kept whole.
  assert.equal(typeof sanitizeDocContent('doc', tooDeep, { enforceLimits: false }), 'string');
  const long = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'y'.repeat(200_001) }] }] });
  assert.equal((JSON.parse(sanitizeDocContent('doc', long)!) as any).content[0].content[0].text.length, 200_000, 'enforced: cut');
  assert.equal((JSON.parse(sanitizeDocContent('doc', long, { enforceLimits: false })!) as any).content[0].content[0].text.length, 200_001);
});

test('F3: ownGrowthBreaksLimit measures only what was added beyond the base, per limit', () => {
  const base = new Y.Doc();
  base.getXmlFragment('default').insert(0, [para('a'.repeat(10)), para('b')]);
  const grown = (edit: (d: Y.Doc) => void): Y.Doc => {
    const d = new Y.Doc();
    Y.applyUpdate(d, Y.encodeStateAsUpdate(base));
    edit(d);
    return d;
  };
  const limits = { text: 5, nodes: 4, jsonDepth: 10 };
  // text: new characters in one text node
  const t5 = grown((d) => ((d.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(10, 'c'.repeat(5)));
  assert.equal(ownGrowthBreaksLimit(t5, base, limits), false, 'five new characters in a text already over the limit');
  const t6 = grown((d) => ((d.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'c'.repeat(6)));
  assert.equal(ownGrowthBreaksLimit(t6, base, limits), true);
  // nodes: growth of the node count (elements and text runs)
  const n4 = grown((d) => d.getXmlFragment('default').insert(2, [new Y.XmlElement('paragraph'), new Y.XmlElement('paragraph'), para('z')]));
  assert.equal(ownGrowthBreaksLimit(n4, base, limits), false, 'four new nodes');
  const n5 = grown((d) => d.getXmlFragment('default').insert(2, [new Y.XmlElement('paragraph'), new Y.XmlElement('paragraph'), new Y.XmlElement('paragraph'), para('z')]));
  assert.equal(ownGrowthBreaksLimit(n5, base, limits), true, 'five new nodes');
  // depth: the longest chain of new nested elements, by the JSON nesting it needs (2 per level, plus the leaf's type)
  const d4 = grown((d) => chain(d, 4));
  assert.equal(ownGrowthBreaksLimit(d4, base, { ...limits, nodes: 100 }), false);
  const d5 = grown((d) => chain(d, 5));
  assert.equal(ownGrowthBreaksLimit(d5, base, { ...limits, nodes: 100 }), true);
  // the defaults are the validator's own limits
  assert.equal(ownGrowthBreaksLimit(t6, base), false);
});

// re-review 2026-12-21 #3: the validator limits each toDelta() run of a text on its own, so a sender's own new
// characters are measured per run with the same boundaries (a format item or an embed ends a run; deleted items are
// skipped), never summed across one text.
test('Sol2 #3: ownGrowthBreaksLimit measures new characters per delta run, as the validator does', () => {
  const base = new Y.Doc();
  base.getXmlFragment('default').insert(0, [para('a')]);
  const limits = { text: 5, nodes: 100, jsonDepth: 10 };
  const grown = (edit: (t: Y.XmlText) => void): Y.Doc => {
    const d = new Y.Doc();
    Y.applyUpdate(d, Y.encodeStateAsUpdate(base));
    edit((d.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText);
    return d;
  };
  // 5 bold + 5 plain new characters in one text: two runs of 5, neither over the limit alone.
  const split = grown((t) => {
    t.insert(1, 'b'.repeat(5), { bold: true });
    t.insert(6, 'p'.repeat(5), { bold: null });
  });
  assert.deepEqual(
    ((split.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).toDelta().map((op: { insert: string }) => op.insert.length),
    [1, 5, 5],
  );
  assert.equal(ownGrowthBreaksLimit(split, base, limits), false, 'two runs of 5 are each within the limit');
  // 6 new characters in one run is over it.
  assert.equal(ownGrowthBreaksLimit(grown((t) => t.insert(1, 'p'.repeat(6))), base, limits), true);
  // A run of 6 new characters split by a format item into 3 + 3: two runs.
  const formatted = grown((t) => {
    t.insert(1, 'p'.repeat(6));
    t.format(4, 3, { bold: true });
  });
  assert.equal(ownGrowthBreaksLimit(formatted, base, limits), false);
  // Deleted new characters do not count; an embed ends a run.
  const deleted = grown((t) => {
    t.insert(1, 'p'.repeat(8));
    t.delete(1, 3);
  });
  assert.equal(ownGrowthBreaksLimit(deleted, base, limits), false, 'five characters left of eight');
  const embedded = grown((t) => {
    t.insert(1, 'p'.repeat(3));
    t.insertEmbed(4, { image: 'x' });
    t.insert(5, 'q'.repeat(3));
  });
  assert.equal(ownGrowthBreaksLimit(embedded, base, limits), false, 'an embed ends a run');
  const nested = grown((t) => {
    t.insert(1, 'p'.repeat(3));
    t.insertEmbed(4, new Y.XmlElement('paragraph'));
    t.insert(5, 'q'.repeat(3));
  });
  assert.equal(ownGrowthBreaksLimit(nested, base, limits), false, 'an element inside the text ends a run');
});
