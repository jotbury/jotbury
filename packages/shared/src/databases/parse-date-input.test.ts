import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { parseDateInput, type ParseContext } from './parse-date-input.ts';

const ctx: ParseContext = { today: '2026-11-24' };

describe('parseDateInput — keywords', () => {
	it('today → same ISO', () => assert.equal(parseDateInput('today', ctx), '2026-11-24'));
	it('TODAY (case) → same ISO', () => assert.equal(parseDateInput('TODAY', ctx), '2026-11-24'));
	it('tomorrow → next day', () => assert.equal(parseDateInput('tomorrow', ctx), '2026-11-25'));
	it('yesterday → previous day', () => assert.equal(parseDateInput('yesterday', ctx), '2026-11-23'));
	it('tomorrow with surrounding spaces', () => assert.equal(parseDateInput('  tomorrow  ', ctx), '2026-11-25'));
	it('tomorrow please (extra words) → null', () => assert.equal(parseDateInput('tomorrow please', ctx), null));
});

describe('parseDateInput — ISO format', () => {
	it('valid ISO date', () => assert.equal(parseDateInput('2026-12-15', ctx), '2026-12-15'));
	it('ISO with leading zeros', () => assert.equal(parseDateInput('2026-01-01', ctx), '2026-01-01'));
	it('ISO Feb 29 in leap year 2024', () => assert.equal(parseDateInput('2024-02-29', ctx), '2024-02-29'));
	it('ISO Feb 29 in non-leap year → null', () => assert.equal(parseDateInput('2026-02-29', ctx), null));
	it('ISO Apr 31 (invalid) → null', () => assert.equal(parseDateInput('2026-04-31', ctx), null));
	it('ISO day 0 → null', () => assert.equal(parseDateInput('2026-01-00', ctx), null));
	it('ISO month 0 → null', () => assert.equal(parseDateInput('2026-00-15', ctx), null));
	it('ISO month 13 → null', () => assert.equal(parseDateInput('2026-13-15', ctx), null));
	it('ISO year 1899 (below range) → null', () => assert.equal(parseDateInput('1899-01-01', ctx), null));
	it('ISO year 2201 (above range) → null', () => assert.equal(parseDateInput('2201-01-01', ctx), null));
	it('ISO year 1900 (boundary) valid', () => assert.equal(parseDateInput('1900-01-01', ctx), '1900-01-01'));
	it('ISO year 2200 (boundary) valid', () => assert.equal(parseDateInput('2200-01-01', ctx), '2200-01-01'));
	it('ISO two-digit year → null', () => assert.equal(parseDateInput('26-12-15', ctx), null));
	it('ISO extra trailing word → null', () => assert.equal(parseDateInput('2026-12-15 extra', ctx), null));
	it('ISO with trailing dot', () => assert.equal(parseDateInput('2026-12-15.', ctx), '2026-12-15'));
	it('ISO with trailing comma', () => assert.equal(parseDateInput('2026-12-15,', ctx), '2026-12-15'));
});

describe('parseDateInput — US numeric format', () => {
	it('valid US date', () => assert.equal(parseDateInput('12/15/2026', ctx), '2026-12-15'));
	it('US date with leading zeros', () => assert.equal(parseDateInput('01/01/2026', ctx), '2026-01-01'));
	it('US Feb 29 in leap year', () => assert.equal(parseDateInput('2/29/2024', ctx), '2024-02-29'));
	it('US Feb 29 in non-leap year → null', () => assert.equal(parseDateInput('2/29/2026', ctx), null));
	it('US Apr 31 (invalid) → null', () => assert.equal(parseDateInput('4/31/2026', ctx), null));
	it('US month 0 → null', () => assert.equal(parseDateInput('0/15/2026', ctx), null));
	it('US day 0 → null', () => assert.equal(parseDateInput('12/0/2026', ctx), null));
	it('US year 1899 → null', () => assert.equal(parseDateInput('12/15/1899', ctx), null));
	it('US year 2201 → null', () => assert.equal(parseDateInput('12/15/2201', ctx), null));
	it('US extra word → null', () => assert.equal(parseDateInput('12/15/2026 extra', ctx), null));
	it('US with trailing dot', () => assert.equal(parseDateInput('12/15/2026.', ctx), '2026-12-15'));
});

