// A made-up Notion for the tests of the importer: databases, rows and pages, written to disk as the exporter writes them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type Json = Record<string, unknown>;

export const run = (text: string, more: Json = {}): Json => ({ type: 'text', plain_text: text, ...more });
export const block = (type: string, payload: Json = {}, children?: Json[]): Json => ({
  object: 'block', id: crypto.randomUUID(), type, [type]: payload, ...(children ? { children } : {}),
});
export const para = (text: string): Json => block('paragraph', { rich_text: [run(text)] });
export const column = (type: string, more: Json = {}): Json => ({ type, [type]: {}, ...more });
export const MONDAY = '2026-12-01T10:00:00.000Z';
export const TUESDAY = '2026-12-02T10:00:00.000Z';
export const WEDNESDAY = '2026-12-03T10:00:00.000Z';

export interface Row { id: string; cells?: Json; blocks?: Json[]; edited?: string; more?: Json }
export interface Db { id: string; name: string; columns?: Record<string, Json>; rows: Row[]; edited?: string; more?: Json }
export interface Page { id: string; title: string; blocks?: Json[]; edited?: string; more?: Json }

export const id = () => crypto.randomUUID();

export function write(dir: string, { dbs = [], pages = [], files = {} }: { dbs?: Db[]; pages?: Page[]; files?: Record<string, { name: string; mime: string; bytes: Buffer }> }): void {
  for (const sub of ['databases', 'pages', 'rows', 'files']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const put = (name: string, data: unknown) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  const page = (pageId: string, edited: string, parent: Json, properties: Json, more: Json = {}): Json => ({
    object: 'page', id: pageId, created_time: MONDAY, last_edited_time: edited, parent, properties, ...more,
  });
  const stored = Object.fromEntries(Object.entries(files).map(([url, { name, mime, bytes }]) => {
    const localName = `${crypto.createHash('sha256').update(url).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5')}${path.extname(name)}`;
    fs.writeFileSync(path.join(dir, 'files', localName), bytes);
    return [url, { localName, originalName: name, mime, sizeBytes: bytes.length }];
  }));
  put('manifest.json', {
    version: 1, exportedAt: MONDAY, lastEdited: {}, files: stored,
    databaseIds: dbs.map((d) => d.id), pageIds: pages.map((p) => p.id), rowIds: dbs.flatMap((d) => d.rows.map((r) => r.id)),
  });
  for (const p of pages) {
    const properties = { title: { id: 'title', type: 'title', title: [run(p.title)] } };
    put(`pages/${p.id}.json`, { page: page(p.id, p.edited ?? MONDAY, { type: 'workspace', workspace: true }, properties, p.more), blocks: p.blocks ?? [] });
  }
  for (const d of dbs) {
    const columns = Object.fromEntries(
      Object.entries({ Name: column('title'), ...d.columns }).map(([name, c]): [string, Json] => [name, { id: name === 'Name' ? 'title' : `c_${name}`, name, ...c }]),
    );
    const database = {
      object: 'database', id: d.id, created_time: MONDAY, last_edited_time: d.edited ?? MONDAY, title: [run(d.name)],
      parent: { type: 'workspace', workspace: true }, properties: columns, ...d.more,
    };
    put(`databases/${d.id}.json`, { database, rowIds: d.rows.map((r) => r.id) });
    d.rows.forEach((r, i) => {
      const cells = Object.fromEntries(
        Object.entries(r.cells ?? {}).map(([name, value]) => {
          const type = columns[name].type as string;
          return [name, { id: columns[name].id, type, [type]: value }];
        }),
      );
      const properties = { Name: { id: 'title', type: 'title', title: [run(`Row ${i + 1}`)] }, ...cells };
      put(`rows/${r.id}.json`, { page: page(r.id, r.edited ?? MONDAY, { type: 'database_id', database_id: d.id }, properties, r.more), blocks: r.blocks ?? [] });
    });
  }
}
