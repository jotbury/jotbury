import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boardGroupProperty, groupRows, groupValueForKey } from './group-rows.ts';

test('groupRows returns empty when groupProp is null', () => {
  const res = groupRows({ groupProp: null, rows: [{ id: 'r1', values: {} }] });
  assert.deepEqual(res, { visibleGroups: [], hiddenGroups: [] });
});

test('groupRows groups status property with and without config options', () => {
  const prop = {
    id: 'p1',
    type: 'status',
    config: {
      options: [
        { id: 'todo', name: 'Not started', color: 'gray' },
        { id: 'doing', name: 'In progress' },
      ],
    },
  };
  const rows = [
    { id: 'r1', values: { p1: 'todo' } },
    { id: 'r2', values: { p1: 'todo' } },
    { id: 'r3', values: { p1: '' } },
    { id: 'r4', values: {} },
  ];
  const res = groupRows({ groupProp: prop, rows });
  assert.equal(res.visibleGroups.length, 3);
  assert.equal(res.visibleGroups[0].rows.length, 2);
  assert.equal(res.visibleGroups[1].color, 'default');
  assert.equal(res.visibleGroups[1].rows.length, 0);
  assert.equal(res.visibleGroups[2].label, 'No status');
  assert.equal(res.visibleGroups[2].rows.length, 2);
  assert.deepEqual(res.hiddenGroups, []);
});

test('groupRows groups select property and hides empty groups when hideEmpty is true', () => {
  const prop = {
    id: 'p1',
    type: 'select',
    config: { options: [{ id: 'a', name: 'Alpha', color: 'blue' }, { id: 'b', name: 'Beta' }] },
  };
  const rows = [{ id: 'r1', values: { p1: 'a' } }];
  const res = groupRows({ groupProp: prop, rows, hideEmpty: true });
  assert.equal(res.visibleGroups.length, 1);
  assert.equal(res.visibleGroups[0].key, 'a');
  assert.equal(res.hiddenGroups.length, 2);
  assert.equal(res.hiddenGroups[0].color, 'default');
  assert.equal(res.hiddenGroups[1].label, 'Uncategorized');
});

test('groupRows handles invalid config object gracefully', () => {
  const prop = { id: 'p1', type: 'select', config: { options: 'bad' } };
  const res = groupRows({ groupProp: prop, rows: [] });
  assert.equal(res.visibleGroups.length, 1);
  assert.equal(res.visibleGroups[0].label, 'Uncategorized');

  const noCfg = { id: 'p2', type: 'status' };
  const res2 = groupRows({ groupProp: noCfg, rows: [] });
  assert.equal(res2.visibleGroups.length, 1);
  assert.equal(res2.visibleGroups[0].label, 'No status');
});

test('groupRows groups checkbox, person, and unknown property types', () => {
  const cbProp = { id: 'cb', type: 'checkbox' };
  const cbRes = groupRows({
    groupProp: cbProp,
    rows: [
      { id: 'r1', values: { cb: true } },
      { id: 'r2', values: { cb: false } },
      { id: 'r3', values: {} },
    ],
  });
  assert.equal(cbRes.visibleGroups[0].rows.length, 1);
  assert.equal(cbRes.visibleGroups[1].rows.length, 2);

  const personProp = { id: 'per', type: 'person' };
  const personRes = groupRows({
    groupProp: personProp,
    members: [{ userId: 'u1', user: { name: 'Alice' } }],
    rows: [
      { id: 'r1', values: { per: ['u1', 123] } },
      { id: 'r2', values: { per: [] } },
      { id: 'r3', values: { per: 'not-an-array' } },
    ],
  });
  assert.equal(personRes.visibleGroups[0].label, 'Alice');
  assert.equal(personRes.visibleGroups[0].rows.length, 1);
  assert.equal(personRes.visibleGroups[1].label, 'Unassigned');
  assert.equal(personRes.visibleGroups[1].rows.length, 2);

  const otherProp = { id: 'x', type: 'text' };
  const otherRes = groupRows({ groupProp: otherProp, rows: [] });
  assert.deepEqual(otherRes, { visibleGroups: [], hiddenGroups: [] });
});

test('groupRows uses explicit server groups when provided', () => {
  const prop = { id: 'p1', type: 'select' };
  const res = groupRows({
    groupProp: prop,
    rows: [{ id: 'r1', values: { p1: 'k1' } }],
    groups: [
      { key: 'k1', label: 'Key 1', color: 'red' },
      { key: null, label: 'None', color: null },
    ],
  });
  assert.equal(res.visibleGroups.length, 2);
  assert.equal(res.visibleGroups[0].color, 'red');
  assert.equal(res.visibleGroups[0].rows.length, 1);
  assert.equal(res.visibleGroups[1].color, 'default');
});

