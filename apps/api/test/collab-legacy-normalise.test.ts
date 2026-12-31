import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { sanitizeDocContent } from '../src/blocks/service.ts';
import { docJsonToYDoc } from '../src/collab/seed.ts';
import { validateYDoc, yXmlFragmentToDocJson } from '../src/collab/validate.ts';
import { normaliseLegacyYDoc } from '../src/collab/legacy.ts';
import type { DocNode } from '../src/blocks/doc-edit.ts';
import { callout, cell, cells, doc as page, inOrder, n, p, RULES, toggle, ul } from './helpers/callout-shapes.ts';
import { loadEditorSchema } from './helpers/editor-schema.ts';

// Pure tests for collab/legacy.ts: a Y document stored before the 12ea28a sanitiser change is normalised IN PLACE to
// exactly what the sanitiser now writes, and a client still holding the old state merges the fix without duplicates.

// Before the first test: with --test-force-exit the run ends when the tests known so far have ended.
const editor = await loadEditorSchema();

const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

const LEGACY_FIXTURES: Record<string, Record<string, unknown>> = {
  codeTs: {
    type: 'doc',
    content: [
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'const legacyTs = 1;' }] },
      para('LegacyTsAfter'),
    ],
  },
  codeCobol: {
    type: 'doc',
    content: [{ type: 'codeBlock', attrs: { language: 'cobol-x' }, content: [{ type: 'text', text: 'LegacyCobolLine' }] }],
  },
  h4Collapsible: {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 4, collapsible: true, open: true }, content: [{ type: 'text', text: 'LegacyH4Heading' }] },
      para('LegacyH4Body'),
    ],
  },
};

function projection(doc: Y.Doc): Record<string, unknown> {
  const res = yXmlFragmentToDocJson(doc.getXmlFragment('default'));
  assert.ok(res.doc, res.error);
  return res.doc;
}

/** The validator takes an alias of a listed language as its id and a plain unlisted name as no language (collab/validate.ts). */
const VALID_AS_STORED = new Set(['codeTs', 'codeCobol']);

for (const [name, legacy] of Object.entries(LEGACY_FIXTURES)) {
  test(`legacy ${name}: ${VALID_AS_STORED.has(name) ? 'valid' : 'invalid'} as stored, normalised in place to the sanitiser's output, idempotent`, () => {
    const doc = docJsonToYDoc(legacy);
    assert.equal(validateYDoc(doc).valid, VALID_AS_STORED.has(name), 'the strict validator on the stored legacy form');
    assert.equal(normaliseLegacyYDoc(doc), 'changed');
    const v = validateYDoc(doc);
    assert.equal(v.valid, true, v.reason);
    // Equal to what the sanitiser writes for the same legacy JSON.
    assert.deepEqual(JSON.parse(v.sanitizedJson as string), JSON.parse(sanitizeDocContent('doc', JSON.stringify(legacy)) as string));
    assert.equal(normaliseLegacyYDoc(doc), 'unchanged', 'a second pass changes nothing');
  });

  test(`legacy ${name}: a client holding the OLD state merges the normalisation without duplicating content`, () => {
    const server = docJsonToYDoc(legacy);
    const oldState = Y.encodeStateAsUpdate(server);
    const oldClient = new Y.Doc();
    Y.applyUpdate(oldClient, oldState);

    normaliseLegacyYDoc(server);
    // Exchange both ways, as the sync protocol does on reconnect.
    Y.applyUpdate(server, Y.encodeStateAsUpdate(oldClient, Y.encodeStateVector(server)));
    Y.applyUpdate(oldClient, Y.encodeStateAsUpdate(server, Y.encodeStateVector(oldClient)));

    assert.deepEqual(projection(oldClient), projection(server));
    assert.equal(validateYDoc(server).valid, true);
    const text = JSON.stringify(projection(server));
    for (const m of JSON.stringify(legacy).match(/Legacy[A-Za-z0-9]+|legacyTs/g) ?? []) {
      assert.equal(text.split(m).length - 1, 1, `${m} appears exactly once`);
    }
  });
}

const FIVE_COLUMNS = {
  type: 'doc',
  content: [{ type: 'columnList', content: [1, 2, 3, 4, 5].map((i) => ({ type: 'column', content: [para(`LegacyCol${i}`)] })) }],
};