describe('parseDateInput — month name first with year', () => {
	it('Dec 15 2026', () => assert.equal(parseDateInput('Dec 15 2026', ctx), '2026-12-15'));
	it('dec 15 2026 (lowercase)', () => assert.equal(parseDateInput('dec 15 2026', ctx), '2026-12-15'));
	it('DECEMBER 15 2026 (full name)', () => assert.equal(parseDateInput('DECEMBER 15 2026', ctx), '2026-12-15'));
	it('15 Dec 2026 (day first)', () => assert.equal(parseDateInput('15 Dec 2026', ctx), '2026-12-15'));
	it('15 dec 2026 (lowercase)', () => assert.equal(parseDateInput('15 dec 2026', ctx), '2026-12-15'));
	it('December 15 2026 (full name day first)', () => assert.equal(parseDateInput('December 15 2026', ctx), '2026-12-15'));
	it('Sep 30 2026 (sept accepted)', () => assert.equal(parseDateInput('Sep 30 2026', ctx), '2026-09-30'));
	it('Sept 30 2026 (sept also accepted)', () => assert.equal(parseDateInput('Sept 30 2026', ctx), '2026-09-30'));
	it('With comma: Dec 15, 2026', () => assert.equal(parseDateInput('Dec 15, 2026', ctx), '2026-12-15'));
	it('With comma and space: 15 Dec, 2026', () => assert.equal(parseDateInput('15 Dec, 2026', ctx), '2026-12-15'));
	it('With trailing dot: Dec 15, 2026.', () => assert.equal(parseDateInput('Dec 15, 2026.', ctx), '2026-12-15'));
	it('Multiple spaces: Dec  15  2026', () => assert.equal(parseDateInput('Dec  15  2026', ctx), '2026-12-15'));
	it('Feb 29 2024 (leap year)', () => assert.equal(parseDateInput('Feb 29 2024', ctx), '2024-02-29'));
	it('Feb 29 2026 (non-leap) → null', () => assert.equal(parseDateInput('Feb 29 2026', ctx), null));
	it('Apr 31 2026 (invalid day) → null', () => assert.equal(parseDateInput('Apr 31 2026', ctx), null));
	it('month 0 via invalid name → null', () => assert.equal(parseDateInput('Xyz 15 2026', ctx), null));
	it('day 0 → null', () => assert.equal(parseDateInput('Dec 0 2026', ctx), null));
	it('year 1899 → null', () => assert.equal(parseDateInput('Dec 15 1899', ctx), null));
	it('year 2201 → null', () => assert.equal(parseDateInput('Dec 15 2201', ctx), null));
	it('day-first year 1899 → null', () => assert.equal(parseDateInput('15 Dec 1899', ctx), null));
	it('day-first year 2201 → null', () => assert.equal(parseDateInput('15 Dec 2201', ctx), null));
	it('day-first Apr 31 (invalid) → null', () => assert.equal(parseDateInput('31 Apr 2026', ctx), null));
	it('day-first unknown month → null', () => assert.equal(parseDateInput('15 Blah', ctx), null));
});

describe('parseDateInput — month name without year', () => {
	it('Dec 15 (no year) uses today year', () => assert.equal(parseDateInput('Dec 15', ctx), '2026-12-15'));
	it('15 dec (no year)', () => assert.equal(parseDateInput('15 dec', ctx), '2026-12-15'));
	it('December 15 (full name, no year)', () => assert.equal(parseDateInput('December 15', ctx), '2026-12-15'));
	it('15 December (day first, no year)', () => assert.equal(parseDateInput('15 December', ctx), '2026-12-15'));
	it('Feb 29 (no year, non-leap) → null', () => assert.equal(parseDateInput('Feb 29', ctx), null));
	it('Feb 29 2024 (leap year with year)', () => assert.equal(parseDateInput('Feb 29 2024', ctx), '2024-02-29'));
	it('unknown month name → null', () => assert.equal(parseDateInput('Blah 15', ctx), null));
	it('day 0 → null', () => assert.equal(parseDateInput('Dec 0', ctx), null));
	it('extra word → null', () => assert.equal(parseDateInput('Dec 15 extra', ctx), null));
});

