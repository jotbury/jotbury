// The days a calendar or a timeline shows, and the rows it needs for them. A calendar and a timeline are not made from the
// first page of rows (audit 2026-12-22): they get every row of the days on the screen, and a timeline also the rows without
// a date, a page at a time with "Load more".

import type { DatabaseRow, DatabaseView, ViewRowsResponse } from '../api.ts';
import { addDaysIso, getMonthGrid, isDateValue, toIsoDatePart, todayIso } from './utils.ts';

export type ShownPeriod = { type: 'calendar' | 'timeline'; from: string; to: string };

export type TimelineScale = 'day' | 'week' | 'month';

/** How many days a timeline shows at each scale, and how many days before today it starts. */
export const TIMELINE_DAYS: Record<TimelineScale, number> = { day: 45, week: 90, month: 150 };
export const TIMELINE_LEAD_DAYS = 14;

/** The days of the month grid: the month itself and the days around it that fill its weeks. */
export function calendarPeriod(year: number, month: number): ShownPeriod {
  const cells = getMonthGrid(year, month);
  return { type: 'calendar', from: cells[0].iso, to: cells[cells.length - 1].iso };
}

export function timelinePeriod(scale: TimelineScale, offsetDays: number): ShownPeriod {
  const from = addDaysIso(todayIso(), offsetDays);
  return { type: 'timeline', from, to: addDaysIso(from, TIMELINE_DAYS[scale] - 1) };
}

export function firstTimelineScale(view: Pick<DatabaseView, 'config'>): TimelineScale {
  return view.config.timeline?.zoom === 'week' ? 'week' : 'month';
}

/** The period a view opens with; null for a view without one. */
export function firstPeriod(view: Pick<DatabaseView, 'type' | 'config'> | null): ShownPeriod | null {
  if (view?.type === 'calendar') {
    const now = new Date();
    return calendarPeriod(now.getFullYear(), now.getMonth());
  }
  if (view?.type === 'timeline') return timelinePeriod(firstTimelineScale(view), -TIMELINE_LEAD_DAYS);
  return null;
}

type TimelineDates = { start: { id: string }; end: { id: string } | null };

/** The first and the last day of a row on a timeline; null for a row without a date. */
export function timelineDays({ values }: Pick<DatabaseRow, 'values'>, dates: TimelineDates): { start: string; end: string } | null {
  const first = values[dates.start.id];
  if (!isDateValue(first)) return null;
  const other = dates.end && values[dates.end.id];
  const last = isDateValue(other) ? other : first;
  const [start, end] = [toIsoDatePart(first.start), toIsoDatePart(last.end || last.start)];
  return { start, end: end < start ? start : end };
}

/** Whether a timeline of these days shows a row: as a bar, or among those without a date. */
export function isOnTimeline(row: Pick<DatabaseRow, 'values'>, dates: TimelineDates, { from, to }: Pick<ShownPeriod, 'from' | 'to'>): boolean {
  const days = timelineDays(row, dates);
  return !days || (days.start <= to && days.end >= from);
}

type RowsQuery = { limit: number; cursor?: string; from?: string; to?: string; undated?: boolean };
type ReadRows = (query: RowsQuery) => Promise<ViewRowsResponse>;

/** Page after page until there are `enough` rows, or no more. Null as soon as `isLatest` says that something else is being shown. */
async function readPages(read: ReadRows, query: RowsQuery, enough: number, isLatest: () => boolean): Promise<ViewRowsResponse[] | null> {
  let page = await read(query);
  const pages = [page];
  for (let count = page.items.length; page.nextCursor && count < enough && isLatest(); count += page.items.length) {
    page = await read({ ...query, cursor: page.nextCursor });
    pages.push(page);
  }
  return isLatest() ? pages : null;
}

function joined(pages: ViewRowsResponse[]): ViewRowsResponse {
  // A row that is changed between two of these answers can be in both: the later one is right.
  const items = new Map(pages.flatMap((p) => p.items).map((row) => [row.id, row]));
  return { ...pages[pages.length - 1], items: [...items.values()], linkTitles: Object.assign({}, ...pages.map((p) => p.linkTitles)) };
}

/** The first hundred rows of a view, or those after `cursor`; with `atLeast`, as many hundreds as it takes to have that many. */
export async function loadRows(
  read: ReadRows,
  cursor: string | undefined,
  atLeast: number,
  isLatest: () => boolean,
): Promise<ViewRowsResponse | null> {
  const pages = await readPages(read, { limit: atLeast > 100 ? 200 : 100, cursor }, atLeast, isLatest);
  return pages && joined(pages);
}

/**
 * All rows of a period and, for a timeline, the first page of the rows without a date after them; with a `cursor`, the next
 * page of those. Null as soon as `isLatest` says that something else is being shown.
 */
export async function loadPeriodRows(
  read: ReadRows,
  { type, from, to }: ShownPeriod,
  cursor: string | undefined,
  isLatest: () => boolean,
): Promise<ViewRowsResponse | null> {
  const undated = (at?: string) => read({ limit: 100, cursor: at, undated: true });
  if (cursor) return undated(cursor);

  const pages = await readPages(read, { limit: 200, from, to }, Infinity, isLatest);
  if (!pages) return null;
  if (type === 'timeline') pages.push(await undated());
  return joined(pages);
}
