export interface ParseContext {
	today: string;
}


function daysInMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isValidDate(year: number, month: number, day: number): boolean {
	return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function pad2(n: number): string {
	return String(n).padStart(2, '0');
}

function toDateISO(year: number, month: number, day: number): string {
	return `${year}-${pad2(month)}-${pad2(day)}`;
}

const MONTH_NAMES: Record<string, number> = {
	jan: 1,
	january: 1,
	feb: 2,
	february: 2,
	mar: 3,
	march: 3,
	apr: 4,
	april: 4,
	may: 5,
	jun: 6,
	june: 6,
	jul: 7,
	july: 7,
	aug: 8,
	august: 8,
	sep: 9,
	sept: 9,
	september: 9,
	oct: 10,
	october: 10,
	nov: 11,
	november: 11,
	dec: 12,
	december: 12,
};

// Own keys only: a typed word such as 'constructor' or 'toString' must not resolve to something on Object.prototype.
function lookup(table: Record<string, number>, key: string): number | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

const WEEKDAY_NAMES: Record<string, number> = {
	mon: 1,
	monday: 1,
	tue: 2,
	tues: 2,
	tuesday: 2,
	wed: 3,
	wednesday: 3,
	thu: 4,
	thur: 4,
	thurs: 4,
	thursday: 4,
	fri: 5,
	friday: 5,
	sat: 6,
	saturday: 6,
	sun: 0,
	sunday: 0,
};


function addDays(year: number, month: number, day: number, delta: number): [number, number, number] {
	const d = new Date(Date.UTC(year, month - 1, day + delta));
	return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
}

function addMonths(year: number, month: number, day: number, delta: number): [number, number, number] {
	let mYear = year;
	let mMonth = month + delta;
	while (mMonth > 12) {
		mMonth -= 12;
		mYear += 1;
	}
	while (mMonth < 1) {
		mMonth += 12;
		mYear -= 1;
	}
	const maxDay = daysInMonth(mYear, mMonth);
	const newDay = day > maxDay ? maxDay : day;
	return [mYear, mMonth, newDay];
}

function parseToday(ctx: ParseContext): [number, number, number] {
	const parts = ctx.today.split('-');
	return [
		Number.parseInt(parts[0], 10),
		Number.parseInt(parts[1], 10),
		Number.parseInt(parts[2], 10),
	];
}

export function parseDateInput(text: string, ctx: ParseContext): string | null {
	const [todayYear, todayMonth, todayDay] = parseToday(ctx);

	// Normalize: trim, lowercase, collapse spaces, strip commas and trailing dot.
	let s = text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/,/g, '').replace(/\.$/, '');

	if (s.length === 0) {
		return null;
	}

	// Keywords.
	if (s === 'today') {
		return ctx.today;
	}
	if (s === 'tomorrow') {
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, 1);
		return toDateISO(y, m, d);
	}
	if (s === 'yesterday') {
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, -1);
		return toDateISO(y, m, d);
	}

	// Relative: week spans.
	if (s === 'next week') {
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, 7);
		return toDateISO(y, m, d);
	}
	if (s === 'last week') {
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, -7);
		return toDateISO(y, m, d);
	}

	// Relative: days.
	const inDaysMatch = s.match(/^in (\d+) days?$/);
	if (inDaysMatch !== null) {
		const n = Number.parseInt(inDaysMatch[1], 10);
		if (n > 3650) {
			return null;
		}
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, n);
		return toDateISO(y, m, d);
	}

	const daysAgoMatch = s.match(/^(\d+) days? ago$/);
	if (daysAgoMatch !== null) {
		const n = Number.parseInt(daysAgoMatch[1], 10);
		if (n > 3650) {
			return null;
		}
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, -n);
		return toDateISO(y, m, d);
	}

	// Relative: weeks.
	const inWeeksMatch = s.match(/^in (\d+) weeks?$/);
	if (inWeeksMatch !== null) {
		const n = Number.parseInt(inWeeksMatch[1], 10);
		if (n > 3650) {
			return null;
		}
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, n * 7);
		return toDateISO(y, m, d);
	}

	const weeksAgoMatch = s.match(/^(\d+) weeks? ago$/);
	if (weeksAgoMatch !== null) {
		const n = Number.parseInt(weeksAgoMatch[1], 10);
		if (n > 3650) {
			return null;
		}
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, -n * 7);
		return toDateISO(y, m, d);
	}

	// Relative: months.
	if (s === 'next month') {
		const [y, m, d] = addMonths(todayYear, todayMonth, todayDay, 1);
		return toDateISO(y, m, d);
	}
	if (s === 'last month') {
		const [y, m, d] = addMonths(todayYear, todayMonth, todayDay, -1);
		return toDateISO(y, m, d);
	}

	const inMonthsMatch = s.match(/^in (\d+) months?$/);
	if (inMonthsMatch !== null) {
		const n = Number.parseInt(inMonthsMatch[1], 10);
		if (n > 3650) {
			return null;
		}
		const [y, m, d] = addMonths(todayYear, todayMonth, todayDay, n);
		return toDateISO(y, m, d);
	}

	const monthsAgoMatch = s.match(/^(\d+) months? ago$/);
	if (monthsAgoMatch !== null) {
		const n = Number.parseInt(monthsAgoMatch[1], 10);
		if (n > 3650) {
			return null;
		}
		const [y, m, d] = addMonths(todayYear, todayMonth, todayDay, -n);
		return toDateISO(y, m, d);
	}

	// Weekday patterns: `next <day>`, `last <day>`, bare `<day>`.
	const weekdayRegex =
		/^(mon|monday|tuesday|tues|tue|wednesday|wed|thursday|thur|thurs|thu|friday|fri|saturday|sat|sunday|sun)$/;

	const nextWeekdayMatch = s.match(/^next (.+)$/);
	if (nextWeekdayMatch !== null) {
		const name = nextWeekdayMatch[1];
		const target = lookup(WEEKDAY_NAMES, name);
		if (target === undefined) {
			return null;
		}
		const todayDow = new Date(Date.UTC(todayYear, todayMonth - 1, todayDay)).getUTCDay();
		let diff = (target - todayDow + 7) % 7;
		if (diff === 0) {
			diff = 7;
		}
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, diff);
		return toDateISO(y, m, d);
	}

	const lastWeekdayMatch = s.match(/^last (.+)$/);
	if (lastWeekdayMatch !== null) {
		const name = lastWeekdayMatch[1];
		const target = lookup(WEEKDAY_NAMES, name);
		if (target === undefined) {
			return null;
		}
		const todayDow = new Date(Date.UTC(todayYear, todayMonth - 1, todayDay)).getUTCDay();
		let diff = (target - todayDow + 7) % 7;
		if (diff === 0) {
			const [y, m, d] = addDays(todayYear, todayMonth, todayDay, -7);
			return toDateISO(y, m, d);
		}
		const backwardDiff = 7 - diff;
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, -backwardDiff);
		return toDateISO(y, m, d);
	}

	const bareWeekdayMatch = s.match(weekdayRegex);
	if (bareWeekdayMatch !== null) {
		const name = bareWeekdayMatch[1];
		const target = lookup(WEEKDAY_NAMES, name) as number; // weekdayRegex only matches known names
		const todayDow = new Date(Date.UTC(todayYear, todayMonth - 1, todayDay)).getUTCDay();
		let diff = (target - todayDow + 7) % 7;
		if (diff === 0) {
			diff = 7;
		}
		const [y, m, d] = addDays(todayYear, todayMonth, todayDay, diff);
		return toDateISO(y, m, d);
	}

	// ISO format: YYYY-MM-DD.
	const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (isoMatch !== null) {
		const year = Number.parseInt(isoMatch[1], 10);
		const month = Number.parseInt(isoMatch[2], 10);
		const day = Number.parseInt(isoMatch[3], 10);
		if (year < 1900 || year > 2200) {
			return null;
		}
		if (!isValidDate(year, month, day)) {
			return null;
		}
		return toDateISO(year, month, day);
	}

	// US numeric format: MM/DD/YYYY.
	const usMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
	if (usMatch !== null) {
		const month = Number.parseInt(usMatch[1], 10);
		const day = Number.parseInt(usMatch[2], 10);
		const year = Number.parseInt(usMatch[3], 10);
		if (year < 1900 || year > 2200) {
			return null;
		}
		if (!isValidDate(year, month, day)) {
			return null;
		}
		return toDateISO(year, month, day);
	}

	// Month-name forms: "Dec 15 2026", "Dec 15", "15 Dec 2026", "15 dec", "December 15".
	const monthFirstMatch = s.match(/^([a-z]+)\s+(\d{1,2}),?\s*(\d{4})?$/);
	if (monthFirstMatch !== null) {
		const monthName = monthFirstMatch[1];
		const day = Number.parseInt(monthFirstMatch[2], 10);
		const yearStr = monthFirstMatch[3];
		const month = lookup(MONTH_NAMES, monthName);
		if (month === undefined) {
			return null;
		}
		const year = yearStr !== undefined ? Number.parseInt(yearStr) : todayYear;
		if (year < 1900 || year > 2200) {
			return null;
		}
		if (!isValidDate(year, month, day)) {
			return null;
		}
		return toDateISO(year, month, day);
	}

	const dayFirstMatch = s.match(/^(\d{1,2})\s+([a-z]+),?\s*(\d{4})?$/);
	if (dayFirstMatch !== null) {
		const day = Number.parseInt(dayFirstMatch[1], 10);
		const monthName = dayFirstMatch[2];
		const yearStr = dayFirstMatch[3];
		const month = lookup(MONTH_NAMES, monthName);
		if (month === undefined) {
			return null;
		}
		const year = yearStr !== undefined ? Number.parseInt(yearStr) : todayYear;
		if (year < 1900 || year > 2200) {
			return null;
		}
		if (!isValidDate(year, month, day)) {
			return null;
		}
		return toDateISO(year, month, day);
	}

	// Unrecognised input.
	return null;
}
