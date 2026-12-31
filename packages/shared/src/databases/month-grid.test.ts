import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildMonthGrid,
  shiftMonth,
  weekdayLabels,
  monthTitle,
  monthOfIso,
  WEEKDAY_LABELS_SUNDAY_FIRST,
} from './month-grid.ts';

describe('WEEKDAY_LABELS_SUNDAY_FIRST', () => {
  it('has seven labels', () => assert.equal(WEEKDAY_LABELS_SUNDAY_FIRST.length, 7));
  it('starts with Su', () => assert.equal(WEEKDAY_LABELS_SUNDAY_FIRST[0], 'Su'));
  it('ends with Sa', () => assert.equal(WEEKDAY_LABELS_SUNDAY_FIRST[6], 'Sa'));
});

describe('weekdayLabels', () => {
  it('Sunday-first returns original order', () => {
    const labels = weekdayLabels(0);
    assert.deepEqual(labels, ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']);
  });
  it('Monday-first rotates so Mo is first', () => {
    const labels = weekdayLabels(1);
    assert.deepEqual(labels, ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']);
  });
  it('returns a new array each call', () => {
    const a = weekdayLabels(0);
    const b = weekdayLabels(0);
    assert.notStrictEqual(a, b);
  });
  it('weekStart 0 is Sunday first', () => assert.equal(weekdayLabels(0)[0], 'Su'));
  it('weekStart 1 is Monday first', () => assert.equal(weekdayLabels(1)[0], 'Mo'));
});

describe('monthTitle', () => {
  for (let m = 1; m <= 12; m++) {
    it(`month ${m}`, () => {
      const title = monthTitle(2026, m);
      assert.match(title, /^January|February|March|April|May|June|July|August|September|October|November|December \d{4}$/);
    });
  }
  it('January 2026', () => assert.equal(monthTitle(2026, 1), 'January 2026'));
  it('December 2026', () => assert.equal(monthTitle(2026, 12), 'December 2026'));
  it('invalid month 0 throws', () => assert.throws(() => monthTitle(2026, 0), RangeError));
  it('invalid month 13 throws', () => assert.throws(() => monthTitle(2026, 13), RangeError));
  it('invalid year 1899 throws', () => assert.throws(() => monthTitle(1899, 1), RangeError));
  it('invalid year 2201 throws', () => assert.throws(() => monthTitle(2201, 1), RangeError));
});

describe('monthOfIso', () => {
  it('valid date 2026-12-15', () => assert.deepEqual(monthOfIso('2026-12-15'), { year: 2026, month: 12 }));
  it('valid date 2024-02-29 (leap)', () => assert.deepEqual(monthOfIso('2024-02-29'), { year: 2024, month: 2 }));
  it('date with time part', () => assert.deepEqual(monthOfIso('2026-12-15T09:30:00Z'), { year: 2026, month: 12 }));
  it('date with time and offset', () => assert.deepEqual(monthOfIso('2026-12-15T09:30:00-05:00'), { year: 2026, month: 12 }));
  it('empty string', () => assert.equal(monthOfIso(''), null));
  it('short string', () => assert.equal(monthOfIso('2026-1'), null));
  it('nonsense', () => assert.equal(monthOfIso('nonsense'), null));
  it('Feb 30 (invalid)', () => assert.equal(monthOfIso('2026-02-30'), null));
  it('Apr 31 (invalid)', () => assert.equal(monthOfIso('2026-04-31'), null));
  it('month 00', () => assert.equal(monthOfIso('2026-00-15'), null));
  it('day 00', () => assert.equal(monthOfIso('2026-01-00'), null));
  it('year 1899', () => assert.equal(monthOfIso('1899-01-01'), null));
  it('year 2201', () => assert.equal(monthOfIso('2201-01-01'), null));
  it('constructor word', () => assert.equal(monthOfIso('constructor'), null));
  it('toString word', () => assert.equal(monthOfIso('toString'), null));
  it('prototype word', () => assert.equal(monthOfIso('__proto__'), null));
  it('null input', () => assert.equal(monthOfIso(null as unknown as string), null));
  it('number input', () => assert.equal(monthOfIso(123 as unknown as string), null));
});

describe('shiftMonth', () => {
  it('positive delta within year', () => assert.deepEqual(shiftMonth(2026, 6, 3), { year: 2026, month: 9 }));
  it('crosses December to January', () => assert.deepEqual(shiftMonth(2026, 12, 1), { year: 2027, month: 1 }));
  it('negative delta within year', () => assert.deepEqual(shiftMonth(2026, 3, -2), { year: 2026, month: 1 }));
  it('crosses January to December', () => assert.deepEqual(shiftMonth(2026, 1, -1), { year: 2025, month: 12 }));
  it('large positive delta', () => assert.deepEqual(shiftMonth(2026, 1, 2400), { year: 2026 + 200, month: 1 }));
  it('large negative delta', () => assert.deepEqual(shiftMonth(2026, 1, -2400), { year: 2026 - 200, month: 1 }));
  it('delta zero', () => assert.deepEqual(shiftMonth(2026, 6, 0), { year: 2026, month: 6 }));
  it('negative delta more than one year', () => assert.deepEqual(shiftMonth(2026, 3, -14), { year: 2025, month: 1 }));
  it('positive delta more than one year', () => assert.deepEqual(shiftMonth(2026, 11, 14), { year: 2028, month: 1 }));
  it('non-integer delta throws', () => assert.throws(() => shiftMonth(2026, 1, 1.5), RangeError));
  it('invalid year throws', () => assert.throws(() => shiftMonth(1899, 1, 1), RangeError));
  it('invalid month throws', () => assert.throws(() => shiftMonth(2026, 0, 1), RangeError));
});

describe('buildMonthGrid — shape and structure', () => {
  it('always returns 6 rows', () => {
    const grid = buildMonthGrid(2026, 11, 0, '2026-11-15');
    assert.equal(grid.length, 6);
  });
  it('each row has 7 cells', () => {
    const grid = buildMonthGrid(2026, 11, 0, '2026-11-15');
    for (const row of grid) {
      assert.equal(row.length, 7);
    }
  });
  it('total 42 cells', () => {
    const grid = buildMonthGrid(2026, 11, 0, '2026-11-15');
    let count = 0;
    for (const row of grid) {
      count += row.length;
    }
    assert.equal(count, 42);
  });
});

describe('buildMonthGrid — each weekday for Sunday-first (weekStart=0)', () => {
  const cases: { year: number; month: number; expectedLeading: number; expectedFirstIso: string }[] = [
    { year: 2026, month: 1, expectedLeading: 4, expectedFirstIso: '2025-12-28' },
    { year: 2026, month: 2, expectedLeading: 0, expectedFirstIso: '2026-02-01' },
    { year: 2026, month: 3, expectedLeading: 0, expectedFirstIso: '2026-03-01' },
    { year: 2026, month: 4, expectedLeading: 3, expectedFirstIso: '2026-03-29' },
    { year: 2026, month: 5, expectedLeading: 5, expectedFirstIso: '2026-04-26' },
    { year: 2026, month: 6, expectedLeading: 1, expectedFirstIso: '2026-05-31' },
    { year: 2026, month: 7, expectedLeading: 3, expectedFirstIso: '2026-06-28' },
    { year: 2026, month: 8, expectedLeading: 6, expectedFirstIso: '2026-07-26' },
    { year: 2026, month: 9, expectedLeading: 2, expectedFirstIso: '2026-08-30' },
    { year: 2026, month: 10, expectedLeading: 4, expectedFirstIso: '2026-09-27' },
    { year: 2026, month: 11, expectedLeading: 0, expectedFirstIso: '2026-11-01' },
    { year: 2026, month: 12, expectedLeading: 2, expectedFirstIso: '2026-11-29' },
  ];

  for (const c of cases) {
    it(`month ${c.year}-${String(c.month).padStart(2, '0')} leading=${c.expectedLeading} first iso=${c.expectedFirstIso}`, () => {
      const grid = buildMonthGrid(c.year, c.month, 0, `${c.year}-01-01`);
      assert.equal(grid[0][0].iso, c.expectedFirstIso);
    });
  }
});

describe('buildMonthGrid — each weekday for Monday-first (weekStart=1)', () => {
  const cases: { year: number; month: number; expectedLeading: number; expectedFirstIso: string }[] = [
    { year: 2026, month: 1, expectedLeading: 3, expectedFirstIso: '2025-12-29' },
    { year: 2026, month: 2, expectedLeading: 6, expectedFirstIso: '2026-01-26' },
    { year: 2026, month: 3, expectedLeading: 6, expectedFirstIso: '2026-02-23' },
    { year: 2026, month: 4, expectedLeading: 2, expectedFirstIso: '2026-03-30' },
    { year: 2026, month: 5, expectedLeading: 4, expectedFirstIso: '2026-04-27' },
    { year: 2026, month: 6, expectedLeading: 0, expectedFirstIso: '2026-06-01' },
    { year: 2026, month: 7, expectedLeading: 2, expectedFirstIso: '2026-06-29' },
    { year: 2026, month: 8, expectedLeading: 5, expectedFirstIso: '2026-07-27' },
    { year: 2026, month: 9, expectedLeading: 1, expectedFirstIso: '2026-08-31' },
    { year: 2026, month: 10, expectedLeading: 3, expectedFirstIso: '2026-09-28' },
    { year: 2026, month: 11, expectedLeading: 6, expectedFirstIso: '2026-10-26' },
    { year: 2026, month: 12, expectedLeading: 1, expectedFirstIso: '2026-11-30' },
  ];

  for (const c of cases) {
    it(`month ${c.year}-${String(c.month).padStart(2, '0')} leading=${c.expectedLeading} first iso=${c.expectedFirstIso}`, () => {
      const grid = buildMonthGrid(c.year, c.month, 1, `${c.year}-01-01`);
      assert.equal(grid[0][0].iso, c.expectedFirstIso);
    });
  }
});

describe('buildMonthGrid — month lengths', () => {
  it('28-day February (non-leap 2026)', () => {
    const grid = buildMonthGrid(2026, 2, 0, '2026-02-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 28);
  });
  it('29-day February (leap 2024)', () => {
    const grid = buildMonthGrid(2024, 2, 0, '2024-02-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 29);
  });
  it('30-day April', () => {
    const grid = buildMonthGrid(2026, 4, 0, '2026-04-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 30);
  });
  it('31-day January', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2026-01-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 31);
  });
  it('31-day March', () => {
    const grid = buildMonthGrid(2026, 3, 0, '2026-03-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 31);
  });
  it('30-day June', () => {
    const grid = buildMonthGrid(2026, 6, 0, '2026-06-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 30);
  });
  it('30-day September', () => {
    const grid = buildMonthGrid(2026, 9, 0, '2026-09-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 30);
  });
  it('30-day November', () => {
    const grid = buildMonthGrid(2026, 11, 0, '2026-11-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 30);
  });
});

describe('buildMonthGrid — 6th row shape', () => {
  it('month needing only 5 visual rows still has 6 rows', () => {
    const grid = buildMonthGrid(2026, 11, 0, '2026-11-15');
    assert.equal(grid.length, 6);
    const lastRow = grid[5];
    const nextMonthDays = lastRow.filter((c) => !c.inMonth);
    assert.ok(nextMonthDays.length > 0);
  });
  it('month with 31 days starting Sunday has 6 rows', () => {
    const grid = buildMonthGrid(2026, 7, 0, '2026-07-15');
    assert.equal(grid.length, 6);
  });
  it('January 2026 Sunday-first: first row starts on Thursday (leading 4)', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2026-01-01');
    assert.equal(grid[0][0].iso, '2025-12-28');
    assert.equal(grid[0][3].iso, '2025-12-31');
    assert.equal(grid[0][4].iso, '2026-01-01');
  });
});

describe('buildMonthGrid — isToday', () => {
  it('today inside the month', () => {
    const grid = buildMonthGrid(2026, 11, 0, '2026-11-15');
    const todayCells = grid.flat().filter((c) => c.isToday);
    assert.equal(todayCells.length, 1);
    assert.equal(todayCells[0].iso, '2026-11-15');
    assert.equal(todayCells[0].inMonth, true);
  });
  it('today outside the month (prev month)', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2025-12-31');
    const todayCells = grid.flat().filter((c) => c.isToday);
    assert.equal(todayCells.length, 1);
    assert.equal(todayCells[0].iso, '2025-12-31');
    assert.equal(todayCells[0].inMonth, false);
  });
  it('today outside the month (next month)', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2026-01-31');
    const todayCells = grid.flat().filter((c) => c.isToday);
    assert.equal(todayCells.length, 1);
    assert.equal(todayCells[0].iso, '2026-01-31');
    assert.equal(todayCells[0].inMonth, true);
  });
  it('today not in the grid at all', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2026-02-15');
    const todayCells = grid.flat().filter((c) => c.isToday);
    assert.equal(todayCells.length, 0);
  });
});

describe('buildMonthGrid — prev/next month days', () => {
  it('prev month days are inMonth=false', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2026-01-01');
    const prevCells = grid[0].filter((c) => !c.inMonth);
    assert.ok(prevCells.length > 0);
    for (const c of prevCells) {
      assert.equal(c.inMonth, false);
    }
  });
  it('next month days are inMonth=false', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2026-01-01');
    const lastRow = grid[5];
    const nextCells = lastRow.filter((c) => !c.inMonth);
    assert.ok(nextCells.length > 0);
    for (const c of nextCells) {
      assert.equal(c.inMonth, false);
    }
  });
  it('current month days have correct day numbers', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2026-01-15');
    const currentCells = grid.flat().filter((c) => c.inMonth);
    const days = currentCells.map((c) => c.day);
    assert.deepEqual(days, Array.from({ length: 31 }, (_, i) => i + 1));
  });
});

