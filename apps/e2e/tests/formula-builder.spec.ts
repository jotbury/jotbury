import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Wave 4 (approved design): the formula builder. Pieces are picked or dragged into slots, the answer for real rows updates
// while you build, and Done saves the formula that the server understands.

test('build a formula by picking and dropping, see the answer for real rows, save it', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const db = (await (await request.post(`/api/workspaces/${workspaces[0].id}/databases`, { headers, data: { name: 'Orders' } })).json()) as { id: string };
  const prop = async (name: string, type: string, config?: unknown) => {
    const res = await request.post(`/api/databases/${db.id}/properties`, { headers, data: config ? { name, type, config } : { name, type } });
    expect(res.ok(), `create ${name}`).toBeTruthy();
    return ((await res.json()) as { id: string }).id;
  };
  const price = await prop('Price', 'number');
  const qty = await prop('Qty', 'number');
  const total = await prop('Total', 'formula', { expression: 'prop("Price") * prop("Qty")' });
  for (const [title, p, q] of [['Chairs', 10, 3], ['Tables', 200, 2]] as const) {
    expect((await request.post(`/api/databases/${db.id}/rows`, { headers, data: { title, values: { [price]: p, [qty]: q } } })).ok()).toBeTruthy();
  }
  const savedExpression = async () => {
    const res = await request.get(`/api/databases/${db.id}`, { headers });
    const body = (await res.json()) as { properties: Array<{ id: string; config?: { expression?: string } }> };
    return body.properties.find((x) => x.id === total)?.config?.expression ?? null;
  };

  await loginViaUi(page, user);
  await page.locator('.sidebar .page-name', { hasText: 'Orders' }).first().click();
  await page.getByRole('columnheader', { name: 'Total' }).getByRole('button').first().click();
  await page.getByRole('menuitem', { name: 'Edit formula', exact: true }).click();
  const builder = page.getByRole('dialog', { name: 'Formula for Total' });
  await expect(builder).toBeVisible();

  // The saved formula opens as blocks, and the answer for the real rows is shown at once.
  const bar = builder.getByRole('group', { name: 'Formula' });
  await expect(bar).toContainText('Price');
  await expect(bar).toContainText('Qty');
  await expect(builder.getByText('Chairs')).toBeVisible();
  await expect(builder.getByRole('cell', { name: '30', exact: true })).toBeVisible();
  await expect(builder.getByRole('cell', { name: '400', exact: true })).toBeVisible();

  // Start blank, drag Add into the empty formula, then pick the two columns: the empty slots fill left to right.
  await builder.getByRole('button', { name: 'Blank' }).click();
  await expect(bar.getByRole('button', { name: /Empty slot/ }).first()).toBeVisible();
  await builder.getByRole('button', { name: /^Add\b/ }).first().dragTo(bar.getByRole('button', { name: /Empty slot/ }).first());
  await expect(bar.getByRole('button', { name: /Empty slot/ })).toHaveCount(2);
  await builder.getByRole('button', { name: 'Price number', exact: true }).click();
  await builder.getByRole('button', { name: 'Qty number', exact: true }).click();
  await expect(bar.getByRole('button', { name: /Empty slot/ })).toHaveCount(0);
  await expect(builder.getByRole('cell', { name: '13', exact: true })).toBeVisible(); // 10 + 3
  await expect(builder.getByRole('cell', { name: '202', exact: true })).toBeVisible(); // 200 + 2
  await expect(builder.getByRole('status')).toContainText('Looks good');

  // Undo goes back a step; Done saves the formula in the form the server understands.
  await builder.getByRole('button', { name: 'Undo' }).click();
  await expect(bar.getByRole('button', { name: /Empty slot/ })).toHaveCount(1);
  await builder.getByRole('button', { name: 'Qty number', exact: true }).click();
  await builder.getByRole('button', { name: 'Done' }).click();
  await expect(builder).toHaveCount(0);
  await expect.poll(savedExpression).toBe('prop("Price") + prop("Qty")');

  // The saved formula computes in the table.
  await expect(page.getByText('202').first()).toBeVisible();
});
