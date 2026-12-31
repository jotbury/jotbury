import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { Desk, painted } from './big-database.ts';

// Audit 2026-12-22: the form never asked which property a rollup works on, so a sum over 10 and 30 read 0 and the highest
// value was blank. The form and the column menu now have that choice, and a rollup without it says what is wrong.

async function customersAndOrders(desk: Desk) {
  const orders = await desk.database('Orders');
  const amount = await desk.property(orders.id, 'Amount', 'number');
  const discount = await desk.property(orders.id, 'Discount', 'number');
  await desk.property(orders.id, 'Paid', 'checkbox');
  await desk.property(orders.id, 'Note', 'text');
  await desk.rows(orders.id, { Amount: amount, Discount: discount }, Array.from({ length: 900 }, (_, i) => [`Order ${i + 1}`, String(i + 1), '2']));
  const order = async (title: string) =>
    (await desk.get<{ items: Array<{ id: string; title: string }> }>(`/databases/${orders.id}/rows?title=${encodeURIComponent(title)}`)).items.find((i) => i.title === title)!.id;
  const customers = await desk.database('Customers');
  const relation = await desk.property(customers.id, 'Orders of', 'relation', { targetDatabaseId: orders.id, limit: 'many' });
  await desk.row(customers.id, 'Acme', { [relation]: [await order('Order 810'), await order('Order 30')] });
  return { customers: customers.id, relation, amount };
}

/** The select under the caption "Property". */
const propertyChoice = (within: Locator) => within.locator('label', { has: within.page().locator('span', { hasText: /^Property$/ }) }).locator('select');
const cell = (page: Page, column: number) => page.locator(`[data-cell="0-${column}"]`);

test('a new rollup asks for its property and shows the real result', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { customers } = await customersAndOrders(desk);
  await desk.view(customers, 'All', 'table');
  await desk.openInBrowser(page, 'Customers');
  await page.getByRole('button', { name: 'Add property' }).first().click();
  const form = page.locator('.db-add-prop-popover');
  await form.getByLabel('Name').fill('Total');
  await form.getByLabel('Type').selectOption('rollup');
  await expect(propertyChoice(form)).toHaveCount(0); // counting the links needs none
  await form.getByLabel('Calculate').selectOption('sum');
  await expect(propertyChoice(form).locator('option')).toHaveText(['Amount', 'Discount']);
  await form.getByLabel('Calculate').selectOption('percent_done');
  await expect(propertyChoice(form).locator('option')).toHaveText(['No matching properties']);
  await form.getByRole('button', { name: 'Add property' }).click();
  await expect(form.getByRole('alert')).toHaveText('The related database has no property for this calculation.');
  await form.getByLabel('Calculate').selectOption('max');
  await expect(form.getByRole('alert')).toHaveCount(0);
  await propertyChoice(form).selectOption({ label: 'Amount' });
  await form.getByRole('button', { name: 'Add property' }).click();
  await expect(form).toHaveCount(0);
  await expect(cell(page, 2)).toHaveText('810');
  await page.reload();
  await expect(cell(page, 2)).toHaveText('810');
});

test('the choice follows the relation, also when an older answer comes late', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { customers } = await customersAndOrders(desk);
  const shops = await desk.database('Shops');
  await desk.property(shops.id, 'Floor area', 'number');
  await desk.property(customers, 'Shops of', 'relation', { targetDatabaseId: shops.id, limit: 'many' });
  await desk.view(customers, 'All', 'table');
  await desk.openInBrowser(page, 'Customers');
  await page.getByRole('button', { name: 'Add property' }).first().click();
  const form = page.locator('.db-add-prop-popover');
  await form.getByLabel('Type').selectOption('rollup');
  await form.getByLabel('Calculate').selectOption('sum');
  const options = propertyChoice(form).locator('option');
  await expect(options).toHaveText(['Amount', 'Discount']);
  let answer!: () => void;
  const held = new Promise<void>((done) => (answer = done));
  await page.route(`**/databases/${shops.id}`, async (route) => {
    await held;
    await route.continue();
  });
  await form.getByLabel(/^Relation/).selectOption({ label: 'Shops of' });
  await expect(options).toHaveText(['Loading…']);
  await expect(form.getByRole('button', { name: 'Add property' })).toBeDisabled();
  await form.getByLabel(/^Relation/).selectOption({ label: 'Orders of' });
  await expect(options).toHaveText(['Amount', 'Discount']);
  const late = page.waitForResponse(`**/databases/${shops.id}`);
  answer();
  await (await late).finished();
  await painted(page);
  await expect(options).toHaveText(['Amount', 'Discount']);
  await form.getByLabel(/^Relation/).selectOption({ label: 'Shops of' });
  await expect(options).toHaveText(['Floor area']);
});

