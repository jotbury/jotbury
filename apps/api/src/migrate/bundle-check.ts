// The folder of an export against its manifest.json. The export writes down every file it made, with its length and hash; the
// import compares them all before it writes anything. Without that a file that did not come along (a copy that broke off) was
// simply not there, and the import counted what it found and said "ok".
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LINKED_VIEWS_FILE, isValidExportedFileName, isValidNotionId, readJsonIfExists, writeJsonAtomic } from './io.ts';
import type { ExportManifest, ExportedDatabaseBundle, ExportedPageBundle, NotionBlock } from './types.ts';

type Kind = 'table' | 'page' | 'row' | 'synced block' | 'picture' | 'file' | 'list of linked views';
interface Item { kind: Kind; id: string; file: string }
type State = 'missing' | 'empty' | 'cut off or changed' | 'unreadable' | 'not in the list';
type Found = { bytes: number; sha256: string } | 'missing' | 'unreadable';

const DIRS: ReadonlyArray<[dir: string, kind: Kind, ids: 'databaseIds' | 'pageIds' | 'rowIds' | null]> = [
  ['databases', 'table', 'databaseIds'],
  ['pages', 'page', 'pageIds'],
  ['rows', 'row', 'rowIds'],
  ['synced', 'synced block', null],
];
const NAMED = 10;
const COPY_AGAIN = 'Copy the whole folder again and run this again.';

/** The folder is not the whole export. Nothing was written. `lines` say what is missing, by kind and id, never by name. */
export class BundleNotWhole extends Error {
  readonly code = 'export_not_whole';
  readonly lines: string[];
  constructor(message: string, lines: string[] = []) {
    super(message);
    this.lines = lines;
  }
}

function lookAt(file: string): Found {
  try {
    if (!fs.lstatSync(file).isFile()) return 'unreadable'; // a link would lead out of the folder
    const data = fs.readFileSync(file);
    return { bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
  } catch (err) {
    return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '') ? 'missing' : 'unreadable';
  }
}

const pictureOrFile = (manifest: ExportManifest, name: string): Kind =>
  Object.values(manifest.files).some((f) => f.localName === name && f.mime?.startsWith('image/')) ? 'picture' : 'file';

/** What has to be there by the lists of ids in the manifest. An id or a name that is none is left to the import, which says so. */
function listed(manifest: ExportManifest): Item[] {
  return [
    ...DIRS.flatMap(([dir, kind, ids]) =>
      (ids ? manifest[ids] : []).filter(isValidNotionId).map((id) => ({ kind, id, file: `${dir}/${id}.json` }))),
    ...Object.values(manifest.files)
      .map((f) => f.localName)
      .filter(isValidExportedFileName)
      .map((name) => ({ kind: pictureOrFile(manifest, name), id: name, file: `files/${name}` })),
  ];
}

/** What a line of the list in the manifest stands for. The list comes from a file: nothing outside the folder is looked at. */
function itemOf(manifest: ExportManifest, file: string): Item | null {
  if (file === LINKED_VIEWS_FILE) return { kind: 'list of linked views', id: file, file };
  const [dir, name, ...more] = file.split('/');
  if (more.length > 0 || !name) return null;
  if (dir === 'files') return isValidExportedFileName(name) ? { kind: pictureOrFile(manifest, name), id: name, file } : null;
  const kind = DIRS.find(([d]) => d === dir)?.[1];
  const id = name.replace(/\.json$/, '');
  return kind && isValidNotionId(id) && name !== id ? { kind, id, file } : null;
}

function refuse(problems: Array<{ item: Item; state: State }>, total: number, what: string): void {
  if (problems.length === 0) return;
  const groups = new Map<string, string[]>();
  for (const { item, state } of problems) {
    const key = `${item.kind}, ${state}`;
    groups.set(key, [...(groups.get(key) ?? []), item.id]);
  }
  const lines = [...groups].map(([key, ids]) =>
    `${key}: ${ids.length} (${ids.slice(0, NAMED).join(' ')}${ids.length > NAMED ? ` and ${ids.length - NAMED} more` : ''})`);
  throw new BundleNotWhole(`${problems.length} of the ${total} files of this export are not there as they were exported. Nothing was written.`, [...lines, what]);
}

const isManifest = (m: Partial<ExportManifest> | null): boolean =>
  !!m && [m.databaseIds, m.pageIds, m.rowIds].every(Array.isArray) && !!m.files && typeof m.files === 'object';

/** `read`: how the caller reads its manifest. Whatever is no manifest any more says so in the same words. */
export function readManifest(read: () => ExportManifest | null): ExportManifest {
  let manifest: ExportManifest | null;
  try {
    manifest = read();
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new BundleNotWhole('manifest.json is empty or cut off. Nothing was written.', [COPY_AGAIN]);
  }
  if (!manifest) {
    throw new BundleNotWhole('manifest.json is not there: the export did not get to its end, or the copy did not. Nothing was written.', [
      `Run the export on the Mac until it says ok. ${COPY_AGAIN}`,
    ]);
  }
  if (!isManifest(manifest)) throw new BundleNotWhole('manifest.json is not the list of an export. Nothing was written.', [COPY_AGAIN]);
  return manifest;
}

