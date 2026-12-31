// Conditional colour on the server: the rules are stored with a view, a copied page takes them along, the rule of a
// deleted property is ignored, and none can hold the id of a row. The browser works out who is coloured: its conditions have to
// mean what they mean in a filter, so both are asked the same here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { colorRuleOps, rowColorer, type ColorRule, type PropertyType, type ViewFilterValue } from '@jotbury/shared';
import { registerActor } from './guests-helpers.ts';
import { app, call, ok, q, startApp, su, type Json } from './relation-fixture.ts';
import { startOfDayIn } from '../src/today.ts';

startApp();

const [A, B] = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];

const rule = (propertyId: string, op: string, value?: unknown, more: Json = {}) => ({
  when: { propertyId, op, ...(value === undefined ? {} : { value }) }, color: 'gray', target: 'row', ...more,
});
const rulesOf = async (viewId: string) => (await su.query('SELECT config FROM database_views WHERE id = $1', [viewId])).rows[0].config.colorRules;

async function table() {
  const me = await registerActor(app, 'colors');
  const db = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Colors' });
  const prop = async (name: string, type: string, config?: Json) =>
    (await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name, type, ...(config ? { config } : {}) })) as { id: string; type: PropertyType };
  const view = async (config: Json) => (await ok(me.token, 'POST', `/databases/${db.id}/views`, { name: 'V', type: 'table', config: { v: 1, ...config } })).id as string;
  return { me, db, prop, view };
}

test('color rules are saved with a view, by themselves or with the rest, and one without its property keeps nothing from being saved', async () => {
  const { me, prop, db, view } = await table();
  const [day, size] = [await prop('Day', 'date'), await prop('Size', 'number')];
  const rules = [rule(day.id, 'before', { $today: true }), rule(size.id, 'gt', 3, { color: 'red', target: 'property' })];
  const id = await view({ colorRules: rules });
  assert.deepEqual(await rulesOf(id), rules);
  const other = await ok(me.token, 'PATCH', `/views/${id}`, { merge: { wrapCells: true } });
  assert.deepEqual(other.config.colorRules, rules, 'another setting leaves them');
  const turned = await ok(me.token, 'PATCH', `/views/${id}`, { merge: { colorRules: [rules[1], rules[0]] } });
  assert.deepEqual(turned.config.colorRules, [rules[1], rules[0]]);
  assert.equal(turned.config.wrapCells, true);

  assert.equal((await call(me.token, 'DELETE', `/databases/${db.id}/properties/${size.id}`)).status, 200);
  assert.equal((await call(me.token, 'GET', `/views/${id}/rows`)).status, 200);
  const after = await ok(me.token, 'PATCH', `/views/${id}`, { merge: { wrapCells: false } });
  assert.equal(after.config.wrapCells, false, 'a rule without its property keeps nothing from being saved');
});

test('no color rule holds the id of a row: a relation can only be asked whether it is empty', async () => {
  const { me, db, prop, view } = await table();
  const link = await prop('Link', 'relation', { targetDatabaseId: db.id });
  const id = await view({ colorRules: [rule(link.id, 'is_not_empty')] });
  for (const op of ['has_any', 'has_none']) {
    const bad = [rule(link.id, op, ['11111111-1111-4111-8111-111111111111'])];
    assert.equal((await call(me.token, 'PATCH', `/views/${id}`, { merge: { colorRules: bad } })).status, 400);
    assert.equal((await call(me.token, 'PATCH', `/views/${id}`, { config: { v: 1, colorRules: bad } })).status, 400);
    assert.equal((await call(me.token, 'POST', `/databases/${db.id}/views`, { name: 'W', type: 'table', config: { v: 1, colorRules: bad } })).status, 400);
  }
  assert.deepEqual(await rulesOf(id), [rule(link.id, 'is_not_empty')]);
});

test('a copied page with a table has the rules, on its own properties', async () => {
  const { me, db, prop, view } = await table();
  const day = await prop('Day', 'date');
  await view({ colorRules: [rule(day.id, 'before', '2026-01-01')] });
  const { page: copy } = await ok(me.token, 'POST', `/pages/${db.pageId}/duplicate`);
  const { rows } = await su.query(
    `SELECT v.config, p.id FROM databases d JOIN database_views v ON v.database_id = d.id JOIN database_properties p ON p.database_id = d.id AND p.name = 'Day' WHERE d.page_id = $1 AND v.config ? 'colorRules'`,
    [copy.id],
  );
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].id, day.id);
  assert.deepEqual(rows[0].config.colorRules, [rule(rows[0].id, 'before', '2026-01-01')]);
});

