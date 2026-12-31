export interface DayCell {
  iso: string;
  day: number;
  inMonth: boolean;
  isToday: boolean;
}

export type WeekStart = 0 | 1;

export const WEEKDAY_LABELS_SUNDAY_FIRST: readonly string[] = [
  'Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa',
];

const MONTH_NAMES: readonly string[] = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isValidYear(year: number): boolean {
  return Number.isInteger(year) && year >= 1900 && year <= 2200;
}

function isValidMonth(month: number): boolean {
  return Number.isInteger(month) && month >= 1 && month <= 12;
}

function isValidToday(today: string): boolean {
  if (typeof today !== 'string' || today.length < 10) {
    return false;
  }
  const match = today.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match === null) {
    return false;
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  return isValidYear(year) && isValidMonth(month) && day >= 1 && day <= daysInMonth(year, month);
}

function throwIfInvalidYear(year: number): void {
  if (!isValidYear(year)) {
    throw new RangeError('year must be an integer from 1900 to 2200');
  }
}

function throwIfInvalidMonth(month: number): void {
  if (!isValidMonth(month)) {
    throw new RangeError('month must be an integer from 1 to 12');
  }
}

function throwIfInvalidToday(today: string): void {
  if (!isValidToday(today)) {
    throw new RangeError('today must be a valid YYYY-MM-DD date');
  }
}

export function weekdayLabels(weekStart: WeekStart): string[] {
  const labels = [...WEEKDAY_LABELS_SUNDAY_FIRST];
  if (weekStart === 1) {
    return [...labels.slice(1), labels[0]];
  }
  return labels;
}

export function buildMonthGrid(year: number, month: number, weekStart: WeekStart, today: string): DayCell[][] {
  throwIfInvalidYear(year);
  throwIfInvalidMonth(month);
  throwIfInvalidToday(today);

  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const leadingCells = weekStart === 0 ? firstDow : (firstDow - 1 + 7) % 7;

  const currentDays = daysInMonth(year, month);
  const prevDays = daysInMonth(year, month - 1);

  const grid: DayCell[][] = [];

  let currentMonthDay = 1;
  let nextMonthDay = 1;

  for (let row = 0; row < 6; row++) {
    const cells: DayCell[] = [];
    for (let col = 0; col < 7; col++) {
      const cellIndex = row * 7 + col;
      let iso: string;
      let day: number;
      let inMonth: boolean;

      if (cellIndex < leadingCells) {
        // Previous month
        const prevMonth = month === 1 ? 12 : month - 1;
        const prevYear = month === 1 ? year - 1 : year;
        day = prevDays - leadingCells + cellIndex + 1;
        iso = `${prevYear}-${pad2(prevMonth)}-${pad2(day)}`;
        inMonth = false;
      } else if (cellIndex < leadingCells + currentDays) {
        // Current month
        day = currentMonthDay;
        iso = `${year}-${pad2(month)}-${pad2(day)}`;
        inMonth = true;
        currentMonthDay += 1;
      } else {
        // Next month
        const nextMonth = month === 12 ? 1 : month + 1;
        const nextYear = month === 12 ? year + 1 : year;
        day = nextMonthDay;
        iso = `${nextYear}-${pad2(nextMonth)}-${pad2(day)}`;
        inMonth = false;
        nextMonthDay += 1;
      }

      const isToday = iso === today;
      cells.push({ iso, day, inMonth, isToday });
    }
    grid.push(cells);
  }

  return grid;
}

export function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  if (!Number.isInteger(delta)) {
    throw new RangeError('delta must be an integer');
  }
  throwIfInvalidYear(year);
  throwIfInvalidMonth(month);

  const totalMonths = (month - 1) + delta;
  const newMonth = ((totalMonths % 12) + 12) % 12 + 1;
  const yearDelta = Math.floor(totalMonths / 12);
  const newYear = year + yearDelta;

  return { year: newYear, month: newMonth };
}

export function monthTitle(year: number, month: number): string {
  throwIfInvalidYear(year);
  throwIfInvalidMonth(month);
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

export function monthOfIso(iso: string): { year: number; month: number } | null {
  if (typeof iso !== 'string' || iso.length < 10) {
    return null;
  }
  const datePart = iso.slice(0, 10);
  const match = datePart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match === null) {
    return null;
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);

  if (!isValidYear(year) || !isValidMonth(month) || day < 1) {
    return null;
  }

  // Round-trip validation to catch invalid dates like 2026-02-30.
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }

  return { year, month };
}
