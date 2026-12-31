// Not written as JSX: the tests of the web app (node --test) can only load files without it.
import { createElement as h, useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent } from 'react';
import {
  MAX_COLOR_RULES,
  STORED_COLOR_NAMES,
  colorLabel,
  colorRuleOps,
  type ColorRule,
  type FilterOp,
} from '@jotbury/shared';
import type { DatabaseProperty, WorkspaceMemberItem } from '../api.ts';
import {
  addColorRule,
  changeColorRuleOp,
  changeColorRuleProperty,
  colorRuleProperties,
  moveColorRule,
  removeColorRule,
  updateColorRuleColor,
  updateColorRuleTarget,
  updateColorRuleValue,
} from './color-rules-panel.ts';
import { DragHandleIcon, PlusIcon, TrashIcon } from './icons.tsx';
import { Popover } from './popover.tsx';
import { FILTER_OP_LABELS, FilterValueControl, defaultValueForOp } from './ViewPopovers.tsx';

export function ColorRulesPopover({
  properties,
  members,
  rules,
  isTable,
  canEdit,
  onChange,
  onClose,
}: {
  properties: DatabaseProperty[];
  members: WorkspaceMemberItem[];
  rules: ColorRule[];
  isTable: boolean;
  canEdit: boolean;
  onChange: (next: ColorRule[]) => void;
  onClose: () => void;
}) {
  const usableProps = colorRuleProperties(properties);
  const [openSwatchIdx, setOpenSwatchIdx] = useState<number | null>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const handleRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function moveAndFocus(from: number, to: number) {
    onChange(moveColorRule(rules, from, to));
    setOpenSwatchIdx((cur) => {
      if (cur === null) return null;
      if (cur === from) return to;
      if (from < cur && cur <= to) return cur - 1;
      if (to <= cur && cur < from) return cur + 1;
      return cur;
    });
    requestAnimationFrame(() => {
      handleRefs.current[to]?.focus();
    });
  }

  return h(
    Popover,
    {
      onDismiss: onClose,
      placement: 'bottom-end',
      className: 'db-popover db-toolbar-popover db-color-popover',
      role: 'dialog',
      'aria-label': 'Conditional color',
    },
    h('div', { className: 'db-popover-head' },
      h('span', { className: 'db-popover-title' }, 'Conditional color')),
    rules.length === 0
      ? h('div', { className: 'db-color-empty' },
          h('p', { className: 'db-popover-empty' }, 'Color the rows that meet a condition.'),
          canEdit && usableProps.length > 0 && h('button', {
            type: 'button',
            className: 'db-btn-sm db-btn-primary',
            onClick: () => onChange(addColorRule(rules, properties, defaultValueForOp)),
          }, 'New color setting'))
      : h('div', { className: 'db-color-rule-list' },
          rules.map((rule, idx) => {
            const prop = usableProps.find((p) => p.id === rule.when.propertyId) ?? usableProps[0];
            if (!prop) return null;
            const ops = colorRuleOps(prop.type);
            const needsValue = rule.when.op !== 'is_empty' && rule.when.op !== 'is_not_empty';
            const showHandle = canEdit && rules.length > 1;
            const swatchOpen = openSwatchIdx === idx;
            const bgLabel = colorLabel(rule.color);

            return h(
              'div',
              {
                key: idx,
                className: `db-color-rule${dragOverIdx === idx && dragIdx !== idx ? ' is-drag-over' : ''}`,
                role: 'group',
                'aria-label': `Color setting ${idx + 1}`,
                onDragOver: (e: DragEvent) => {
                  if (!showHandle || dragIdx === null || dragIdx === idx) return;
                  e.preventDefault();
                  setDragOverIdx(idx);
                },
                onDragLeave: () => {
                  if (dragOverIdx === idx) setDragOverIdx(null);
                },
                onDrop: (e: DragEvent) => {
                  if (!showHandle || dragIdx === null) return;
                  e.preventDefault();
                  const from = dragIdx;
                  setDragIdx(null);
                  setDragOverIdx(null);
                  if (from !== idx) {
                    onChange(moveColorRule(rules, from, idx));
                    setOpenSwatchIdx(null);
                  }
                },
              },
              h('div', { className: 'db-color-rule-row' },
                showHandle && h('button', {
                  ref: (el: HTMLButtonElement | null): void => {
                    handleRefs.current[idx] = el;
                  },
                  type: 'button',
                  className: 'db-icon-btn db-color-drag-handle',
                  'aria-label': `Reorder color setting ${idx + 1}`,
                  draggable: true,
                  onDragStart: (e: DragEvent) => {
                    setDragIdx(idx);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', String(idx));
                  },
                  onDragEnd: () => {
                    setDragIdx(null);
                    setDragOverIdx(null);
                  },
                  onKeyDown: (e: KeyboardEvent) => {
                    if (e.key === 'ArrowUp' && idx > 0) {
                      e.preventDefault();
                      moveAndFocus(idx, idx - 1);
                    } else if (e.key === 'ArrowDown' && idx < rules.length - 1) {
                      e.preventDefault();
                      moveAndFocus(idx, idx + 1);
                    }
                  },
                }, h(DragHandleIcon, { size: 13 })),
                h('select', {
                  className: 'db-select-sm',
                  value: prop.id,
                  disabled: !canEdit,
                  'aria-label': 'Color property',
                  onChange: (e: ChangeEvent<HTMLSelectElement>) =>
                    onChange(
                      changeColorRuleProperty(rules, idx, e.target.value, properties, defaultValueForOp),
                    ),
                }, usableProps.map((p) => h('option', { key: p.id, value: p.id }, p.name))),
                h('select', {
                  className: 'db-select-sm',
                  value: rule.when.op,
                  disabled: !canEdit,
                  'aria-label': 'Color operator',
                  onChange: (e: ChangeEvent<HTMLSelectElement>) =>
                    onChange(
                      changeColorRuleOp(rules, idx, e.target.value as FilterOp, properties, defaultValueForOp),
                    ),
                }, ops.map((op) => h('option', { key: op, value: op }, FILTER_OP_LABELS[op]))),
                h('button', {
                  type: 'button',
                  className: 'db-icon-btn',
                  disabled: !canEdit,
                  'aria-label': 'Remove color setting',
                  onClick: () => {
                    setOpenSwatchIdx(null);
                    onChange(removeColorRule(rules, idx));
                  },
                }, h(TrashIcon, { size: 13 }))),
              needsValue && h('div', { className: 'db-color-rule-value' },
                h(FilterValueControl, {
                  property: prop,
                  op: rule.when.op,
                  value: rule.when.value,
                  members,
                  disabled: !canEdit,
                  onChange: (val) => onChange(updateColorRuleValue(rules, idx, val)),
                })),
              h('div', { className: 'db-color-rule-field' },
                h('span', { className: 'db-color-rule-label' }, 'Background'),
                h('button', {
                  type: 'button',
                  className: 'db-select-sm db-color-bg-btn',
                  disabled: !canEdit,
                  'aria-label': `Background color: ${bgLabel}`,
                  'aria-expanded': swatchOpen,
                  onClick: () => setOpenSwatchIdx(swatchOpen ? null : idx),
                },
                  h('span', { className: `db-color-swatch wc-bg-${rule.color}`, 'aria-hidden': 'true' }),
                  h('span', null, bgLabel))),
              swatchOpen && h('div', { className: 'db-color-swatch-row', role: 'group', 'aria-label': 'Background colors' },
                STORED_COLOR_NAMES.map((name) => h('button', {
                  key: name,
                  type: 'button',
                  className: `db-color-swatch wc-bg-${name}`,
                  'aria-label': colorLabel(name),
                  'aria-pressed': rule.color === name,
                  disabled: !canEdit,
                  onClick: () => {
                    onChange(updateColorRuleColor(rules, idx, name));
                    setOpenSwatchIdx(null);
                  },
                }))),
              isTable && h('div', { className: 'db-color-rule-field' },
                h('span', { className: 'db-color-rule-label' }, 'Apply to'),
                h('select', {
                  className: 'db-select-sm',
                  value: rule.target,
                  disabled: !canEdit,
                  'aria-label': 'Apply color to',
                  onChange: (e: ChangeEvent<HTMLSelectElement>) =>
                    onChange(
                      updateColorRuleTarget(rules, idx, e.target.value as ColorRule['target']),
                    ),
                },
                  h('option', { value: 'row' }, 'Entire row'),
                  h('option', { value: 'property' }, 'This property'))),
            );
          }),
          rules.length > 1 && h('p', { className: 'db-color-note' }, 'The highest setting that fits wins.')),
    canEdit && rules.length > 0 && rules.length < MAX_COLOR_RULES && usableProps.length > 0 && h('button', {
      type: 'button',
      className: 'db-popover-add',
      onClick: () => onChange(addColorRule(rules, properties, defaultValueForOp)),
    },
      h(PlusIcon, { size: 13 }),
      h('span', null, 'Add another')),
  );
}