describe('parseDateInput — weekdays', () => {
	// 2026-11-24 is a Tuesday.
	it('bare fri → next Friday (Nov 27)', () => assert.equal(parseDateInput('fri', ctx), '2026-11-27'));
	it('bare friday → same as fri', () => assert.equal(parseDateInput('friday', ctx), '2026-11-27'));
	it('bare tues → next Tuesday (Dec 1)', () => assert.equal(parseDateInput('tues', ctx), '2026-12-01'));
	it('bare tuesday → same', () => assert.equal(parseDateInput('tuesday', ctx), '2026-12-01'));
	it('bare tue → next Tuesday (Dec 1)', () => assert.equal(parseDateInput('tue', ctx), '2026-12-01'));
	it('bare thu → next Thursday (Nov 26)', () => assert.equal(parseDateInput('thu', ctx), '2026-11-26'));
	it('bare thur → same', () => assert.equal(parseDateInput('thur', ctx), '2026-11-26'));
	it('bare thurs → same', () => assert.equal(parseDateInput('thurs', ctx), '2026-11-26'));
	it('bare thursday → same', () => assert.equal(parseDateInput('thursday', ctx), '2026-11-26'));
	it('bare wed → next Wednesday (Nov 25)', () => assert.equal(parseDateInput('wed', ctx), '2026-11-25'));
	it('bare wednesday → same', () => assert.equal(parseDateInput('wednesday', ctx), '2026-11-25'));
	it('bare mon → next Monday (Nov 30)', () => assert.equal(parseDateInput('mon', ctx), '2026-11-30'));
	it('bare monday → same', () => assert.equal(parseDateInput('monday', ctx), '2026-11-30'));
	it('bare sat → next Saturday (Nov 28)', () => assert.equal(parseDateInput('sat', ctx), '2026-11-28'));
	it('bare saturday → same', () => assert.equal(parseDateInput('saturday', ctx), '2026-11-28'));
	it('bare sun → next Sunday (Nov 29)', () => assert.equal(parseDateInput('sun', ctx), '2026-11-29'));
	it('bare sunday → same', () => assert.equal(parseDateInput('sunday', ctx), '2026-11-29'));
	it('bare same-day-as-today tue → +7 days', () => assert.equal(parseDateInput('tue', ctx), '2026-12-01'));
	it('next tue (same day) → +7 days', () => assert.equal(parseDateInput('next tue', ctx), '2026-12-01'));
	it('next fri → same as bare fri', () => assert.equal(parseDateInput('next fri', ctx), '2026-11-27'));
	it('next friday → same', () => assert.equal(parseDateInput('next friday', ctx), '2026-11-27'));
	it('last fri → previous Friday (Nov 20)', () => assert.equal(parseDateInput('last fri', ctx), '2026-11-20'));
	it('last friday → same', () => assert.equal(parseDateInput('last friday', ctx), '2026-11-20'));
	it('last tue → previous Tuesday (Nov 17)', () => assert.equal(parseDateInput('last tue', ctx), '2026-11-17'));
	it('last mon → previous Monday (Nov 23)', () => assert.equal(parseDateInput('last mon', ctx), '2026-11-23'));
	it('last sun → previous Sunday (Nov 22)', () => assert.equal(parseDateInput('last sun', ctx), '2026-11-22'));
	it('next unknown weekday → null', () => assert.equal(parseDateInput('next blah', ctx), null));
	it('last unknown weekday → null', () => assert.equal(parseDateInput('last blah', ctx), null));
	it('bare unknown weekday → null', () => assert.equal(parseDateInput('blah', ctx), null));
	it('weekday with extra word → null', () => assert.equal(parseDateInput('fri foo', ctx), null));
});

