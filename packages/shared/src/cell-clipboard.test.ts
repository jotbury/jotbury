import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildTsv,
  coerceClipboardValue as coerceOn,
  formatCellForClipboard,
  parseTsv,
  type ClipboardProperty,
} from './cell-clipboard.ts';

const coerceClipboardValue = (p: ClipboardProperty, text: string, options = { today: '2026-12-15' }) => coerceOn(p, text, options);

function prop(type: ClipboardProperty['type'], config: unknown = {}): ClipboardProperty {
  return { id: 'p1', type, config };
}

test('buildTsv and parseTsv handle plain, quoted, CRLF, and empty inputs', () => {
  assert.equal(buildTsv([['a', 'b'], ['c\td', 'e"f\ng']]), 'a\tb\n"c\td"\t"e""f\ng"');
  assert.deepEqual(parseTsv(''), []);
  assert.deepEqual(parseTsv('\n'), []);
  assert.deepEqual(parseTsv('a\tb\r\n"c\td"\t"e""f\ng"\n'), [
    ['a', 'b'],
    ['c\td', 'e"f\ng'],
  ]);
  assert.deepEqual(parseTsv('x\ty'), [['x', 'y']]);
});

test('formatCellForClipboard formats every property type', () => {
  const selectCfg = { options: [{ id: 'o1', name: 'Done' }, { id: 'o2', name: 'Todo' }] };
  const members = new Map([['u1', 'Priya']]);
  const rels = new Map([['r1', 'Task A']]);

  assert.equal(formatCellForClipboard(prop('text'), null), '');
  assert.equal(formatCellForClipboard(prop('title'), 'Hello'), 'Hello');
  assert.equal(formatCellForClipboard(prop('text'), 123), '');
  assert.equal(formatCellForClipboard(prop('number'), 42), '42');
  assert.equal(formatCellForClipboard(prop('number'), Number.NaN), '');
  assert.equal(formatCellForClipboard(prop('checkbox'), true), 'true');
  assert.equal(formatCellForClipboard(prop('checkbox'), false), 'false');

  assert.equal(formatCellForClipboard(prop('select', selectCfg), 'o1'), 'Done');
  assert.equal(formatCellForClipboard(prop('select', selectCfg), 'missing'), '');
  assert.equal(formatCellForClipboard(prop('select', selectCfg), 123), '');
  assert.equal(formatCellForClipboard(prop('select', { options: [null] }), 'o1'), '');
  assert.equal(formatCellForClipboard(prop('select'), 'o1'), '');

  assert.equal(formatCellForClipboard(prop('multi_select', selectCfg), ['o1', 123, 'missing', 'o2']), 'Done, Todo');
  assert.equal(formatCellForClipboard(prop('multi_select', selectCfg), 'bad'), '');

  assert.equal(formatCellForClipboard(prop('date'), { start: '2026-12-15' }), '2026-12-15');
  assert.equal(formatCellForClipboard(prop('date'), { start: '2026-12-15', end: '2026-12-18' }), '2026-12-15 -> 2026-12-18');
  assert.equal(formatCellForClipboard(prop('date'), []), '');
  assert.equal(formatCellForClipboard(prop('date'), { start: 1 }), '');

  assert.equal(formatCellForClipboard(prop('person'), ['u1', 'u2'], members), 'Priya, u2');
  assert.equal(formatCellForClipboard(prop('person'), ['u1']), 'u1');
  assert.equal(formatCellForClipboard(prop('person'), 'bad'), '');

  assert.equal(formatCellForClipboard(prop('created_by'), 'u1', members), 'Priya');
  assert.equal(formatCellForClipboard(prop('created_by'), 'u2'), 'u2');
  assert.equal(formatCellForClipboard(prop('created_by'), 5), '');

  assert.equal(formatCellForClipboard(prop('files'), [{ fileId: 'f1', name: 'a.pdf' }]), 'a.pdf');
  assert.equal(formatCellForClipboard(prop('files'), 'bad'), '');

  assert.equal(formatCellForClipboard(prop('relation'), ['r1', 'r2'], undefined, rels), 'Task A, r2');
  assert.equal(formatCellForClipboard(prop('relation'), ['r1']), 'r1');
  assert.equal(formatCellForClipboard(prop('relation'), 'bad'), '');

  assert.equal(formatCellForClipboard(prop('formula'), 'hi'), 'hi');
  assert.equal(formatCellForClipboard(prop('formula'), 3.5), '3.5');
  assert.equal(formatCellForClipboard(prop('formula'), true), 'true');
  assert.equal(formatCellForClipboard(prop('formula'), false), 'false');
  assert.equal(formatCellForClipboard(prop('rollup'), [1, 2]), '1, 2');
  assert.equal(formatCellForClipboard(prop('rollup'), ['a', { start: '2026-05-01' }, { start: '2026-05-01', end: '2026-05-03' }]), 'a, 2026-05-01, 2026-05-01 -> 2026-05-03');
  assert.equal(formatCellForClipboard(prop('formula'), { error: 'bad' }), '');
});

