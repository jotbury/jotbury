import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MAX_COLOR_RULES, colorLabel, type ColorRule } from '@jotbury/shared';
import type { DatabaseProperty } from '../src/api.ts';
import { page, show, type FakeNode, type FakeSelect } from './react-page.ts';

// Fake requestAnimationFrame so keyboard reorder focus updates can be verified.
const rafQueue: Array<FrameRequestCallback> = [];
Object.assign(globalThis, {
  requestAnimationFrame: (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  },
});
function flushRaf() {
  const pending = rafQueue.splice(0, rafQueue.length);
  for (const cb of pending) cb(0);
}

// These three modules are written as JSX, which Node does not load.
registerHooks({
  load: (url, context, next) => {
    if (url.endsWith('/src/databases/icons.tsx')) {
      return {
        format: 'module',
        source: `
          export const DragHandleIcon = () => null;
          export const PlusIcon = () => null;
          export const TrashIcon = () => null;
        `,
        shortCircuit: true,
      };
    }
    if (url.endsWith('/src/databases/popover.tsx')) {
      return {
        format: 'module',
        source: `
          import { createElement as h } from 'react';
          export function Popover({ className, role, 'aria-label': ariaLabel, children }) {
            return h('div', { className, role, 'aria-label': ariaLabel }, children);
          }
        `,
        shortCircuit: true,
      };
    }
    if (url.endsWith('/src/databases/ViewPopovers.tsx')) {
      return {
        format: 'module',
        source: `
          import { createElement as h } from 'react';
          export const FILTER_OP_LABELS = new Proxy({}, { get: (_, k) => String(k) });
          export const defaultValueForOp = (_prop, op) => (op === 'is_empty' || op === 'is_not_empty' ? undefined : 0);
          export function FilterValueControl({ disabled, onChange }) {
            return h('button', { type: 'button', 'aria-label': 'Value', disabled, onClick: () => onChange(7) });
          }
        `,
        shortCircuit: true,
      };
    }
    return next(url, context);
  },
});

const { ColorRulesPopover } = await import('../src/databases/ColorRulesPopover.ts');

const props: DatabaseProperty[] = [
  { id: 'p-rollup', name: 'Rollup', type: 'rollup', position: 0, config: {} },
  { id: 'p-title', name: 'Title', type: 'title', position: 1, config: {} },
  { id: 'p-num', name: 'Score', type: 'number', position: 2, config: {} },
] as DatabaseProperty[];

const onlyUnusable: DatabaseProperty[] = [
  { id: 'p-rollup', name: 'Rollup', type: 'rollup', position: 0, config: {} },
] as DatabaseProperty[];

const rule = (
  propertyId: string,
  op: ColorRule['when']['op'],
  color: ColorRule['color'],
  target: ColorRule['target'] = 'row',
  value: ColorRule['when']['value'] = 0,
): ColorRule => ({
  when: op === 'is_empty' || op === 'is_not_empty' ? { propertyId, op } : { propertyId, op, value },
  color,
  target,
});

function walk(root: FakeNode, predicate: (node: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes) walk(child, predicate, out);
  return out;
}

function findByAriaLabel(root: FakeNode, label: string): FakeNode | undefined {
  return walk(root, (n) => n.attributes.get('aria-label') === label)[0];
}

function findAllByAriaLabel(root: FakeNode, label: string): FakeNode[] {
  return walk(root, (n) => n.attributes.get('aria-label') === label);
}

function findByClass(root: FakeNode, className: string): FakeNode[] {
  return walk(root, (n) => (n.attributes.get('class') ?? '').split(/\s+/).includes(className));
}

function makeDataTransfer() {
  const data = new Map<string, string>();
  return {
    effectAllowed: '',
    setData: (type: string, value: string) => {
      data.set(type, value);
    },
    getData: (type: string) => data.get(type) ?? '',
  };
}

async function open(opts: {
  properties?: DatabaseProperty[];
  rules?: ColorRule[];
  isTable?: boolean;
  canEdit?: boolean;
} = {}) {
  const changes: ColorRule[][] = [];
  const el = createElement(ColorRulesPopover, {
    properties: opts.properties ?? props,
    members: [],
    rules: opts.rules ?? [],
    isTable: opts.isTable ?? true,
    canEdit: opts.canEdit ?? true,
    onChange: (next: ColorRule[]) => changes.push(next),
    onClose: () => {},
  });
  const { input, does, away } = await show(el);
  const root = () => input();
  const selectValue = (node: FakeNode, val: string) => {
    (node as FakeSelect).value = val;
    return does('change', {}, node);
  };
  return {
    root,
    changes,
    click: (at: FakeNode) => does('click', {}, at),
    selectValue,
    keyDown: (at: FakeNode, key: string) => does('keydown', { key }, at),
    drag: (type: string, at: FakeNode, more: object = {}) => does(type, more, at),
    away,
  };
}

