import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DatabaseRow, DatabaseView, ViewRowsResponse } from '../src/api.ts';
import { addDaysIso, todayIso } from '../src/databases/utils.ts';
import { calendarPeriod, firstPeriod, isOnTimeline, loadPeriodRows, loadRows, timelineDays, timelinePeriod } from '../src/databases/periods.ts';

const answer = (ids: string[], nextCursor: string | null = null, extra: Partial<ViewRowsResponse> = {}): ViewRowsResponse => ({
  view: {} as DatabaseView,
  items: ids.map((id) => ({ id, title: id }) as DatabaseRow),
  nextCursor,
  groups: null,
  linkTitles: Object.fromEntries(ids.map((id) => [`${id}-link`, `Link of ${id}`])),
  total: null,
  ...extra,
});

test('a calendar shows the whole weeks of its month, a timeline a number of days by its scale', () => {
  assert.deepEqual(calendarPeriod(2026, 11), { type: 'calendar', from: '2026-11-29', to: '2027-01-02' });
  assert.deepEqual(calendarPeriod(2026, 7), { type: 'calendar', from: '2026-07-26', to: '2026-09-05' });
  const today = todayIso();
  assert.deepEqual(timelinePeriod('week', -14), { type: 'timeline', from: addDaysIso(today, -14), to: addDaysIso(today, 75) });
  assert.deepEqual(timelinePeriod('day', 7), { type: 'timeline', from: addDaysIso(today, 7), to: addDaysIso(today, 51) });
});

test('a view opens with the period it shows first', () => {
  const now = new Date();
  const view = (type: DatabaseView['type'], zoom?: 'week' | 'month' | 'quarter') =>
    ({ type, config: { v: 1, ...(zoom ? { timeline: { startPropertyId: 'd', zoom } } : {}) } }) as DatabaseView;
  assert.deepEqual(firstPeriod(view('calendar')), calendarPeriod(now.getFullYear(), now.getMonth()));
  assert.deepEqual(firstPeriod(view('timeline', 'week')), timelinePeriod('week', -14));
  assert.deepEqual(firstPeriod(view('timeline', 'quarter')), timelinePeriod('month', -14));
  assert.deepEqual(firstPeriod(view('timeline')), timelinePeriod('month', -14));
  assert.equal(firstPeriod(view('board')), null);
  assert.equal(firstPeriod(null), null);
});

test('every page of the period is read, then the first rows without a date; a row in two answers counts once', async () => {
  const asked: unknown[] = [];
  const answers = [
    answer(['a', 'b'], 'c1'),
    answer(['c'], 'c2'),
    answer(['d']),
    answer(['b', 'n1'], 'u1', { total: 9 }),
  ];
  const read = async (query: unknown) => {
    asked.push(query);
    return answers.shift()!;
  };
  const days = { from: '2026-03-01', to: '2026-04-04' };
  const all = await loadPeriodRows(read, { type: 'timeline', ...days }, undefined, () => true);
  assert.deepEqual(asked, [
    { limit: 200, ...days },
    { limit: 200, ...days, cursor: 'c1' },
    { limit: 200, ...days, cursor: 'c2' },
    { limit: 100, cursor: undefined, undated: true },
  ]);
  assert.deepEqual(all!.items.map((r) => r.id), ['a', 'b', 'c', 'd', 'n1']);
  assert.deepEqual([all!.nextCursor, all!.total], ['u1', 9], '"Load more" goes on with the rows without a date');
  assert.equal(all!.linkTitles['a-link'], 'Link of a');
  assert.equal(all!.linkTitles['n1-link'], 'Link of n1');

  answers.push(answer(['n2']));
  const more = await loadPeriodRows(read, { type: 'timeline', ...days }, 'u1', () => true);
  assert.deepEqual(asked.at(-1), { limit: 100, cursor: 'u1', undated: true });
  assert.deepEqual(more!.items.map((r) => r.id), ['n2']);

  asked.length = 0;
  answers.push(answer(['a']));
  const month = await loadPeriodRows(read, { type: 'calendar', ...days }, undefined, () => true);
  assert.deepEqual([asked.length, month!.nextCursor, month!.total], [1, null, null], 'a calendar has no place for rows without a date');
});