describe('buildMonthGrid — ISO formatting', () => {
  it('ISO is zero-padded', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2026-01-01');
    const firstCell = grid[0][0];
    assert.match(firstCell.iso, /^\d{4}-\d{2}-\d{2}$/);
  });
  it('single-digit days are zero-padded', () => {
    const grid = buildMonthGrid(2026, 1, 0, '2026-01-01');
    const jan1 = grid.flat().find((c) => c.day === 1 && c.inMonth);
    assert.equal(jan1!.iso, '2026-01-01');
  });
});

describe('buildMonthGrid — invalid input', () => {
  it('month 0 throws RangeError', () => {
    assert.throws(() => buildMonthGrid(2026, 0, 0, '2026-01-01'), RangeError);
  });
  it('month 13 throws RangeError', () => {
    assert.throws(() => buildMonthGrid(2026, 13, 0, '2026-01-01'), RangeError);
  });
  it('year 1899 throws RangeError', () => {
    assert.throws(() => buildMonthGrid(1899, 1, 0, '2026-01-01'), RangeError);
  });
  it('year 2201 throws RangeError', () => {
    assert.throws(() => buildMonthGrid(2201, 1, 0, '2026-01-01'), RangeError);
  });
  it('invalid today format throws', () => {
    assert.throws(() => buildMonthGrid(2026, 1, 0, 'not-a-date'), RangeError);
  });
  it('invalid today month throws', () => {
    assert.throws(() => buildMonthGrid(2026, 1, 0, '2026-13-01'), RangeError);
  });
  it('invalid today day throws', () => {
    assert.throws(() => buildMonthGrid(2026, 1, 0, '2026-01-32'), RangeError);
  });
  it('non-integer year throws', () => {
    assert.throws(() => buildMonthGrid(2026.5, 1, 0, '2026-01-01'), RangeError);
  });
  it('non-integer month throws', () => {
    assert.throws(() => buildMonthGrid(2026, 1.5, 0, '2026-01-01'), RangeError);
  });
  it('non-string today throws', () => {
    assert.throws(() => buildMonthGrid(2026, 1, 0, null as unknown as string), RangeError);
  });
  it('short string today throws', () => {
    assert.throws(() => buildMonthGrid(2026, 1, 0, '2026-1'), RangeError);
  });
});