test('no rules: shows hint and "New color setting" adds the first; hidden when read-only or no usable property', async () => {
  const html = renderToStaticMarkup(
    createElement(ColorRulesPopover, {
      properties: props,
      members: [],
      rules: [],
      isTable: true,
      canEdit: true,
      onChange: () => {},
      onClose: () => {},
    }),
  );
  assert.match(html, /Color the rows that meet a condition\./);
  assert.match(html, /New color setting/);

  const editable = await open({ rules: [] });
  const addBtn = findByClass(editable.root(), 'db-btn-primary')[0];
  assert.equal(addBtn !== undefined, true);
  await editable.click(addBtn!);
  assert.equal(editable.changes.length, 1);
  assert.equal(editable.changes[0]![0]!.when.propertyId, 'p-title');
  assert.equal(editable.changes[0]![0]!.color, 'blue');
  assert.equal(editable.changes[0]![0]!.target, 'row');
  await editable.away();

  const readOnly = await open({ rules: [], canEdit: false });
  assert.equal(findByClass(readOnly.root(), 'db-btn-primary').length, 0);
  await readOnly.away();

  const unusable = await open({ properties: onlyUnusable, rules: [] });
  assert.equal(findByClass(unusable.root(), 'db-btn-primary').length, 0);
  await unusable.away();
});

test('a rule without any usable property shows nothing; missing property falls back to first usable', async () => {
  const none = await open({
    properties: onlyUnusable,
    rules: [rule('p-rollup', 'eq', 'blue')],
  });
  assert.equal(findByAriaLabel(none.root(), 'Color setting 1') !== undefined, false);
  await none.away();

  const fallback = await open({
    properties: props,
    rules: [rule('p-deleted', 'eq', 'blue')],
  });
  const propSelect = findByAriaLabel(fallback.root(), 'Color property') as FakeSelect;
  assert.equal(propSelect !== undefined, true);
  assert.equal(propSelect.value, 'p-title');
  await fallback.away();
});

test('changing property, operator, value, color, target, and removing', async () => {
  const initial = [rule('p-title', 'eq', 'blue', 'row', 0)];
  const view = await open({ rules: initial });

  const propSelect = findByAriaLabel(view.root(), 'Color property')!;
  await view.selectValue(propSelect, 'p-num');
  assert.equal(view.changes[0]![0]!.when.propertyId, 'p-num');

  const opSelect = findByAriaLabel(view.root(), 'Color operator')!;
  await view.selectValue(opSelect, 'is_empty');
  assert.equal(view.changes[1]![0]!.when.op, 'is_empty');

  const valueBtn = findByAriaLabel(view.root(), 'Value')!;
  await view.click(valueBtn);
  assert.equal(view.changes[2]![0]!.when.value, 7);

  // Open swatches, click button again to close
  const bgBtn = findByAriaLabel(view.root(), `Background color: ${colorLabel('blue')}`)!;
  assert.equal(bgBtn.attributes.get('aria-expanded'), 'false');
  await view.click(bgBtn);
  assert.equal(bgBtn.attributes.get('aria-expanded'), 'true');
  assert.equal(findByAriaLabel(view.root(), 'Background colors') !== undefined, true);

  await view.click(bgBtn);
  assert.equal(bgBtn.attributes.get('aria-expanded'), 'false');
  assert.equal(findByAriaLabel(view.root(), 'Background colors') !== undefined, false);

  // Open swatches again and choose a color -> calls onChange and closes swatches
  await view.click(bgBtn);
  const redSwatch = findByAriaLabel(view.root(), colorLabel('red'))!;
  assert.equal(redSwatch.attributes.get('aria-pressed'), 'false');
  const blueSwatch = findByAriaLabel(view.root(), colorLabel('blue'))!;
  assert.equal(blueSwatch.attributes.get('aria-pressed'), 'true');
  await view.click(redSwatch);
  assert.equal(view.changes[3]![0]!.color, 'red');
  assert.equal(findByAriaLabel(view.root(), 'Background colors') !== undefined, false);

  const targetSelect = findByAriaLabel(view.root(), 'Apply color to')!;
  await view.selectValue(targetSelect, 'property');
  assert.equal(view.changes[4]![0]!.target, 'property');

  const removeBtn = findByAriaLabel(view.root(), 'Remove color setting')!;
  await view.click(removeBtn);
  assert.equal(view.changes[5]!.length, 0);

  await view.away();
});

