// Spec-derived cases written by the orchestrator from the brief (a different author than the module and its own tests).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseDateInput } from './parse-date-input.ts';

const T = { today: '2026-11-24' }; // Tuesday
const cases: Array<[string, string | null, string?]> = [
  ['2026-12-15', '2026-12-15'], ['12/15/2026', '2026-12-15'], ['Dec 15, 2026', '2026-12-15'], ['dec 15 2026', '2026-12-15'],
  ['15 Dec 2026', '2026-12-15'], ['December 15', '2026-12-15'], ['Dec 15', '2026-12-15'], ['15 dec', '2026-12-15'], ['Sept 3', '2026-09-03'],
  ['jan 5', '2026-01-05'], ['today', '2026-11-24'], ['TOMORROW', '2026-11-25'], ['yesterday', '2026-11-23'],
  ['fri', '2026-11-27'], ['friday', '2026-11-27'], ['next fri', '2026-11-27'], ['next friday', '2026-11-27'], ['tue', '2026-12-01'],
  ['tues', '2026-12-01'], ['next tuesday', '2026-12-01'], ['mon', '2026-11-30'], ['thurs', '2026-11-26'], ['last fri', '2026-11-20'],
  ['last tuesday', '2026-11-17'], ['sat', '2026-11-28'], ['next week', '2026-12-01'], ['last week', '2026-11-17'],
  ['in 3 days', '2026-11-27'], ['in 1 day', '2026-11-25'], ['in 2 weeks', '2026-12-08'], ['3 days ago', '2026-11-21'], ['1 week ago', '2026-11-17'],
  ['in 0 days', '2026-11-24'], ['in 10 days', '2026-12-04'], ['next month', '2026-12-24'], ['last month', '2026-10-24'], ['in 3 months', '2027-02-24'],
  ['2 months ago', '2026-09-24'], ['  Dec   15,  ', '2026-12-15'], ['dec 15.', '2026-12-15'],
  // rejections
  ['', null], ['   ', null], ['Feb 30', null], ['2026-02-29', null], ['13/40/2026', null], ['Apr 31', null], ['Feb 29', null], ['blah', null],
  ['12/15/26', null], ['tomorrow please', null], ['Dec 0', null], ['0 dec', null], ['2300-01-01', null], ['1800-01-01', null], ['in -1 days', null],
  ['in 3651 days', null], ['next', null], ['dec', null], ['15', null],
];
describe('hidden: parseDateInput with today = 2026-11-24', () => {
  for (const [input, want] of cases) it(`${JSON.stringify(input)} -> ${want}`, () => assert.equal(parseDateInput(input, T), want));
});
describe('hidden: other todays', () => {
  it('month end clamps', () => { assert.equal(parseDateInput('next month', { today: '2026-01-31' }), '2026-02-28'); });
  it('month end clamps in a leap year', () => { assert.equal(parseDateInput('next month', { today: '2028-01-31' }), '2028-02-29'); });
  it('year boundary', () => { assert.equal(parseDateInput('in 5 days', { today: '2027-12-28' }), '2028-01-02'); });
  it('across a year with months', () => { assert.equal(parseDateInput('in 3 months', { today: '2026-11-30' }), '2027-02-28'); });
  it('feb 29 in a leap year with explicit year', () => { assert.equal(parseDateInput('Feb 29 2028', T), '2028-02-29'); });
  it('feb 29 without year in a leap year', () => { assert.equal(parseDateInput('feb 29', { today: '2028-03-01' }), '2028-02-29'); });
  it('same weekday as today is a week ahead', () => { assert.equal(parseDateInput('tue', { today: '2026-12-01' }), '2026-12-08'); });
  it('last weekday equal to today goes back a week', () => { assert.equal(parseDateInput('last tue', T), '2026-11-17'); });
  it('months back across a year', () => { assert.equal(parseDateInput('3 months ago', { today: '2026-01-15' }), '2025-10-15'); });
  it('weeks across a month end', () => { assert.equal(parseDateInput('in 1 week', { today: '2026-12-29' }), '2027-01-05'); });
});