test('a stored 5-column layout is valid as it is and is not touched by the normaliser', () => {
  const doc = docJsonToYDoc(FIVE_COLUMNS);
  assert.equal(validateYDoc(doc).valid, true);
  const before = JSON.stringify(projection(doc));
  assert.equal(normaliseLegacyYDoc(doc), 'unchanged');
  assert.equal(JSON.stringify(projection(doc)), before);
});

test('an offline edit in column 5 merges after the server normalised another block (review finding 6)', () => {
  const legacy = { type: 'doc', content: [...FIVE_COLUMNS.content, ...(LEGACY_FIXTURES.codeTs.content as unknown[])] };
  const server = docJsonToYDoc(legacy);
  const offline = new Y.Doc();
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(server));
  // Offline client types into column 5 while the server normalises on load.
  const col5 = (offline.getXmlFragment('default').get(0) as Y.XmlElement).get(4) as Y.XmlElement;
  ((col5.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'OfflineEdit ');
  assert.equal(normaliseLegacyYDoc(server), 'changed');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(offline, Y.encodeStateVector(server)));
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(server, Y.encodeStateVector(offline)));
  const text = JSON.stringify(projection(server));
  assert.ok(text.includes('OfflineEdit LegacyCol5'), 'the offline edit survives');
  assert.deepEqual(projection(offline), projection(server));
  assert.equal(validateYDoc(server).valid, true);
});

test('the walk stops at the validator node budget and reports over_budget', () => {
  // 25,000 paragraphs, each an element plus a text node, then a legacy code block: 50,001 nodes before it.
  const doc = docJsonToYDoc({
    type: 'doc',
    content: [
      ...Array.from({ length: 25_000 }, (_, i) => para(`p${i}`)),
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'late' }] },
    ],
  });
  assert.equal(normaliseLegacyYDoc(doc), 'over_budget');
  // Top-level text nodes count too.
  const flat = new Y.Doc();
  flat.getXmlFragment('default').insert(0, Array.from({ length: 50_000 }, (_, i) => {
    const t = new Y.XmlText(`t${i}`);
    return t;
  }));
  assert.equal(normaliseLegacyYDoc(flat), 'over_budget');
  // An element can be the one that crosses the limit (empty paragraphs are one node each).
  const empties = docJsonToYDoc({ type: 'doc', content: Array.from({ length: 50_000 }, () => ({ type: 'paragraph' })) });
  assert.equal(normaliseLegacyYDoc(empties), 'over_budget');
});

test('over the budget a callout with blocks inside is not replaced any more', () => {
  const doc = docJsonToYDoc(page(callout(p('one')), ...Array.from({ length: 50_000 }, () => p())));
  const before = Y.encodeStateVector(doc);
  assert.equal(normaliseLegacyYDoc(doc), 'over_budget');
  assert.deepEqual(Y.encodeStateVector(doc), before);
});

test('a document at the node budget is still walked', () => {
  const doc = docJsonToYDoc({
    type: 'doc',
    content: [
      ...Array.from({ length: 24_998 }, (_, i) => para(`p${i}`)),
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'late' }] },
    ],
  });
  assert.equal(normaliseLegacyYDoc(doc), 'changed');
});

test('current forms and other nodes are left untouched (returns false)', () => {
  const doc = docJsonToYDoc({
    type: 'doc',
    content: [
      { type: 'codeBlock', attrs: { language: 'typescript' }, content: [{ type: 'text', text: 'x' }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'plain' }] },
      { type: 'heading', attrs: { level: 2, collapsible: true }, content: [{ type: 'text', text: 'h2' }] },
      { type: 'heading', attrs: { level: 4, collapsible: false }, content: [{ type: 'text', text: 'h4' }] },
      { type: 'heading', attrs: { collapsible: true }, content: [{ type: 'text', text: 'no level = H1' }] },
      { type: 'columnList', content: [1, 2, 3].map((i) => ({ type: 'column', content: [para(`c${i}`)] })) },
      { type: 'blockquote', content: [para('quoted')] },
    ],
  });
  const before = JSON.stringify(projection(doc));
  assert.equal(normaliseLegacyYDoc(doc), 'unchanged');
  assert.equal(JSON.stringify(projection(doc)), before);
});