describe('parseDateInput — relative days and weeks', () => {
	it('in 0 days → today', () => assert.equal(parseDateInput('in 0 days', ctx), '2026-11-24'));
	it('in 1 day → next day', () => assert.equal(parseDateInput('in 1 day', ctx), '2026-11-25'));
	it('in 5 days', () => assert.equal(parseDateInput('in 5 days', ctx), '2026-11-29'));
	it('in 100 days → Mar 4 2027', () => assert.equal(parseDateInput('in 100 days', ctx), '2027-03-04'));
	it('in 3650 days', () => assert.equal(parseDateInput('in 3650 days', ctx), '2036-11-21'));
	it('3651 days (out of range) → null', () => assert.equal(parseDateInput('in 3651 days', ctx), null));
	it('3651 days ago (out of range) → null', () => assert.equal(parseDateInput('3651 days ago', ctx), null));
	it('3651 weeks (out of range) → null', () => assert.equal(parseDateInput('in 3651 weeks', ctx), null));
	it('1 days ago', () => assert.equal(parseDateInput('1 days ago', ctx), '2026-11-23'));
	it('5 days ago', () => assert.equal(parseDateInput('5 days ago', ctx), '2026-11-19'));
	it('100 days ago → Aug 16 2026', () => assert.equal(parseDateInput('100 days ago', ctx), '2026-08-16'));
	it('in 0 weeks → today', () => assert.equal(parseDateInput('in 0 weeks', ctx), '2026-11-24'));
	it('in 1 week → +7 days', () => assert.equal(parseDateInput('in 1 week', ctx), '2026-12-01'));
	it('in 2 weeks', () => assert.equal(parseDateInput('in 2 weeks', ctx), '2026-12-08'));
	it('1 week ago', () => assert.equal(parseDateInput('1 week ago', ctx), '2026-11-17'));
	it('3 weeks ago → Nov 3', () => assert.equal(parseDateInput('3 weeks ago', ctx), '2026-11-03'));
	it('3651 weeks ago (out of range) → null', () => assert.equal(parseDateInput('3651 weeks ago', ctx), null));
	it('unknown relative → null', () => assert.equal(parseDateInput('in foo days', ctx), null));
	it('extra word on relative → null', () => assert.equal(parseDateInput('in 5 days extra', ctx), null));
});

describe('parseDateInput — relative month spans', () => {
	it('next week', () => assert.equal(parseDateInput('next week', ctx), '2026-12-01'));
	it('last week', () => assert.equal(parseDateInput('last week', ctx), '2026-11-17'));
	it('next month (Nov → Dec)', () => assert.equal(parseDateInput('next month', ctx), '2026-12-24'));
	it('last month (Nov → Oct)', () => assert.equal(parseDateInput('last month', ctx), '2026-10-24'));
	it('in 1 month', () => assert.equal(parseDateInput('in 1 month', ctx), '2026-12-24'));
	it('in 2 months', () => assert.equal(parseDateInput('in 2 months', ctx), '2027-01-24'));
	it('1 month ago', () => assert.equal(parseDateInput('1 month ago', ctx), '2026-10-24'));
	it('2 months ago', () => assert.equal(parseDateInput('2 months ago', ctx), '2026-09-24'));
	it('in 0 months → today', () => assert.equal(parseDateInput('in 0 months', ctx), '2026-11-24'));
	it('3651 months ago (out of range) → null', () => assert.equal(parseDateInput('3651 months ago', ctx), null));
	it('3651 months (out of range) → null', () => assert.equal(parseDateInput('in 3651 months', ctx), null));
	it('unknown month relative → null', () => assert.equal(parseDateInput('in foo months', ctx), null));
});

