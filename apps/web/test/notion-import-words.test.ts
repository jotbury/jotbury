import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NotionImportItem } from '@jotbury/shared';
import {
  KNOWN_NOTE_KINDS,
  OTHER_NOTE_KINDS,
  buildTree,
  chosenIds,
  failureText,
  missedText,
  noteText,
  refusalText,
} from '../src/io/notion-import-words.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATE_DIR = path.resolve(HERE, '../../../apps/api/src/migrate');

function readWarnKinds(filePath: string): string[] {
  const src = fs.readFileSync(filePath, 'utf8');
  const kinds = new Set<string>();
  for (const m of src.matchAll(/\bwarn\(\s*'([^']+)'\s*\)/g)) {
    kinds.add(m[1]);
  }
  for (const m of src.matchAll(/\bnoteCell\(\s*'([^']+)'/g)) {
    kinds.add(m[1]);
  }
  // Dynamic ternary calls in import.ts and blocks-map.ts.
  for (const m of src.matchAll(/\bwarn\([^;]*\?\s*'([^']+)'\s*:\s*'([^']+)'\s*\)/g)) {
    kinds.add(m[1]);
    kinds.add(m[2]);
  }
  // Template-literal kinds: `${kind}_out_of_sight` and `${kind}_deleted_in_jotbury`.
  if (src.includes('`${kind}_out_of_sight`')) {
    kinds.add('page_out_of_sight');
    kinds.add('database_out_of_sight');
  }
  if (src.includes('`${kind}_deleted_in_jotbury`')) {
    kinds.add('page_deleted_in_jotbury');
    kinds.add('database_deleted_in_jotbury');
    kinds.add('row_deleted_in_jotbury');
  }
  return [...kinds];
}

function readLossesKinds(filePath: string): string[] {
  const src = fs.readFileSync(filePath, 'utf8');
  const block = src.match(/const LOSSES[^=]*=\s*new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(block, 'LOSSES set should exist in apps/api/src/migrate/io.ts');
  return [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

test('every warn kind in api migrate sources has a message or is listed in OTHER_NOTE_KINDS', () => {
  const allKinds = new Set<string>([
    ...readWarnKinds(path.join(MIGRATE_DIR, 'import.ts')),
    ...readWarnKinds(path.join(MIGRATE_DIR, 'blocks-map.ts')),
    ...readLossesKinds(path.join(MIGRATE_DIR, 'io.ts')),
  ]);
  assert.ok(allKinds.size > 20, 'expected to find warning kinds from migrate sources');

  for (const kind of allKinds) {
    assert.ok(
      KNOWN_NOTE_KINDS.has(kind) || OTHER_NOTE_KINDS.has(kind),
      `warning kind "${kind}" is missing from NOTE_MESSAGES and OTHER_NOTE_KINDS`,
    );
  }
});

test('noteText returns plain English for known kinds and fallback for other/unknown kinds', () => {
  assert.equal(
    noteText('person_without_account', 3),
    '3 mentions of people who have no account here are kept as names',
  );
  assert.equal(
    noteText('person_without_account', 1),
    '1 mention of a person who has no account here is kept as a name',
  );
  assert.equal(noteText('gone_from_notion', 2), '2 other small differences');
  assert.equal(noteText('something_new', 1), '1 other small difference');
  assert.equal(noteText('something_new', 4), '4 other small differences');
});

test('failureText handles every NotionImportFailure code', () => {
  assert.match(failureText('bad_key', 'listing'), /key/i);
  assert.match(failureText('nothing_shared', 'listing'), /shared/i);
  assert.match(failureText('nothing_read', 'reading'), /read/i);
  assert.match(failureText('notion_unreachable', 'reading'), /reached/i);
  assert.match(failureText('too_big', 'reading'), /large/i);
  assert.match(failureText('too_slow', 'importing'), /long/i);
  assert.match(failureText('import_already_running', 'importing'), /running/i);
  assert.match(failureText('stopped', 'importing'), /stays/i);
  assert.match(failureText('stopped', 'reading'), /cancelled/i);
  assert.match(failureText('failed', 'listing'), /looking up/i);
});

test('missedText formats titles and known reasons in plain English', () => {
  assert.equal(
    missedText({ kind: 'page', title: 'Notes', code: 'notion_unreachable' }),
    'Page "Notes": Notion could not be reached.',
  );
  assert.equal(
    missedText({ kind: 'file', title: null, code: 'UnsupportedMediaTypeError' }),
    'File: this file type is not supported.',
  );
  assert.equal(
    missedText({ kind: 'table', title: 'Tasks', code: 'UNKNOWN' }),
    'Table "Tasks" could not be copied.',
  );
});

test('refusalText handles known error codes and default', () => {
  assert.match(refusalText('wrong_step'), /another window/i);
  assert.match(refusalText('import_running'), /still running/i);
  assert.match(refusalText('busy'), /busy/i);
  assert.match(refusalText('other'), /try again/i);
});

test('buildTree nests children in list order and treats missing parents as roots', () => {
  const items: NotionImportItem[] = [
    { id: 'a', kind: 'page', title: 'A', icon: null, parentId: null },
    { id: 'b', kind: 'page', title: 'B', icon: null, parentId: 'a' },
    { id: 'c', kind: 'table', title: 'C', icon: null, parentId: 'missing' },
    { id: 'd', kind: 'page', title: 'D', icon: null, parentId: 'a' },
    { id: 'e', kind: 'page', title: 'E', icon: null, parentId: 'b' },
  ];

  const tree = buildTree(items);
  assert.deepEqual(
    tree.map((n) => n.id),
    ['a', 'c'],
  );
  assert.deepEqual(
    tree[0].children.map((n) => n.id),
    ['b', 'd'],
  );
  assert.deepEqual(
    tree[0].children[0].children.map((n) => n.id),
    ['e'],
  );
});

test('chosenIds returns only topmost ticked ids in list order', () => {
  const items: NotionImportItem[] = [
    { id: 'a', kind: 'page', title: 'A', icon: null, parentId: null },
    { id: 'b', kind: 'page', title: 'B', icon: null, parentId: 'a' },
    { id: 'c', kind: 'page', title: 'C', icon: null, parentId: 'b' },
    { id: 'd', kind: 'table', title: 'D', icon: null, parentId: null },
    { id: 'e', kind: 'page', title: 'E', icon: null, parentId: 'd' },
  ];

  assert.deepEqual(chosenIds(new Set(['a', 'b', 'c', 'e']), items), ['a', 'e']);
  assert.deepEqual(chosenIds(new Set(['b', 'c']), items), ['b']);
  assert.deepEqual(chosenIds(new Set(['missing']), items), []);
});