test('coerceClipboardValue skips computed, files, relation, and person cells', () => {
  for (const t of ['formula', 'rollup', 'autonumber', 'created_time', 'files', 'relation', 'person'] as const) {
    assert.deepEqual(coerceClipboardValue(prop(t), 'anything'), { ok: false, skip: true });
  }
});

test('coerceClipboardValue parses supported types and rejects invalid inputs', () => {
  const selectCfg = { options: [{ id: 'o1', name: 'In progress' }, { id: 'o2', name: 'Done' }] };

  assert.deepEqual(coerceClipboardValue(prop('title'), 'Row\nOne'), { ok: true, value: 'Row One' });
  assert.deepEqual(coerceClipboardValue(prop('title'), 'x'.repeat(501)), { ok: false });

  assert.deepEqual(coerceClipboardValue(prop('text'), '  '), { ok: true, value: null });
  assert.deepEqual(coerceClipboardValue(prop('text'), ' hello '), { ok: true, value: 'hello' });
  assert.deepEqual(coerceClipboardValue(prop('url'), 'javascript:alert(1)'), { ok: false });
  assert.deepEqual(coerceClipboardValue(prop('email'), 'a@b.com'), { ok: true, value: 'a@b.com' });
  assert.deepEqual(coerceClipboardValue(prop('phone'), 'not-a-phone'), { ok: false });
  assert.deepEqual(coerceClipboardValue(prop('phone'), '+1 555 123 4567'), { ok: true, value: '+1 555 123 4567' });

  assert.deepEqual(coerceClipboardValue(prop('number'), ''), { ok: true, value: null });
  assert.deepEqual(coerceClipboardValue(prop('number'), '42.5'), { ok: true, value: 42.5 });
  assert.deepEqual(coerceClipboardValue(prop('number'), 'abc'), { ok: false });

  assert.deepEqual(coerceClipboardValue(prop('checkbox'), 'YES'), { ok: true, value: true });
  assert.deepEqual(coerceClipboardValue(prop('checkbox'), '0'), { ok: true, value: false });
  assert.deepEqual(coerceClipboardValue(prop('checkbox'), ''), { ok: true, value: false });
  assert.deepEqual(coerceClipboardValue(prop('checkbox'), 'maybe'), { ok: false });

  assert.deepEqual(coerceClipboardValue(prop('select', selectCfg), ''), { ok: true, value: null });
  assert.deepEqual(coerceClipboardValue(prop('select', selectCfg), 'in progress'), { ok: true, value: 'o1' });
  assert.deepEqual(coerceClipboardValue(prop('status', selectCfg), 'unknown'), { ok: false });

  assert.deepEqual(coerceClipboardValue(prop('multi_select', selectCfg), ''), { ok: true, value: [] });
  assert.deepEqual(coerceClipboardValue(prop('multi_select', selectCfg), 'Done, in progress'), {
    ok: true,
    value: ['o2', 'o1'],
  });
  assert.deepEqual(coerceClipboardValue(prop('multi_select', selectCfg), 'Done, nope'), { ok: false });

  assert.deepEqual(coerceClipboardValue(prop('date'), ''), { ok: true, value: null });
  assert.deepEqual(coerceClipboardValue(prop('date'), '2026-12-15T10:00:00Z'), {
    ok: true,
    value: { start: '2026-12-15T10:00:00Z' },
  });
  assert.deepEqual(coerceClipboardValue(prop('date'), 'Dec 18', { today: '2026-12-15' }), {
    ok: true,
    value: { start: '2026-12-18' },
  });
  assert.deepEqual(coerceClipboardValue(prop('date'), 'not a date', { today: '2026-12-15' }), {
    ok: false,
  });
  assert.deepEqual(coerceClipboardValue(prop('date'), 'not a date'), { ok: false });
  assert.deepEqual(coerceClipboardValue(prop('date'), 'today', { today: '2026-12-31' }), { ok: true, value: { start: '2026-12-31' } });
  assert.deepEqual(coerceClipboardValue(prop('date'), 'tomorrow', { today: '2026-12-31' }), { ok: true, value: { start: '2027-01-01' } });
});