test('groupValueForKey maps checkbox, person, and select/status keys', () => {
  assert.equal(groupValueForKey('checkbox', 'true'), true);
  assert.equal(groupValueForKey('checkbox', 'false'), false);
  assert.deepEqual(groupValueForKey('person', 'u1'), ['u1']);
  assert.deepEqual(groupValueForKey('person', null), []);
  assert.equal(groupValueForKey('status', 'done'), 'done');
  assert.equal(groupValueForKey('status', null), null);
});

test('groupRows counts the rows that are not loaded yet, and follows rows that are added, moved or removed', () => {
  const prop = { id: 'p1', type: 'select', config: { options: [{ id: 'hot', name: 'Hot' }, { id: 'cold', name: 'Cold' }] } };
  const row = (id: string, value: unknown) => ({ id, values: { p1: value } });
  const groups = [
    { key: 'hot', label: 'Hot', count: 225 },
    { key: 'cold', label: 'Cold', count: 1 },
    { key: null, label: 'Uncategorized', count: 7 },
  ];
  const loaded = [row('a', 'hot'), row('b', 'hot'), row('c', 'cold')];
  const counts = (rows: typeof loaded, countedRows?: typeof loaded, hideEmpty = false) =>
    groupRows({ groupProp: prop, rows, groups, countedRows, hideEmpty }).visibleGroups.map((g) => g.count);

  assert.deepEqual(counts(loaded, loaded), [225, 1, 7]);
  assert.deepEqual(counts([...loaded, row('new', 'cold')], loaded), [225, 2, 7], 'a new row counts');
  assert.deepEqual(counts([row('a', 'cold'), loaded[1], loaded[2]], loaded), [224, 2, 7], 'a moved row counts where it is now');
  assert.deepEqual(counts(loaded.slice(1), loaded), [224, 1, 7], 'a deleted row no longer counts');
  assert.deepEqual(counts(loaded.slice(0, 2), loaded, true), [225, 7], 'only a group without any row is empty');
  assert.deepEqual(counts([...loaded, row('d', 'cold')]), [225, 2, 7], 'without the rows of the count, never fewer than are shown');
  // Headers without counts (made from the options in the browser) count what is there.
  assert.deepEqual(groupRows({ groupProp: prop, rows: loaded }).visibleGroups.map((g) => g.count), [2, 1, 0]);
});

test('boardGroupProperty: the choice of the view, else the first status, else the first select', () => {
  const props = [{ id: 't', type: 'title' }, { id: 'sel', type: 'select' }, { id: 'st', type: 'status' }, { id: 'st2', type: 'status' }];
  assert.equal(boardGroupProperty(props, 'sel')?.id, 'sel');
  assert.equal(boardGroupProperty(props, 'gone')?.id, 'st');
  assert.equal(boardGroupProperty(props, undefined)?.id, 'st');
  assert.equal(boardGroupProperty(props.slice(0, 2), undefined)?.id, 'sel');
  assert.equal(boardGroupProperty(props.slice(0, 1), undefined), null);
});

test('a group that the server leaves out, because nothing it counted is in it, appears with the row that is made in it', () => {
  const stage = { id: 'p1', type: 'select', config: { options: [{ id: 'a', name: 'Alpha', color: 'blue' }, { id: 'b', name: 'Beta', color: 'red' }, { id: 'c', name: 'Gamma' }] } };
  const row = (id: string, value?: unknown) => ({ id, values: { p1: value } });
  const groups = [{ key: 'b', label: 'Beta', color: 'red', count: 5 }];
  const shown = (rows: ReturnType<typeof row>[]) =>
    groupRows({ groupProp: stage, rows, countedRows: [], groups, hideEmpty: true }).visibleGroups.map((g) => [g.label, g.count]);
  assert.deepEqual(shown([]), [['Beta', 5]]);
  assert.deepEqual(shown([row('1'), row('2', 'a'), row('3', 'b')]), [['Beta', 6], ['Alpha', 1], ['Uncategorized', 1]]);
  const members = [{ userId: 'ann', user: { name: 'Ann' } }, { userId: 'bob', user: { name: 'Bob' } }];
  const people = groupRows({ groupProp: { id: 'p1', type: 'person' }, rows: [], groups: [{ key: 'ann', label: 'Ann', count: 1 }], members });
  assert.deepEqual(people.visibleGroups.map((g) => g.label), ['Ann'], 'nobody gets an empty group');
});