test('nested legacy forms inside other blocks are normalised; a column list is never restructured', () => {
  const doc = docJsonToYDoc({
    type: 'doc',
    content: [
      { type: 'blockquote', content: [{ type: 'codeBlock', attrs: { language: 'JS' }, content: [{ type: 'text', text: 'n' }] }] },
      {
        type: 'columnList',
        content: [
          ...[1, 2, 3, 4].map((i) => ({ type: 'column', content: [para(`k${i}`)] })),
          para('stray'),
        ],
      },
    ],
  });
  const fragment = doc.getXmlFragment('default');
  fragment.insert(fragment.length, [new Y.XmlText('top-level text')]);
  assert.equal(normaliseLegacyYDoc(doc), 'changed');
  const out = projection(doc);
  assert.match(JSON.stringify(out), /"language":"javascript"/);
  const list = (out.content as Array<{ type: string; content: Array<{ type: string }> }>)[1];
  assert.deepEqual(list.content.map((c) => c.type), ['column', 'column', 'column', 'column', 'paragraph']);
  // The stray paragraph is not legacy: the validator still rejects the document (fail closed upstream).
  assert.equal(validateYDoc(doc).valid, false);
});

test('a hostile document is not made valid by normalisation (validator contract unchanged)', () => {
  const doc = new Y.Doc();
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  t.insert(0, 'click', { link: { href: 'javascript:alert(1)' } });
  p.insert(0, [t]);
  const code = new Y.XmlElement('codeBlock');
  code.setAttribute('language', 'ts');
  doc.getXmlFragment('default').insert(0, [p, code]);
  assert.equal(validateYDoc(doc).valid, false);
  normaliseLegacyYDoc(doc);
  assert.equal(validateYDoc(doc).valid, false);
});

test('a document nested deeper than the validator allows is not walked past the limit', () => {
  let node: Record<string, unknown> = { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'deep' }] };
  for (let i = 0; i < 70; i++) node = { type: 'blockquote', content: [node] };
  const doc = docJsonToYDoc({ type: 'doc', content: [node] });
  assert.equal(normaliseLegacyYDoc(doc), 'unchanged');
  assert.match(doc.getXmlFragment('default').toString(), /language="ts"/);
  assert.equal(validateYDoc(doc).valid, false);
});

// ---------------------------------------------------------------------------------------------------------------------
// A callout with blocks inside (blocks/callout-lines.ts). The editor leaves it out of the page, and with it whatever
// cannot be without it, so a browser that had the page open before the repair holds a copy without those words and
// sends that deletion when it comes back.

const table = (...rows: DocNode[][]): DocNode => ({ type: 'table', attrs: {}, content: rows.map((content) => ({ type: 'tableRow', attrs: {}, content })) });
const tall = (made: DocNode): DocNode => ({ ...made, attrs: { ...made.attrs, rowspan: 2 } });

const CALLOUTS: Record<string, DocNode[]> = {
  ...Object.fromEntries(Object.entries(RULES).map(([name, [came]]) => [name, came])),
  'alone in a toggle': [toggle(callout(p('one')))],
  'alone in a toggle in a quote in a column': [n('columnList', n('column', n('blockquote', toggle(callout(p('one'))))), n('column', p('two')))],
  'alone in one of two columns': [n('columnList', n('column', callout(p('one'))), n('column', p('two')))],
  'alone in one of three columns': [n('columnList', n('column', callout(p('one'))), n('column', p('two')), n('column', p('three')))],
  'alone in a cell': [cells(cell(callout(p('one'))), cell(p('two')))],
  'alone in the only cell': [cells(cell(callout(p('one'))))],
  'alone in a cell below others': [table([cell(p('one')), cell(p('two'))], [cell(callout(p('three'))), cell(p('four'))])],
  'alone in every cell of a row': [table([cell(p('one')), cell(p('two'))], [cell(callout(p('three'))), cell(callout(p('four')))])],
  'alone in a cell beside one that is two rows high': [table([tall(cell(p('one'))), cell(callout(p('two')))], [cell(p('three'))], [cell(p('four')), cell(p('five'))])],
  'alone in a cell that is two rows high': [table([tall(cell(callout(p('one')))), cell(p('two'))], [cell(p('three'))], [cell(p('four')), cell(p('five'))])],
  'behind a bullet that has others': [n('bulletList', n('listItem', p('one'), callout(p('two'))), n('listItem', p('three')))],
};