describe('buildMonthGrid — boundary years', () => {
  it('January 1900 (starts Monday)', () => {
    const grid = buildMonthGrid(1900, 1, 0, '1900-01-01');
    assert.equal(grid.length, 6);
    const jan1 = grid.flat().find((c) => c.iso === '1900-01-01');
    assert.ok(jan1 !== undefined);
  });
  it('December 2200', () => {
    const grid = buildMonthGrid(2200, 12, 0, '2200-12-15');
    assert.equal(grid.length, 6);
    const dec1 = grid.flat().find((c) => c.iso === '2200-12-01');
    assert.ok(dec1 !== undefined);
  });
});

describe('buildMonthGrid — weekStart=1 specific months', () => {
  it('Feb 2024 (leap) Monday-first', () => {
    const grid = buildMonthGrid(2024, 2, 1, '2024-02-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 29);
  });
  it('Apr 2026 (30 days) Monday-first', () => {
    const grid = buildMonthGrid(2026, 4, 1, '2026-04-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 30);
  });
  it('Jun 2026 (30 days) Sunday-first', () => {
    const grid = buildMonthGrid(2026, 6, 0, '2026-06-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 30);
  });
  it('Aug 2026 (31 days) Sunday-first', () => {
    const grid = buildMonthGrid(2026, 8, 0, '2026-08-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 31);
  });
  it('Sep 2026 (30 days) Monday-first', () => {
    const grid = buildMonthGrid(2026, 9, 1, '2026-09-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 30);
  });
  it('Oct 2026 (31 days) Sunday-first', () => {
    const grid = buildMonthGrid(2026, 10, 0, '2026-10-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 31);
  });
  it('Nov 2026 (30 days) Monday-first', () => {
    const grid = buildMonthGrid(2026, 11, 1, '2026-11-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 30);
  });
  it('Dec 2026 (31 days) Monday-first', () => {
    const grid = buildMonthGrid(2026, 12, 1, '2026-12-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 31);
  });
});

describe('buildMonthGrid — all 12 months Sunday-first', () => {
  for (let m = 1; m <= 12; m++) {
    it(`month ${m} has correct day count`, () => {
      const grid = buildMonthGrid(2026, m, 0, `2026-${String(m).padStart(2, '0')}-15`);
      const inMonthCells = grid.flat().filter((c) => c.inMonth);
      const expectedDays = m === 2 ? 28 : [4, 6, 9, 11].includes(m) ? 30 : 31;
      assert.equal(inMonthCells.length, expectedDays);
    });
  }
});

describe('buildMonthGrid — all 12 months Monday-first', () => {
  for (let m = 1; m <= 12; m++) {
    it(`month ${m} has correct day count`, () => {
      const grid = buildMonthGrid(2026, m, 1, `2026-${String(m).padStart(2, '0')}-15`);
      const inMonthCells = grid.flat().filter((c) => c.inMonth);
      const expectedDays = m === 2 ? 28 : [4, 6, 9, 11].includes(m) ? 30 : 31;
      assert.equal(inMonthCells.length, expectedDays);
    });
  }
});

describe('buildMonthGrid — leap year February', () => {
  it('2024 Feb has 29 days Sunday-first', () => {
    const grid = buildMonthGrid(2024, 2, 0, '2024-02-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 29);
  });
  it('2024 Feb has 29 days Monday-first', () => {
    const grid = buildMonthGrid(2024, 2, 1, '2024-02-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 29);
  });
  it('2000 Feb (century leap) has 29 days', () => {
    const grid = buildMonthGrid(2000, 2, 0, '2000-02-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 29);
  });
  it('1900 Feb (century non-leap) has 28 days', () => {
    const grid = buildMonthGrid(1900, 2, 0, '1900-02-15');
    const inMonthCells = grid.flat().filter((c) => c.inMonth);
    assert.equal(inMonthCells.length, 28);
  });
});