describe('parseDateInput — month-end arithmetic', () => {
	const jan31Ctx: ParseContext = { today: '2026-01-31' };
	const jan31LeapCtx: ParseContext = { today: '2024-01-31' };
	const apr30Ctx: ParseContext = { today: '2026-04-30' };

	it('Jan 31 + 1 month → Feb 28 (non-leap)', () =>
		assert.equal(parseDateInput('next month', jan31Ctx), '2026-02-28'));
	it('Jan 31 + 1 month in leap year → Feb 29', () =>
		assert.equal(parseDateInput('next month', jan31LeapCtx), '2024-02-29'));
	it('Jan 31 + 2 months → Mar 31', () =>
		assert.equal(parseDateInput('in 2 months', jan31Ctx), '2026-03-31'));
	it('Dec 31 + 1 month → Jan 31 next year', () => {
		const dec31Ctx: ParseContext = { today: '2026-12-31' };
		assert.equal(parseDateInput('next month', dec31Ctx), '2027-01-31');
	});
	it('Jan 31 - 1 month → Dec 31 prev year', () => {
		assert.equal(parseDateInput('last month', jan31Ctx), '2025-12-31');
	});
	it('Apr 30 + 1 month → May 30', () =>
		assert.equal(parseDateInput('next month', apr30Ctx), '2026-05-30'));
	it('Jan 31 1 month ago → Dec 31', () =>
		assert.equal(parseDateInput('1 month ago', jan31Ctx), '2025-12-31'));
	it('Jan 31 in 13 months → Feb 28 (2027 not leap)', () =>
		assert.equal(parseDateInput('in 13 months', jan31Ctx), '2027-02-28'));
});

describe('parseDateInput — empty and whitespace', () => {
	it('empty string → null', () => assert.equal(parseDateInput('', ctx), null));
	it('whitespace only → null', () => assert.equal(parseDateInput('   ', ctx), null));
	it('tabs and newlines → null', () => assert.equal(parseDateInput('\t\n', ctx), null));
	it('comma only → null', () => assert.equal(parseDateInput(',', ctx), null));
});

describe('parseDateInput — edge cases and rejections', () => {
	it('extra words after ISO → null', () => assert.equal(parseDateInput('2026-12-15 foo', ctx), null));
	it('extra words after US → null', () => assert.equal(parseDateInput('12/15/2026 foo', ctx), null));
	it('extra words after month name → null', () => assert.equal(parseDateInput('Dec 15 foo', ctx), null));
	it('extra words after weekday → null', () => assert.equal(parseDateInput('fri foo', ctx), null));
	it('13/40/2026 (day 40) → null', () => assert.equal(parseDateInput('13/40/2026', ctx), null));
	it('01/00/2026 (month 0) → null', () => assert.equal(parseDateInput('01/00/2026', ctx), null));
	it('00/15/2026 (day 0) → null', () => assert.equal(parseDateInput('00/15/2026', ctx), null));
	it('two-digit year in ISO → null', () => assert.equal(parseDateInput('26-12-15', ctx), null));
	it('two-digit year in US → null', () => assert.equal(parseDateInput('12/15/26', ctx), null));
	it('random string → null', () => assert.equal(parseDateInput('hello world', ctx), null));
	it('number only → null', () => assert.equal(parseDateInput('42', ctx), null));
	it('mixed case MONTH name', () => assert.equal(parseDateInput('DEC 15 2026', ctx), '2026-12-15'));
	it('mixed case DAY name', () => assert.equal(parseDateInput('FrIdAy', ctx), '2026-11-27'));
	it('trailing dot on keyword', () => assert.equal(parseDateInput('today.', ctx), '2026-11-24'));
	it('leading/trailing spaces', () => assert.equal(parseDateInput('  tomorrow  ', ctx), '2026-11-25'));
	it('multiple internal spaces', () => assert.equal(parseDateInput('in   5   days', ctx), '2026-11-29'));
});

describe('words that exist on Object.prototype are not month or weekday names', () => {
  const T = { today: '2026-11-24' };
  for (const word of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    it(word, () => {
      for (const text of [word, `next ${word}`, `last ${word}`, `${word} 5`, `5 ${word}`, `${word} 5 2026`, `5 ${word} 2026`]) {
        assert.equal(parseDateInput(text, T), null, text);
      }
    });
  }
});
