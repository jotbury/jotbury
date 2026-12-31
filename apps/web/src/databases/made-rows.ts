// A row that somebody has just made stays in the view they made it in, also when it does not meet the filter yet (backlog
// 129). The server goes on answering what the filter asks for. A row made here that its answer leaves out is asked for by
// id and shown after the others, until the view is opened anew.

import { MAX_ROWS_BY_ID, appendRowPage } from '@jotbury/shared';
import type { DatabaseRow } from '../api.ts';

type RowPage = { items: DatabaseRow[]; linkTitles: Record<string, string> };
type ReadById = (ids: string[]) => Promise<RowPage>;

/** The rows that were made in the view that is open, and those of them that the server has answered with. */
export class MadeRows {
  /** With the search each was made in. */
  private readonly made = new Map<string, string>();
  private readonly answered = new Set<string>();

  add(id: string, search: string): void {
    this.made.set(id, search);
  }

  clear(): void {
    this.made.clear();
  }

  /**
   * The rows made here that are missing from what the server has sent: this page and, unless it is the `first`, those
   * before it. A search that was typed after the row was made is a question of its own: its answer stays as it is.
   */
  missingFrom(page: readonly DatabaseRow[], first: boolean, search: string): string[] {
    if (first) this.answered.clear();
    for (const row of page) this.answered.add(row.id);
    return [...this.made].filter(([id, madeIn]) => !this.answered.has(id) && (search === '' || search === madeIn)).map(([id]) => id);
  }
}

/**
 * These rows as the server has them now, whatever their number. One that was deleted, or that this person may not see any
 * more, is not among them. Null when they could not be read: the view has been read by then, and is shown without them.
 */
export async function readById(ids: readonly string[], read: ReadById): Promise<RowPage | null> {
  const parts: Array<Promise<RowPage>> = [];
  for (let at = 0; at < ids.length; at += MAX_ROWS_BY_ID) parts.push(read(ids.slice(at, at + MAX_ROWS_BY_ID)));
  const pages = await Promise.all(parts).catch(() => null);
  return pages && { items: pages.flatMap((p) => p.items), linkTitles: Object.assign({}, ...pages.map((p) => p.linkTitles)) };
}

/**
 * What is on the screen once a page of the view has arrived: the `first` one, or the next. The rows made here that are
 * `missing` from it are `kept` as they were read just now, and taken away when they are gone; when they could not be read,
 * those that were on the screen stay as they were.
 */
export function rowsWithMade(
  before: readonly DatabaseRow[],
  page: readonly DatabaseRow[],
  { first, late, missing, kept }: { first: boolean; late: ReadonlySet<string>; missing: readonly string[]; kept: readonly DatabaseRow[] | null },
): DatabaseRow[] {
  const made = new Set(missing);
  const now = new Map((kept ?? before.filter((row) => made.has(row.id))).map((row) => [row.id, row]));
  if (first) return [...page, ...now.values()];
  return appendRowPage(before, page, late).flatMap((row) => (made.has(row.id) ? (now.get(row.id) ?? []) : [row]));
}