test('a condition colors the rows that the same filter finds, for every kind of property and every operator', async () => {
  const { me, db, prop, view } = await table();
  const reading = await view({});
  const options = { options: [{ id: A, name: 'A', color: 'red' }, { id: B, name: 'B', color: 'blue' }] };
  const p: Record<string, { id: string; type: PropertyType }> = {
    text: await prop('Text', 'text'), url: await prop('Url', 'url'), email: await prop('Email', 'email'), phone: await prop('Phone', 'phone'),
    number: await prop('Number', 'number'), select: await prop('Select', 'select', options), status: await prop('Status', 'status', { options: options.options.map((o) => ({ ...o, group: 'done' })) }),
    multi: await prop('Multi', 'multi_select', options), person: await prop('Person', 'person'), checkbox: await prop('Done', 'checkbox'),
    date: await prop('Date', 'date'), relation: await prop('Rel', 'relation', { targetDatabaseId: db.id }), id: await prop('No', 'autonumber'),
  };
  p.sum = await prop('Sum', 'formula', { expression: 'prop("Number") * 2' });
  p.words = await prop('Words', 'formula', { expression: 'prop("Text")' });
  p.yes = await prop('Yes', 'formula', { expression: 'prop("Number") > 3' });
  p.then = await prop('Then', 'formula', { expression: 'prop("Date")' });
  const today = new Date().toISOString().slice(0, 10);
  const first = await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'Alpha', values: {
    [p.text.id]: 'Red Apple', [p.url.id]: 'https://example.com/a', [p.email.id]: 'a@example.com', [p.phone.id]: '555-0100', [p.number.id]: 5,
    [p.select.id]: A, [p.status.id]: A, [p.multi.id]: [A, B], [p.person.id]: [me.userId], [p.checkbox.id]: true, [p.date.id]: { start: today },
  } });
  await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'beta', values: {
    [p.text.id]: 'green', [p.url.id]: 'https://example.com/b', [p.email.id]: 'b@example.com', [p.phone.id]: '555-0101', [p.number.id]: -1,
    [p.select.id]: B, [p.status.id]: B, [p.multi.id]: [B], [p.checkbox.id]: false, [p.date.id]: { start: '2020-05-01', end: '2099-05-01' }, [p.relation.id]: [first.id],
  } });
  await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'later', values: { [p.number.id]: 3, [p.date.id]: { start: '2099-01-01T10:00:00.000Z' } } });
  await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: '', values: {} });

  const properties = (await ok(me.token, 'GET', `/databases/${db.id}`)).properties as Array<{ id: string; name: string; type: PropertyType; config?: Json }>;
  const byText: ViewFilterValue[] = ['Red Apple', 'red', 'green', 'alpha', 'Alpha', 'https://example.com/a', 'EXAMPLE', '555-0100'];
  const values = (type: PropertyType, op: string, result?: string): Array<ViewFilterValue | undefined> => {
    if (op === 'is_empty' || op === 'is_not_empty') return [undefined];
    switch (type === 'formula' ? result : type) {
      case 'number': case 'autonumber': return [-1, 2, 3, 5, 10];
      case 'checkbox': case 'boolean': return [true, false];
      case 'date': case 'created_time': case 'last_edited_time': return [today, '2020-05-01', { $today: true }, { $today: true, offsetDays: 1 }, { $today: true, offsetDays: -7 }];
      case 'select': case 'status': return op === 'in' ? [[A], [A, B]] : [A, 'gone'];
      case 'multi_select': return [[A], [B], ['gone']];
      case 'person': return [[{ $me: true }], ['somebody']];
      case 'created_by': case 'last_edited_by': return op === 'in' ? [[{ $me: true }], ['somebody']] : [{ $me: true }, 'somebody'];
      default: return byText;
    }
  };
  // What makes sense for the result of a formula; the menu offers more, and a filter reads "contains" on a number as "at most".
  const opsOfResult: Record<string, PropertyType> = { number: 'number', string: 'text', boolean: 'checkbox', date: 'date' };
  const ctx = { userId: me.userId, today, startOfDay: (day: string) => startOfDayIn(day) };
  const list = (await ok(me.token, 'GET', `/databases/${db.id}/rows`)).items as Json[];
  assert.equal(list.length, 4);
  let asked = 0;
  for (const property of properties) {
    for (const op of colorRuleOps(property.type)) {
      for (const value of values(property.type, op, property.config?.resultType)) {
        if (property.type === 'formula' && typeof value === 'object' && value !== null) continue; // a filter knows no $today there
        if (property.type === 'formula' && !colorRuleOps(opsOfResult[property.config!.resultType]).includes(op)) continue;
        const when = { propertyId: property.id, op, ...(value === undefined ? {} : { value }) };
        const found = await call(me.token, 'POST', `/views/${reading}/rows`, { unsaved: { filter: when } });
        assert.equal(found.status, 200, found.text);
        const colorOf = rowColorer([{ when, color: 'gray', target: 'row' } as ColorRule], properties, ctx);
        const colored = list.filter((row) => colorOf(row as Parameters<typeof colorOf>[0]).row).map((row) => row.title);
        assert.deepEqual(colored, (found.body.items as Json[]).map((row) => row.title), `${property.name} ${op} ${q(value)}`);
        asked += 1;
      }
    }
  }
  assert.ok(asked > 150, `${asked} conditions compared`);
});
