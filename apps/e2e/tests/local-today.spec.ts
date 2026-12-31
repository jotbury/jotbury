import { expect, test } from './fixtures.ts';
import { Desk, tableTitles } from './big-database.ts';

// "Today" is the date where the person is (backlog 142). The calendar and the date picker went by the date of the browser, a
// filter, a new row and a pasted "today" by the date in UTC: in the evening in Toronto one screen showed two days as today.

// There is always a place with another date than UTC, so this does not depend on the hour in which it runs.
const far = new Date().getUTCHours() >= 10 ? { timezoneId: 'Pacific/Kiritimati', hours: 14 } : { timezoneId: 'Pacific/Pago_Pago', hours: -11 };
const day = (offset = 0) => new Date(Date.now() + far.hours * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
test.use({ timezoneId: far.timezoneId, permissions: ['clipboard-read', 'clipboard-write'] });

test('the filter, a new row, a pasted "today" and the calendar mean the same day, the one where the person is', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { id: db } = await desk.database('Plans');
  const due = await desk.property(db, 'Due', 'date');
  for (const [title, offset] of [['yesterday', -1], ['this day', 0], ['tomorrow', 1]] as const) await desk.row(db, title, { [due]: { start: day(offset) } });
  const blank = [await desk.row(db, 'blank 1'), await desk.row(db, 'blank 2')];
  const filter = { propertyId: due, op: 'eq', value: { $today: true } };
  await desk.view(db, 'Due today', 'table', { filter });
  await desk.view(db, 'Month', 'calendar', { filter, calendar: { datePropertyId: due } });
  const dueOf = async (row: string) => (await desk.get<{ values: Record<string, unknown> }>(`/rows/${row}`)).values[due];

  await desk.openInBrowser(page, 'Plans');
  await page.getByRole('tab', { name: 'Due today' }).click();
  await expect(tableTitles(page)).toHaveText(['this day']);

  const made = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/databases/${db}/rows`));
  await page.locator('.db-table-new-row-btn').click();
  const { id } = (await (await made).json()) as { id: string };
  expect(await dueOf(id)).toEqual({ start: day() });
  await page.reload();
  await page.getByRole('tab', { name: 'Due today' }).click();
  await expect(tableTitles(page)).toHaveCount(2);

  await page.getByRole('tab', { name: 'Month' }).click();
  await expect(page.locator('.db-cal-cell.is-today').getByText('this day')).toBeVisible();

  await page.getByRole('tab').first().click();
  const cell = (row: string) => page.locator(`[data-row-id="${row}"] [data-cell$="-1"]`);
  await page.evaluate(() => navigator.clipboard.writeText('today'));
  await cell(blank[0]).focus();
  await page.keyboard.press('ControlOrMeta+v');
  await expect.poll(() => dueOf(blank[0])).toEqual({ start: day() });
  // One word into several selected cells.
  await page.evaluate(() => navigator.clipboard.writeText('tomorrow'));
  await page.keyboard.press('Shift+ArrowDown');
  await expect(cell(blank[1])).toHaveClass(/is-cell-selected/);
  await page.keyboard.press('ControlOrMeta+v');
  await expect.poll(async () => [await dueOf(blank[0]), await dueOf(blank[1])]).toEqual([{ start: day(1) }, { start: day(1) }]);
});

test('"Created is today" shows what was made today, and "is before today" does not', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { id: db } = await desk.database('Notes');
  const made = await desk.property(db, 'Made', 'created_time');
  await desk.row(db, 'just now');
  // With and without the row in turn, so that no view passes with the rows of the one before it.
  const views = [
    ['Earlier', 'before', { $today: true }, []], ['Today', 'eq', { $today: true }, ['just now']],
    ['Later', 'after', { $today: true }, []], ['Until today', 'on_or_before', { $today: true }, ['just now']],
    ['Not then', 'ne', day(), []], ['Then', 'eq', day(), ['just now']],
  ] as const;
  for (const [name, op, value] of views) await desk.view(db, name, 'table', { filter: { propertyId: made, op, value } });
  await desk.openInBrowser(page, 'Notes');
  await expect(tableTitles(page)).toHaveText(['just now']);
  for (const [name, , , titles] of views) {
    const answer = page.waitForResponse((r) => /\/views\/[^/]+\/rows/.test(r.url()));
    await page.getByRole('tab', { name, exact: true }).click();
    await answer;
    await expect(tableTitles(page), name).toHaveText(titles);
  }
});
