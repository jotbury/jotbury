import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODE_LANGUAGES,
  COLUMN_COUNTS,
  canToggleHeading,
  collectToc,
  columnDropPlan,
  foldExtraColumns,
  MAX_COLUMNS,
  MAX_STORED_COLUMNS,
  isCodeLanguage,
  isColumnCount,
  MAX_TOC_ENTRIES,
  MAX_TOC_TEXT,
  normalizeCodeLanguage,
  toggleHiddenFlags,
} from './editor-blocks.ts';

test('code language list is fixed, unique and starts with plain text', () => {
  assert.equal(CODE_LANGUAGES[0].id, '');
  assert.equal(new Set(CODE_LANGUAGES.map((l) => l.id)).size, CODE_LANGUAGES.length);
  assert.ok(CODE_LANGUAGES.length >= 20);
});

test('normalizeCodeLanguage keeps list ids, maps aliases, drops everything else', () => {
  assert.equal(normalizeCodeLanguage('python'), 'python');
  assert.equal(normalizeCodeLanguage(' Python '), 'python');
  assert.equal(normalizeCodeLanguage('js'), 'javascript');
  assert.equal(normalizeCodeLanguage('C#'), 'csharp');
  assert.equal(normalizeCodeLanguage('brainfuck'), null);
  assert.equal(normalizeCodeLanguage('"><script>'), null);
  assert.equal(normalizeCodeLanguage('__proto__'), null);
  assert.equal(normalizeCodeLanguage('constructor'), null);
  assert.equal(normalizeCodeLanguage(''), null);
  assert.equal(normalizeCodeLanguage(5), null);
  assert.equal(normalizeCodeLanguage(null), null);
});

test('isCodeLanguage accepts only stored ids', () => {
  assert.equal(isCodeLanguage('go'), true);
  assert.equal(isCodeLanguage('js'), false);
  assert.equal(isCodeLanguage(''), false);
  assert.equal(isCodeLanguage(3), false);
});

test('column counts are 2 or 3 only', () => {
  assert.deepEqual([...COLUMN_COUNTS], [2, 3]);
  assert.equal(isColumnCount(2), true);
  assert.equal(isColumnCount(3), true);
  assert.equal(isColumnCount(1), false);
  assert.equal(isColumnCount(4), false);
  assert.equal(isColumnCount('2'), false);
});

test('foldExtraColumns keeps 2 to 5 stored columns as they are and folds any beyond the fifth into it', () => {
  assert.deepEqual(foldExtraColumns([['a'], ['b']]), [['a'], ['b']]);
  assert.deepEqual(foldExtraColumns([['a'], ['b'], ['c']]), [['a'], ['b'], ['c']]);
  assert.deepEqual(foldExtraColumns([['a'], ['b'], ['c'], ['d', 'e'], ['f']]), [['a'], ['b'], ['c'], ['d', 'e'], ['f']]);
  assert.deepEqual(foldExtraColumns([['a'], ['b'], ['c'], ['d'], ['e'], ['f', 'g'], ['h']]), [['a'], ['b'], ['c'], ['d'], ['e', 'f', 'g', 'h']]);
  assert.equal(MAX_STORED_COLUMNS, 5);
  assert.equal(MAX_COLUMNS, 3, 'new layouts are still 2 or 3 columns');
});

test('columnDropPlan', () => {
  assert.equal(columnDropPlan(null, 'left'), 'wrap');
  assert.equal(columnDropPlan(null, 'right'), 'wrap');
  assert.equal(columnDropPlan(2, 'left'), 'insert-before');
  assert.equal(columnDropPlan(2, 'right'), 'insert-after');
  assert.equal(columnDropPlan(3, 'left'), 'reject');
  assert.equal(columnDropPlan(5, 'right'), 'reject');
});

const h = (level: number, text: string) => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });

test('collectToc lists H1-H3 with text, counts every heading for the ordinal', () => {
  const doc = {
    type: 'doc',
    content: [
      h(1, 'One'),
      h(4, 'Skipped level four'),
      { type: 'heading', attrs: { level: 2 } },
      { type: 'columnList', content: [{ type: 'column', content: [h(2, '  Two  \n b ')] }] },
      { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text' }, { type: 'text', text: 'b' }] },
      { type: 'heading', attrs: { level: 9 }, content: [{ type: 'text', text: 'bad level' }] },
    ],
  };
  assert.deepEqual(collectToc(doc), [
    { level: 1, text: 'One', ordinal: 0 },
    { level: 2, text: 'Two b', ordinal: 3 },
    { level: 3, text: 'a b', ordinal: 4 },
  ]);
});

test('collectToc tolerates junk and deep nesting', () => {
  assert.deepEqual(collectToc(null), []);
  assert.deepEqual(collectToc(undefined), []);
  assert.deepEqual(collectToc({ type: 'doc' }), []);
  let deep: Record<string, unknown> = h(1, 'deep');
  for (let i = 0; i < 80; i++) deep = { type: 'blockquote', content: [deep] };
  assert.deepEqual(collectToc(deep), []);
  let deepText: Record<string, unknown> = { type: 'text', text: 'x' };
  for (let i = 0; i < 80; i++) deepText = { type: 'bold', content: [deepText] };
  assert.deepEqual(collectToc({ type: 'heading', attrs: { level: 1 }, content: [deepText as never] }), []);
});

test('canToggleHeading is H1-H3', () => {
  assert.equal(canToggleHeading(1), true);
  assert.equal(canToggleHeading(3), true);
  assert.equal(canToggleHeading(4), false);
  assert.equal(canToggleHeading('2'), false);
});

test('toggleHiddenFlags: a closed toggle heading hides up to the next heading of same or higher level', () => {
  const p = { level: null, collapsible: false, open: true };
  const t = (level: number, open: boolean) => ({ level, collapsible: true, open });
  const plain = (level: number) => ({ level, collapsible: false, open: true });
  assert.deepEqual(toggleHiddenFlags([]), []);
  assert.deepEqual(toggleHiddenFlags([t(2, true), p, p]), [false, false, false]);
  assert.deepEqual(toggleHiddenFlags([t(2, false), p, plain(3), t(3, false), plain(2), p]), [false, true, true, true, false, false]);
  assert.deepEqual(toggleHiddenFlags([t(1, false), p, t(2, true), plain(1)]), [false, true, true, false]);
  assert.deepEqual(toggleHiddenFlags([plain(2), { level: 2, collapsible: false, open: false }, p]), [false, false, false]);
});

test('collectToc caps the number of entries and each entry text, but still counts every heading', () => {
  assert.equal(MAX_TOC_ENTRIES, 500);
  assert.equal(MAX_TOC_TEXT, 200);
  const many = { type: 'doc', content: Array.from({ length: MAX_TOC_ENTRIES + 25 }, (_, i) => h(1, `H${i}`)) };
  const toc = collectToc(many);
  assert.equal(toc.length, MAX_TOC_ENTRIES);
  assert.equal(toc[0].text, 'H0');
  assert.equal(toc[MAX_TOC_ENTRIES - 1].text, `H${MAX_TOC_ENTRIES - 1}`);
  assert.equal(toc[MAX_TOC_ENTRIES - 1].ordinal, MAX_TOC_ENTRIES - 1);

  const long = collectToc({ type: 'doc', content: [h(2, 'x'.repeat(MAX_TOC_TEXT + 100)), h(2, 'y'.repeat(MAX_TOC_TEXT))] });
  assert.equal(long[0].text, 'x'.repeat(MAX_TOC_TEXT));
  assert.equal(long[1].text, 'y'.repeat(MAX_TOC_TEXT));
});
