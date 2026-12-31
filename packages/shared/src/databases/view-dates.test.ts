import assert from 'node:assert/strict';
import { test } from 'node:test';
import { viewDateProperties } from './view-dates.ts';

const title = { id: 't', type: 'title' };
const day = { id: 'day', type: 'date' };
const due = { id: 'due', type: 'date' };
const text = { id: 'txt', type: 'text' };
const formula = { id: 'f', type: 'formula', config: { resultType: 'date' } };
const props = [title, text, day, due, formula];
const ids = (d: ReturnType<typeof viewDateProperties>) => d && [d.start.id, d.end?.id ?? null];

test('a calendar places its rows by its own date property, else by the first one', () => {
  assert.deepEqual(ids(viewDateProperties('calendar', { calendar: { datePropertyId: 'due', showWeekends: true } }, props)), ['due', null]);
  assert.deepEqual(ids(viewDateProperties('calendar', { calendar: { datePropertyId: 'f', showWeekends: true } }, props)), ['f', null]);
  assert.deepEqual(ids(viewDateProperties('calendar', { calendar: { datePropertyId: 'txt', showWeekends: true } }, props)), ['day', null]);
  assert.deepEqual(ids(viewDateProperties('calendar', {}, props)), ['day', null]);
  assert.equal(viewDateProperties('calendar', {}, [title, text]), null);
});

test('a timeline has a start and may have an end of its own', () => {
  const timeline = (startPropertyId: string, endPropertyId?: string) => ({ timeline: { startPropertyId, endPropertyId, zoom: 'month' as const } });
  assert.deepEqual(ids(viewDateProperties('timeline', timeline('day', 'due'), props)), ['day', 'due']);
  assert.deepEqual(ids(viewDateProperties('timeline', timeline('day', 'day'), props)), ['day', null], 'the same property twice is one');
  assert.deepEqual(ids(viewDateProperties('timeline', timeline('day', 'f'), props)), ['day', null], 'an end must be a date');
  assert.deepEqual(ids(viewDateProperties('timeline', timeline('gone', 'due'), props)), ['day', 'due']);
  assert.deepEqual(ids(viewDateProperties('timeline', {}, props)), ['day', null]);
});

test('no other view has a period', () => {
  for (const type of ['table', 'board', 'list', 'gallery'] as const) {
    assert.equal(viewDateProperties(type, { calendar: { datePropertyId: 'day', showWeekends: true } }, props), null, type);
  }
});