test('a rollup without a property says so, and the column menu lets you choose it', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { customers, relation } = await customersAndOrders(desk);
  const old = (name: string, fn: string) => desk.property(customers, name, 'rollup', { relationPropertyId: relation, targetPropertyId: null, fn });
  await old('Total', 'sum');
  await old('Highest', 'max');
  await old('Links', 'count');
  await desk.view(customers, 'All', 'table');
  await desk.openInBrowser(page, 'Customers');
  await expect(cell(page, 2)).toHaveText('Property missing');
  await expect(cell(page, 3)).toHaveText('Property missing');
  await expect(cell(page, 4)).toHaveText('2');

  await page.getByRole('columnheader', { name: 'Total' }).getByRole('button', { name: 'Total' }).click();
  const menu = page.getByRole('menu', { name: 'Total options' });
  await expect(propertyChoice(menu).locator('option')).toHaveText(['Choose a property', 'Amount', 'Discount']);
  await propertyChoice(menu).selectOption({ label: 'Amount' });
  await expect(menu).toHaveCount(0);
  await expect(cell(page, 2)).toHaveText('840');
  await page.reload();
  await expect(cell(page, 2)).toHaveText('840');

  // The menu shows the choice, and a rollup that a formula reads tells why it cannot change.
  await desk.property(customers, 'Twice', 'formula', { expression: 'prop("Total") * 2' });
  await page.getByRole('columnheader', { name: 'Total' }).getByRole('button', { name: 'Total' }).click();
  await expect(propertyChoice(menu).locator('option:checked')).toHaveText('Amount');
  await expect(propertyChoice(menu).locator('option')).toHaveText(['Amount', 'Discount']);
  await propertyChoice(menu).selectOption({ label: 'Discount' });
  await expect(menu.getByRole('alert')).toHaveText('cannot change rollup: referenced by formula Twice');
  await expect(cell(page, 2)).toHaveText('840');
  await page.keyboard.press('Escape');
  await page.getByRole('columnheader', { name: 'Links' }).getByRole('button', { name: 'Links' }).click();
  await expect(propertyChoice(page.getByRole('menu', { name: 'Links options' }))).toHaveCount(0);
});

test('"show unique values" shows the distinct titles of the linked rows and follows them', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const carousels = await desk.database('Carousels');
  await desk.property(carousels.id, 'Posted', 'date');
  await desk.property(carousels.id, 'Done', 'checkbox');
  const [cats, dogs, again] = [await desk.row(carousels.id, 'Cats'), await desk.row(carousels.id, 'Dogs'), await desk.row(carousels.id, 'Cats')];
  const scripts = await desk.database('Scripts');
  await desk.view(scripts.id, 'All', 'table');
  await desk.row(scripts.id, 'Script');
  await desk.openInBrowser(page, 'Scripts');

  // The relation and the rollup are both made in the table.
  await page.getByRole('button', { name: 'Add property' }).first().click();
  const form = page.locator('.db-add-prop-popover');
  await form.getByLabel('Name').fill('IG Carousels');
  await form.getByLabel('Type').selectOption('relation');
  await form.getByLabel('Related database').selectOption({ label: 'Carousels' });
  await form.getByRole('button', { name: 'Add property' }).click();
  await expect(form).toHaveCount(0);
  const { properties } = await desk.get<{ properties: Array<{ id: string; name: string }> }>(`/databases/${scripts.id}`);
  const relation = properties.find((p) => p.name === 'IG Carousels')!.id;
  const { items } = await desk.get<{ items: Array<{ id: string }> }>(`/databases/${scripts.id}/rows`);
  await desk.patch(`/rows/${items[0].id}`, { values: { [relation]: [dogs, cats, again] } });

  await page.getByRole('button', { name: 'Add property' }).first().click();
  await form.getByLabel('Name').fill('Carousel Title');
  await form.getByLabel('Type').selectOption('rollup');
  await form.getByLabel('Calculate').selectOption({ label: 'show unique values' });
  await expect(propertyChoice(form).locator('option')).toHaveText(['Name', 'Posted', 'Scripts']); // not "Done": a checkbox has nothing to show
  await propertyChoice(form).selectOption({ label: 'Name' });
  await form.getByRole('button', { name: 'Add property' }).click();
  await expect(form).toHaveCount(0);
  await expect(cell(page, 2)).toHaveText('Dogs, Cats');

  await desk.patch(`/rows/${again}`, { title: 'Birds' });
  await page.reload();
  await expect(cell(page, 2)).toHaveText('Dogs, Cats, Birds');

  // The column menu shows the choice, and a date is shown as one.
  await page.getByRole('columnheader', { name: 'Carousel Title' }).getByRole('button', { name: 'Carousel Title' }).click();
  const menu = page.getByRole('menu', { name: 'Carousel Title options' });
  await expect(propertyChoice(menu).locator('option:checked')).toHaveText('Name');
  const posted = (await desk.get<{ properties: Array<{ id: string; name: string }> }>(`/databases/${carousels.id}`)).properties.find((p) => p.name === 'Posted')!.id;
  await desk.patch(`/rows/${dogs}`, { values: { [posted]: { start: '2020-05-01' } } });
  await propertyChoice(menu).selectOption({ label: 'Posted' });
  await expect(cell(page, 2)).toHaveText('May 1, 2020');
});