const stopped = (): BundleNotWhole =>
  new BundleNotWhole('The export was stopped before its end. Nothing was written.', [`Run the export on the Mac again, it goes on where it stopped. ${COPY_AGAIN}`]);

/** Compares every file with the list in the manifest. Throws BundleNotWhole, or the folder is what the export wrote. */
export function checkBundle(dir: string, manifest: ExportManifest, except: string[] = [], what = COPY_AGAIN): void {
  if (manifest.unfinished) throw stopped();
  const { contents } = manifest;
  if (!contents || typeof contents !== 'object') {
    throw new BundleNotWhole('This export is from an older version of the exporter and does not list its files. Nothing was written.', [
      `On the Mac, where it was exported: notion-migrate-cli.ts complete --bundle with this folder (or run the export again). ${COPY_AGAIN}`,
    ]);
  }
  const problems: Array<{ item: Item; state: State }> = [];
  for (const item of listed(manifest)) if (!contents[item.file]) problems.push({ item, state: 'not in the list' });
  for (const [file, was] of Object.entries(contents)) {
    if (except.includes(file)) continue;
    const item = itemOf(manifest, file);
    if (!item) {
      problems.push({ item: { kind: 'file', id: '[invalid]', file }, state: 'unreadable' });
      continue;
    }
    const now = lookAt(path.join(dir, file));
    if (typeof now === 'string') problems.push({ item, state: now });
    else if (now.sha256 !== was?.sha256) problems.push({ item, state: now.bytes === 0 ? 'empty' : 'cut off or changed' });
  }
  refuse(problems, Object.keys(contents).length, what);
}

const EXPORT_ANEW = 'Run the export into a new, empty folder.';

/**
 * Writes down what the folder holds, at the end of an export. Everything the manifest and the pages name has to be there and
 * whole: what is not is never listed as if it were. A row that its table names and that is not there was not given by Notion.
 */
export function listContents(dir: string, manifest: ExportManifest): void {
  const problems: Array<{ item: Item; state: State }> = [];
  const contents: NonNullable<ExportManifest['contents']> = {};
  const queue = [...new Map(listed(manifest).map((item) => [item.file, item])).values()];
  const queued = new Set(queue.map((item) => item.file));
  const sizes = new Map(Object.values(manifest.files).map((f) => [`files/${f.localName}`, f.sizeBytes]));
  const readSynced = (blocks: NotionBlock[]): void => {
    for (const blk of blocks) {
      const id = blk.type === 'synced_block' && (blk.synced_block as { synced_from?: { block_id?: string } | null } | undefined)?.synced_from?.block_id;
      const file = `synced/${id}.json`;
      if (id && isValidNotionId(id) && !queued.has(file)) {
        queued.add(file);
        queue.push({ kind: 'synced block', id, file });
      }
      readSynced(blk.children ?? []);
    }
  };
  const rowIds = new Set(manifest.rowIds);
  const notGiven = new Map((manifest.notGiven ?? []).map((n) => [n.id, n]));
  for (const item of queue) {
    const found = lookAt(path.join(dir, item.file));
    if (typeof found === 'string') {
      if (item.kind !== 'synced block' || !notGiven.has(item.id)) problems.push({ item, state: found });
      continue;
    }
    const size = sizes.get(item.file);
    let whole = size === undefined || size === found.bytes;
    if (item.file.endsWith('.json') && !item.file.startsWith('files/')) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, item.file), 'utf8')) as ExportedDatabaseBundle & ExportedPageBundle & NotionBlock[];
        if (item.kind === 'synced block') readSynced(data);
        else {
          whole = (data.database ?? data.page).id === item.id;
          readSynced(data.blocks ?? []);
          for (const id of data.rowIds ?? []) if (!rowIds.has(id) && !notGiven.has(id)) notGiven.set(id, { id, code: 'NOT_EXPORTED' });
        }
      } catch {
        whole = false;
      }
    }
    if (whole) contents[item.file] = found;
    else problems.push({ item, state: found.bytes === 0 ? 'empty' : 'cut off or changed' });
  }
  refuse(problems, queue.length, EXPORT_ANEW);
  const views = lookAt(path.join(dir, LINKED_VIEWS_FILE));
  if (typeof views !== 'string') contents[LINKED_VIEWS_FILE] = views;
  manifest.contents = contents;
  if (notGiven.size > 0) manifest.notGiven = [...notGiven.values()];
  else delete manifest.notGiven;
}

/**
 * The command `complete`: for an export of an older version, and after linked-views.json was changed. A list that is there is
 * never replaced by one of a folder that is not what it says.
 */
export function completeBundle(dir: string): number {
  const file = path.join(dir, 'manifest.json');
  const manifest = readManifest(() => readJsonIfExists<ExportManifest>(file));
  if (manifest.unfinished) throw stopped();
  if (manifest.contents) checkBundle(dir, manifest, [LINKED_VIEWS_FILE], EXPORT_ANEW);
  listContents(dir, manifest);
  writeJsonAtomic(file, manifest);
  return Object.keys(manifest.contents!).length;
}
