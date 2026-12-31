// What the Notion import makes of every kind of block has to fit the editor's REAL schema. The live editor leaves out a
// block that does not fit, words and all, and the page is then stored without it: until 2026-12-22 that happened to every
// imported callout. Fake data only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeDocContent } from '../src/blocks/service.ts';
import { validateDocJson } from '../src/collab/validate.ts';
import { mapNotionBlocks, type BlockMapContext } from '../src/migrate/blocks-map.ts';
import { detectDroppedContent } from '../src/migrate/import.ts';
import type { NotionBlock } from '../src/migrate/types.ts';
import { loadEditorSchema } from './helpers/editor-schema.ts';

const { schema } = await loadEditorSchema();

const ID = '3f0e8a52-6a43-4a5e-9c1d-0b6f4f1a2b3c';
const FILE = 'https://files.example/a';
const ctx = {
  manifest: { files: { [FILE]: { localName: 'a' } } },
  idMap: { entries: { page: { jotburyId: ID, kind: 'page' }, database: { jotburyId: ID, hostingPageId: ID, kind: 'database' } } },
  usersByNotionIdOrEmail: new Map(),
  syncedBlocks: new Map(),
  media: { uploadImage: async () => ID, uploadFile: async () => ID },
  warn: () => {},
  fileUrlKey: (url: string) => url,
} as unknown as BlockMapContext;

const rich = (plain_text: string) => [{ type: 'text', plain_text }];
const block = (type: string, payload: object = {}, children?: NotionBlock[], id = type) =>
  ({ object: 'block', id, type, [type]: { rich_text: rich(`${type} words`), ...payload }, ...(children ? { children } : {}) }) as unknown as NotionBlock;
const inside = () => [block('paragraph'), block('to_do'), block('callout')];
const row = (...cells: object[][]) => ({ type: 'table_row', table_row: { cells } }) as unknown as NotionBlock;
const column = (...children: NotionBlock[]) => ({ type: 'column', column: {}, children }) as unknown as NotionBlock;
const columns = () => block('column_list', {}, [column(...inside()), column(block('paragraph'))]);
const table = () => block('table', { has_column_header: true }, [row(rich('a'), rich('b')), row(rich('c'), [])]);

const CASES: Record<string, NotionBlock> = {
  ...Object.fromEntries(
    ['paragraph', 'heading_1', 'heading_2', 'heading_3', 'heading_4', 'toggle', 'quote', 'callout', 'bulleted_list_item', 'numbered_list_item', 'to_do', 'code'].flatMap(
      (type) => [
        [type, block(type)],
        [`${type}, empty`, block(type, { rich_text: [] })],
        [`${type} with blocks below it`, block(type, {}, inside())],
      ],
    ),
  ),
  'toggle heading': block('heading_1', { is_toggleable: true }, inside()),
  ...Object.fromEntries(
    ['image', 'video', 'audio', 'file', 'pdf'].flatMap((type) => [
      [type, block(type, { type: 'file', file: { url: FILE }, caption: rich('caption') })],
      [`${type} from elsewhere`, block(type, { type: 'external', external: { url: 'https://example.com/a' }, caption: rich('caption') })],
      [`${type}, broken`, block(type, { type: 'file', file: {} })],
    ]),
  ),
  ...Object.fromEntries(
    ['bookmark', 'embed', 'link_preview'].flatMap((type) => [
      [type, block(type, { url: 'https://example.com/' })],
      [`${type}, no address`, block(type, { url: 'javascript:1' })],
    ]),
  ),
  divider: block('divider'),
  'table of contents': block('table_of_contents'),
  equation: block('equation', { expression: 'x^2' }),
  table: table(),
  'table without cells': block('table', {}, [row()]),
  columns: columns(),
  'columns in a column': block('column_list', {}, [column(columns()), column(block('paragraph'))]),
  'columns in a toggle': block('toggle', {}, [columns()]),
  'columns in a bullet': block('bulleted_list_item', {}, [columns()]),
  'table in a bullet': block('bulleted_list_item', {}, [table()]),
  'heading in a bullet': block('bulleted_list_item', {}, [block('heading_1')]),
  'page, not imported': block('child_page'),
  page: block('child_page', { title: 'x' }, undefined, 'page'),
  database: block('child_database', { title: 'x' }, undefined, 'database'),
  'link to a page': block('link_to_page', { page_id: 'page' }),
  'link to nowhere': block('link_to_page', { page_id: 'nowhere' }),
  'unknown block': block('breadcrumb'),
  'unknown block with blocks in it': block('template', {}, inside()),
  tab: block('tab', {}, inside()),
};

/** A column cannot hold columns. The import sees that words would go, reports the page as failed and does not write it. */
const REFUSED = ['columns in a column'];

test('every kind of Notion block fits the editor as it is stored, with all its words', async () => {
  const refused: string[] = [];
  for (const [name, notion] of Object.entries(CASES)) {
    const mapped = JSON.stringify({ type: 'doc', content: await mapNotionBlocks([notion], ctx) });
    const stored = sanitizeDocContent('doc', mapped) as string;
    if (detectDroppedContent(mapped, stored)) {
      refused.push(name);
      continue;
    }
    assert.doesNotThrow(() => schema.nodeFromJSON(JSON.parse(stored)).check(), `${name}: ${stored}`);
    assert.equal(validateDocJson(JSON.parse(stored)).valid, true, `${name}: taken by the live server`);
  }
  assert.deepEqual(refused, REFUSED);
  assert.equal(Object.keys(CASES).length, 77);
});