test('nothing more is read once something else is shown', async () => {
  let reads = 0;
  const read = async () => {
    reads += 1;
    return answer([`r${reads}`], 'next');
  };
  const period = { type: 'timeline', from: '2026-03-01', to: '2026-04-04' } as const;
  assert.equal(await loadPeriodRows(read, period, undefined, () => reads < 3), null);
  assert.equal(reads, 3);
});

test('a view shows the first hundred rows, and after a change as many as it had', async () => {
  const asked: unknown[] = [];
  const read = async (query: { cursor?: string }) => {
    asked.push(query);
    const next = query.cursor ? `${query.cursor}+` : 'c';
    return answer([`after ${query.cursor}`, `${next} 2`], next);
  };
  const first = await loadRows(read, undefined, 0, () => true);
  assert.deepEqual([asked, first!.nextCursor], [[{ limit: 100, cursor: undefined }], 'c']);
  asked.length = 0;
  await loadRows(read, 'c', 0, () => true);
  assert.deepEqual(asked, [{ limit: 100, cursor: 'c' }]);

  asked.length = 0;
  const again = await loadRows(read, undefined, 3, () => true);
  assert.deepEqual([asked.length, again!.items.length, again!.nextCursor], [2, 4, 'c+'], 'there are three with the second page');
  assert.ok('after c-link' in again!.linkTitles && 'after undefined-link' in again!.linkTitles);
  asked.length = 0;
  await loadRows(read, undefined, 101, () => asked.length < 2);
  assert.deepEqual(asked, [{ limit: 200, cursor: undefined }, { limit: 200, cursor: 'c' }]);
  assert.equal(await loadRows(read, undefined, 0, () => false), null);
});

test('a row has its days on a timeline from its start, its end or a second column, and never ends before it begins', () => {
  const [one, two] = [{ start: { id: 's' }, end: null }, { start: { id: 's' }, end: { id: 'e' } }];
  const row = (s?: unknown, e?: unknown) => ({ values: { s, e } });
  assert.equal(timelineDays(row(), one), null);
  assert.equal(timelineDays(row(undefined, { start: '2026-03-04' }), two), null);
  assert.deepEqual(timelineDays(row({ start: '2026-03-04T10:00:00.000Z' }), one), { start: '2026-03-04', end: '2026-03-04' });
  assert.deepEqual(timelineDays(row({ start: '2026-03-04', end: '2026-03-06T10:00:00.000Z' }), one), { start: '2026-03-04', end: '2026-03-06' });
  assert.deepEqual(timelineDays(row({ start: '2026-03-04', end: '2026-03-06' }), two), { start: '2026-03-04', end: '2026-03-06' });
  assert.deepEqual(timelineDays(row({ start: '2026-03-04' }, { start: '2026-03-08' }), two), { start: '2026-03-04', end: '2026-03-08' });
  assert.deepEqual(timelineDays(row({ start: '2026-03-04' }, { start: '2026-03-08', end: '2026-03-09' }), two), { start: '2026-03-04', end: '2026-03-09' });
  assert.deepEqual(timelineDays(row({ start: '2026-03-04' }, { start: '2026-03-01' }), two), { start: '2026-03-04', end: '2026-03-04' });
});

test('a timeline shows a row that touches its days, and every row without a date', () => {
  const march = { from: '2026-03-01', to: '2026-03-31' };
  const shows = (start: string, end?: string) => isOnTimeline({ values: { s: { start, end } } }, { start: { id: 's' }, end: null }, march);
  assert.deepEqual([shows('2026-02-28'), shows('2026-02-01', '2026-03-01'), shows('2026-03-31'), shows('2026-04-01')], [false, true, true, false]);
  assert.equal(isOnTimeline({ values: {} }, { start: { id: 's' }, end: null }, march), true);
});