const copyOf = (state: Uint8Array): Y.Doc => {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, state);
  return copy;
};
/** The document as the page would be saved from this copy, which has to be valid for that. */
const saved = (copy: Y.Doc): DocNode => {
  const { valid, reason, sanitizedJson } = validateYDoc(copy);
  assert.equal(valid, true, reason);
  return JSON.parse(sanitizedJson as string) as DocNode;
};
/** Both ways, as the sync protocol does when a browser comes back. */
function meet(server: Y.Doc, browser: Y.Doc): void {
  Y.applyUpdate(server, Y.encodeStateAsUpdate(browser, Y.encodeStateVector(server)));
  Y.applyUpdate(browser, Y.encodeStateAsUpdate(server, Y.encodeStateVector(browser)));
}

for (const [name, came] of Object.entries(CALLOUTS)) {
  test(`a stored callout with blocks inside, ${name}: repaired as the sanitiser does it, and its words stand there once in every copy`, () => {
    const old = page(p('above'), ...came, p('below'));
    const server = docJsonToYDoc(old);
    const before = Y.encodeStateAsUpdate(server);
    assert.equal(validateYDoc(server).valid, false, 'as it is stored the page would open locked');
    assert.equal(normaliseLegacyYDoc(server), 'changed');
    const expected = JSON.parse(sanitizeDocContent('doc', JSON.stringify(old)) as string) as DocNode;
    assert.deepEqual(saved(server), expected);
    assert.equal(inOrder(expected), inOrder(old));
    // The old one is taken out through a part of Yjs that is not public: its own count of the children has to follow.
    const { length } = server.getXmlFragment('default');
    assert.equal(length, server.getXmlFragment('default').toArray().length);
    const once = Y.encodeStateAsUpdate(server);
    assert.equal(normaliseLegacyYDoc(server), 'unchanged', 'a second pass changes nothing');
    assert.deepEqual(Y.encodeStateAsUpdate(server), once);

    const lost = copyOf(editor.opened(before));
    const lostToo = copyOf(editor.opened(before));
    assert.notDeepEqual(projection(lost), projection(copyOf(before)), 'the browser has taken something out of its copy');
    for (const browser of [copyOf(before), lost]) {
      const again = copyOf(once);
      meet(again, browser);
      assert.deepEqual(saved(again), expected, 'on the server');
      assert.deepEqual(saved(browser), expected, 'in the browser');
    }
    // Several that come back to the same server, and what their editors then make of it: there is nothing left to do.
    const again = copyOf(once);
    for (const browser of [lost, lostToo]) meet(again, browser);
    for (const state of [once, Y.encodeStateAsUpdate(again)]) assert.deepEqual(saved(copyOf(editor.opened(state))), expected);
  });
}

test('what a browser typed beside a callout with blocks inside is kept: only what it does not show is replaced', () => {
  const columns = (...bodies: DocNode[]) => n('columnList', ...bodies.map((body) => n('column', body)));
  const server = docJsonToYDoc(page(toggle(callout(p('one'), ul('two')), p('three')), callout('four'), columns(callout(p('five')), p('six'), p('seven'))));
  const browser = copyOf(editor.opened(Y.encodeStateAsUpdate(server)));
  const at = (...path: number[]) => path.reduce((el, i) => el.get(i) as Y.XmlElement, browser.getXmlFragment('default') as Y.XmlFragment);
  assert.deepEqual([at(0, 1, 0).toString(), at(2).toArray().length], ['<paragraph>three</paragraph>', 2], 'the callout and the first column are gone from the copy');
  for (const path of [[0, 1, 0, 0], [1, 0], [2, 1, 0, 0]]) (at(...path) as unknown as Y.XmlText).insert(0, 'typed ');
  assert.equal(normaliseLegacyYDoc(server), 'changed');
  meet(server, browser);
  assert.deepEqual(projection(server), page(toggle(callout('one'), ul('two'), p('typed three')), callout('typed four'), columns(callout('five'), p('six'), p('typed seven'))));
  assert.deepEqual(projection(browser), projection(server));
});

