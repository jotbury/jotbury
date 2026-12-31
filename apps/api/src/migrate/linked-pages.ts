// Cells of a table can link to pages of Notion that are not in the export, and those links lead nowhere once Notion is closed.
// This asks Notion for the state of each such page, and says only how many there are of each kind. It reads, it changes
// nothing and writes no file, and nothing of a page is kept or printed: no id, no title, no word.
import fs from 'node:fs';
import path from 'node:path';
import { isValidNotionId, readJsonIfExists, safeNotionJsonPath } from './io.ts';
import { NotionApiError, NotionClient } from './notion-client.ts';
import type { ExportManifest, ExportedPageBundle, NotionBlock, NotionPage } from './types.ts';

const STATES = ['there with text', 'there without text', 'in the trash with text', 'in the trash without text', 'not found', 'not known'] as const;
type State = (typeof STATES)[number];

const plain = (id: string): string => id.replaceAll('-', '').toLowerCase();

/** The page that an address of Notion's opens: the id at the end of the path, or the one of a page opened beside a table (`p`). */
function pageIdIn(address: unknown): string | null {
  if (typeof address !== 'string' || !URL.canParse(address)) return null;
  const { hostname, pathname, searchParams } = new URL(address);
  if (!/(?:^|\.)notion\.(?:so|com|site)$/.test(hostname)) return null;
  const id = plain(searchParams.get('p') ?? '');
  if (/^[0-9a-f]{32}$/.test(id)) return id;
  return /[0-9a-f]{32}$/.exec(plain(pathname.replace(/\/+$/, '')))?.[0] ?? null;
}

/** The pages that the cells of the exported rows link to and that are not in the export themselves. */
export function linkedPagesNotExported(bundleDir: string): string[] {
  const manifest = readJsonIfExists<ExportManifest>(path.join(bundleDir, 'manifest.json'));
  if (!manifest) throw new Error('there is no export in this folder');
  const exported = new Set([...manifest.pageIds, ...manifest.rowIds, ...manifest.databaseIds].map(plain));
  const linked = new Set<string>();
  for (const rowId of manifest.rowIds.filter(isValidNotionId)) {
    const file = safeNotionJsonPath(path.join(bundleDir, 'rows'), rowId);
    if (!fs.existsSync(file)) continue;
    const { page } = JSON.parse(fs.readFileSync(file, 'utf8')) as ExportedPageBundle;
    for (const cell of Object.values(page.properties)) {
      const id = cell.type === 'url' ? pageIdIn(cell.url) : null;
      if (id && !exported.has(id)) linked.add(id);
    }
  }
  return [...linked];
}

/** Blocks that say nothing by themselves. What is not here (a picture, a file, a table, a kind nobody knows) counts as text. */
const EMPTY = new Set(['divider', 'breadcrumb', 'table_of_contents', 'column_list', 'column']);
const LINES = new Set(['paragraph', 'heading_1', 'heading_2', 'heading_3', 'heading_4', 'bulleted_list_item', 'numbered_list_item', 'to_do', 'toggle', 'quote', 'callout', 'code']);

function saysSomething(block: NotionBlock): boolean {
  if (block.children?.some(saysSomething)) return true;
  if (EMPTY.has(block.type)) return false;
  if (!LINES.has(block.type)) return true;
  const { rich_text } = block[block.type] as { rich_text?: Array<{ plain_text?: string }> };
  return (rich_text ?? []).some((t) => (t.plain_text ?? '').trim() !== '');
}

/** The text can also stand in a cell, when the page is a row of a table. */
const cellSaysSomething = (page: NotionPage): boolean =>
  Object.values(page.properties).some(
    (c) => (c.type === 'rich_text' && (c.rich_text ?? []).some((t) => (t.plain_text ?? '').trim() !== '')) || (c.type === 'files' && (c.files ?? []).length > 0),
  );

async function stateOf(client: NotionClient, id: string): Promise<State> {
  try {
    const page = await client.getPage(id);
    const text = cellSaysSomething(page) || (await client.getBlockChildrenRecursive(id)).some(saysSomething);
    return `${page.in_trash || page.archived ? 'in the trash' : 'there'} ${text ? 'with' : 'without'} text`;
  } catch (err) {
    return err instanceof NotionApiError && err.status === 404 ? 'not found' : 'not known';
  }
}

/** 0: none of the pages holds anything. 3: at least one does. 1: of at least one it is not known, or it did not run. */
export async function runLinkedPages(
  argv: string[],
  env: NodeJS.ProcessEnv,
  out: { log: (line: string) => void; error: (line: string) => void },
  pace: { minIntervalMs?: number; retryBaseDelayMs?: number } = {},
): Promise<number> {
  const [flag, bundleDir] = argv;
  if (flag !== '--bundle' || !bundleDir || argv.length !== 2) {
    out.error('usage: notion-linked-pages-cli.ts --bundle <folder of the export>');
    return 2;
  }
  const token = env.NOTION_TOKEN?.trim();
  if (!token) {
    out.error('failed: NOTION_TOKEN is not set');
    return 1;
  }
  let ids: string[];
  try {
    ids = linkedPagesNotExported(bundleDir);
  } catch {
    out.error('failed: there is no export in this folder that can be read');
    return 1;
  }
  const client = new NotionClient({ token, baseUrl: env.NOTION_API_URL, ...pace });
  const count = new Map<State, number>(STATES.map((s) => [s, 0]));
  for (const id of ids) {
    const state = await stateOf(client, id);
    count.set(state, count.get(state)! + 1);
  }
  out.log(`pages of Notion that cells link to and that are not in the export: ${ids.length}`);
  for (const [state, n] of count) out.log(`  ${state}: ${n}`);
  const [withText, open] = [
    count.get('there with text')! + count.get('in the trash with text')!,
    count.get('not found')! + count.get('not known')!,
  ];
  if (withText > 0) out.log('STOP: some of these pages hold text that is not in the export.');
  else if (open > 0) out.log('Not settled: see "not found" and "not known".');
  else out.log('Nothing is lost: none of these pages holds text.');
  return withText > 0 ? 3 : open > 0 ? 1 : 0;
}