test('isTable false hides Apply to; is_empty hides Value; canEdit false disables controls and hides handles and Add another', async () => {
  const nonTable = await open({
    isTable: false,
    rules: [rule('p-title', 'is_empty', 'blue')],
  });
  assert.equal(findByAriaLabel(nonTable.root(), 'Apply color to') !== undefined, false);
  assert.equal(findByAriaLabel(nonTable.root(), 'Value') !== undefined, false);
  await nonTable.away();

  const readOnly = await open({
    canEdit: false,
    rules: [rule('p-title', 'eq', 'blue'), rule('p-num', 'eq', 'red')],
  });
  assert.equal(findByAriaLabel(readOnly.root(), 'Reorder color setting 1') !== undefined, false);
  assert.equal(findByAriaLabel(readOnly.root(), 'Reorder color setting 2') !== undefined, false);
  assert.equal(findByClass(readOnly.root(), 'db-popover-add').length, 0);
  assert.equal(findAllByAriaLabel(readOnly.root(), 'Color property')[0]!.attributes.has('disabled'), true);
  assert.equal(findAllByAriaLabel(readOnly.root(), 'Color operator')[0]!.attributes.has('disabled'), true);
  assert.equal(findAllByAriaLabel(readOnly.root(), 'Remove color setting')[0]!.attributes.has('disabled'), true);
  assert.equal(findAllByAriaLabel(readOnly.root(), 'Value')[0]!.attributes.has('disabled'), true);
  assert.equal(findByAriaLabel(readOnly.root(), `Background color: ${colorLabel('blue')}`)!.attributes.has('disabled'), true);
  assert.equal(findAllByAriaLabel(readOnly.root(), 'Apply color to')[0]!.attributes.has('disabled'), true);
  await readOnly.away();
});

test('one rule has no handle and no note; two or more show handles and winning note', async () => {
  const oneHtml = renderToStaticMarkup(
    createElement(ColorRulesPopover, {
      properties: props,
      members: [],
      rules: [rule('p-title', 'eq', 'blue')],
      isTable: true,
      canEdit: true,
      onChange: () => {},
      onClose: () => {},
    }),
  );
  assert.doesNotMatch(oneHtml, /The highest setting that fits wins\./);
  assert.doesNotMatch(oneHtml, /Reorder color setting/);

  const twoHtml = renderToStaticMarkup(
    createElement(ColorRulesPopover, {
      properties: props,
      members: [],
      rules: [rule('p-title', 'eq', 'blue'), rule('p-num', 'eq', 'red')],
      isTable: true,
      canEdit: true,
      onChange: () => {},
      onClose: () => {},
    }),
  );
  assert.match(twoHtml, /The highest setting that fits wins\./);
  assert.match(twoHtml, /Reorder color setting 1/);
  assert.match(twoHtml, /Reorder color setting 2/);
});

test('arrow keys move rules and follow focus; boundary and other keys do nothing; open swatches follow their rule', async () => {
  const r0 = rule('p-title', 'eq', 'blue');
  const r1 = rule('p-num', 'eq', 'red');
  const r2 = rule('p-title', 'eq', 'green');
  const view = await open({ rules: [r0, r1, r2] });

  const h0 = findByAriaLabel(view.root(), 'Reorder color setting 1')!;
  const h2 = findByAriaLabel(view.root(), 'Reorder color setting 3')!;

  // Boundary & unrelated keys do nothing
  await view.keyDown(h0, 'ArrowUp');
  await view.keyDown(h2, 'ArrowDown');
  await view.keyDown(h0, 'Enter');
  assert.equal(view.changes.length, 0);

  // Move down with no swatch open (cur === null)
  await view.keyDown(h0, 'ArrowDown');
  assert.equal(view.changes.length, 1);
  assert.equal(view.changes[0]![0]!.color, 'red');
  assert.equal(view.changes[0]![1]!.color, 'blue');
  await act(async () => flushRaf());
  assert.equal(page.activeElement?.attributes.get('aria-label'), 'Reorder color setting 2');
  assert.equal(findByAriaLabel(view.root(), 'Background colors') !== undefined, false);

  // Open swatch on index 0
  await view.click(findByAriaLabel(view.root(), `Background color: ${colorLabel('blue')}`)!);
  assert.equal(findByAriaLabel(view.root(), 'Color setting 1')!.childNodes.some((c) => c.attributes.get('aria-label') === 'Background colors'), true);

  // Case: cur === from (0 -> 1) -> follows to 1
  await view.keyDown(h0, 'ArrowDown');
  assert.equal(findByAriaLabel(view.root(), 'Color setting 2')!.childNodes.some((c) => c.attributes.get('aria-label') === 'Background colors'), true);

  // Now open is 1. Move 0 -> 1 (from < cur && cur <= to) -> cur becomes 0
  await view.keyDown(findByAriaLabel(view.root(), 'Reorder color setting 1')!, 'ArrowDown');
  assert.equal(findByAriaLabel(view.root(), 'Color setting 1')!.childNodes.some((c) => c.attributes.get('aria-label') === 'Background colors'), true);

  // Now open is 0. Move 2 -> 1 (cur outside [1, 2]) -> stays 0
  await view.keyDown(findByAriaLabel(view.root(), 'Reorder color setting 3')!, 'ArrowUp');
  assert.equal(findByAriaLabel(view.root(), 'Color setting 1')!.childNodes.some((c) => c.attributes.get('aria-label') === 'Background colors'), true);

  // Move 0 -> 1 so open is 1, then move 1 -> 0 (cur === from)
  await view.keyDown(findByAriaLabel(view.root(), 'Reorder color setting 1')!, 'ArrowDown');
  assert.equal(findByAriaLabel(view.root(), 'Color setting 2')!.childNodes.some((c) => c.attributes.get('aria-label') === 'Background colors'), true);

  // Now open is 1. Move 2 -> 1 (to <= cur && cur < from) -> cur becomes 2
  await view.keyDown(findByAriaLabel(view.root(), 'Reorder color setting 3')!, 'ArrowUp');
  assert.equal(findByAriaLabel(view.root(), 'Color setting 3')!.childNodes.some((c) => c.attributes.get('aria-label') === 'Background colors'), true);
  await act(async () => flushRaf());
  assert.equal(page.activeElement?.attributes.get('aria-label'), 'Reorder color setting 2');

  await view.away();
});