test('what a browser typed in a table is kept in the other rows, and in the row of the callout if the server had it', () => {
  const server = docJsonToYDoc(page(table([cell(p('one')), cell(p('two'))], [cell(callout(p('three'))), cell(p('four'))])));
  const browser = copyOf(editor.opened(Y.encodeStateAsUpdate(server)));
  const type = (row: number, text: string) => {
    const words = (browser.getXmlFragment('default').get(0) as Y.XmlElement).get(row) as Y.XmlElement;
    (((words.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, text);
  };
  assert.match(((browser.getXmlFragment('default').get(0) as Y.XmlElement).get(1) as Y.XmlElement).get(0).toString(), />four</, 'the callout is gone, the last cell stands in its place');
  type(0, 'typed ');
  type(1, 'not sent ');
  assert.equal(normaliseLegacyYDoc(server), 'changed');
  meet(server, browser);
  const expected = page(table([cell(p('typed one')), cell(p('two'))], [cell(callout('three')), cell(p('four'))]));
  assert.deepEqual(saved(server), expected);
  assert.deepEqual(saved(copyOf(editor.opened(Y.encodeStateAsUpdate(browser)))), expected, 'and no row is lengthened');
});

/** Repairs a page of so many callouts. `steps`: how often Yjs looked at a piece of the page, for finding its place there. */
function repairOf(callouts: number) {
  const server = docJsonToYDoc(page(...Array.from({ length: callouts }, (_, i) => callout(p(`${i}`)))));
  const deleted = Object.getOwnPropertyDescriptor(Y.Item.prototype, 'deleted')!;
  let steps = 0;
  // Every walk over the children of an element asks each one whether it is deleted.
  Object.defineProperty(Y.Item.prototype, 'deleted', {
    ...deleted,
    get() {
      steps += 1;
      return deleted.get!.call(this);
    },
  });
  try {
    assert.equal(normaliseLegacyYDoc(server), 'changed');
  } finally {
    Object.defineProperty(Y.Item.prototype, 'deleted', deleted);
  }
  return { server, steps };
}

test('as many callouts as a page can hold are repaired without keeping the server busy', () => {
  // Counted and not timed: a time says as much about the machine, and most of it is Yjs tidying up its own list once at the
  // end, which grows faster than the page (2 s here at the most). What the repair itself does costs the same number of steps
  // for each callout on a page of any size. Found by its number instead of beside the element, it is more for each one before.
  const each = repairOf(100).steps / 100;
  const { server, steps } = repairOf(16_600);
  assert.ok(steps / 16_600 < each * 2, `${steps / 16_600} steps for each of 16,600 callouts, ${each} for each of 100`);
  assert.equal(inOrder(saved(server)), Array.from({ length: 16_600 }, (_, i) => i).join(' '));
});

test('a callout with something in it that is refused whatever its shape stays as it is, and the page invalid', () => {
  const server = docJsonToYDoc(page(callout(p('one'), { ...p('two'), attrs: { constructor: 'x' } }), callout(p('three'))));
  assert.equal(normaliseLegacyYDoc(server), 'changed');
  assert.match(server.getXmlFragment('default').toString(), /^<callout [^>]*><paragraph>one<\/paragraph><paragraph [^>]*>two<\/paragraph><\/callout><callout [^>]*>three<\/callout>$/);
  assert.equal(validateYDoc(server).valid, false);
});

test('in a table row that holds what no page may hold, nothing is repaired and the page stays invalid', () => {
  const server = docJsonToYDoc(page(table([cell(callout(p('one'))), cell(p('two'))], [cell(p('three')), cell(p('four'))])));
  const row = (server.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlElement;
  row.push([new Y.XmlHook('x') as unknown as Y.XmlElement]);
  const before = Y.encodeStateAsUpdate(server);
  assert.equal(normaliseLegacyYDoc(server), 'unchanged');
  assert.deepEqual(Y.encodeStateAsUpdate(server), before);
  assert.equal(validateYDoc(server).valid, false);
});