test('drag and drop reorders rules, marks drag-over, ignores invalid drags/drops, and dragend clears', async () => {
  const r0 = rule('p-title', 'eq', 'blue');
  const r1 = rule('p-num', 'eq', 'red');
  const r2 = rule('p-title', 'eq', 'green');
  const view = await open({ rules: [r0, r1, r2] });

  const row0 = () => findByAriaLabel(view.root(), 'Color setting 1')!;
  const row1 = () => findByAriaLabel(view.root(), 'Color setting 2')!;
  const row2 = () => findByAriaLabel(view.root(), 'Color setting 3')!;
  const handle0 = () => findByAriaLabel(view.root(), 'Reorder color setting 1')!;
  const hasDragOver = (node: FakeNode) => (node.attributes.get('class') ?? '').split(/\s+/).includes('is-drag-over');

  // Without an active drag, dragover and drop do nothing
  await view.drag('dragover', row1());
  assert.equal(hasDragOver(row1()), false);
  await view.drag('drop', row1());
  assert.equal(view.changes.length, 0);

  // Start dragging row 0
  const dt = makeDataTransfer();
  await view.drag('dragstart', handle0(), { dataTransfer: dt });
  assert.equal(dt.effectAllowed, 'move');
  assert.equal(dt.getData('text/plain'), '0');

  // Dragover on itself does nothing
  await view.drag('dragover', row0());
  assert.equal(hasDragOver(row0()), false);

  // Dragover on row 1 marks it
  await view.drag('dragover', row1());
  assert.equal(hasDragOver(row1()), true);

  // Dragleave on row 2 leaves row 1's mark alone
  await view.drag('dragleave', row2());
  assert.equal(hasDragOver(row1()), true);

  // Dragleave on row 1 clears it
  await view.drag('dragleave', row1());
  assert.equal(hasDragOver(row1()), false);

  // Drop on itself does not call onChange, clears drag state
  await view.drag('drop', row0());
  assert.equal(view.changes.length, 0);

  // Drag row 0 and end drag -> clears drag state
  await view.drag('dragstart', handle0(), { dataTransfer: makeDataTransfer() });
  await view.drag('dragover', row2());
  assert.equal(hasDragOver(row2()), true);
  await view.drag('dragend', handle0());
  assert.equal(hasDragOver(row2()), false);

  // Drag row 0 and drop on row 2 -> moves rule
  await view.drag('dragstart', handle0(), { dataTransfer: makeDataTransfer() });
  await view.drag('drop', row2());
  assert.equal(view.changes.length, 1);
  assert.equal(view.changes[0]![0]!.color, 'red');
  assert.equal(view.changes[0]![1]!.color, 'green');
  assert.equal(view.changes[0]![2]!.color, 'blue');

  await view.away();
});

test('"Add another" adds a rule and is hidden at MAX_COLOR_RULES', async () => {
  const one = await open({ rules: [rule('p-title', 'eq', 'blue')] });
  const addBtn = findByClass(one.root(), 'db-popover-add')[0];
  assert.equal(addBtn !== undefined, true);
  await one.click(addBtn!);
  assert.equal(one.changes.length, 1);
  assert.equal(one.changes[0]!.length, 2);
  await one.away();

  const fullRules = Array.from({ length: MAX_COLOR_RULES }, () => rule('p-title', 'eq', 'blue'));
  const full = await open({ rules: fullRules });
  assert.equal(findByClass(full.root(), 'db-popover-add').length, 0);
  await full.away();
});
