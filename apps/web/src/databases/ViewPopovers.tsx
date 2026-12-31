import { useEffect, useRef, useState } from 'react';
import {
  ALLOWED_OPS_BY_TYPE,
  GROUPABLE_PROPERTY_TYPES,
  MAX_SORT_FIELDS,
  ME_TOKEN_PROPERTY_TYPES,
  TODAY_TOKEN_PROPERTY_TYPES,
  UNSORTABLE_PROPERTY_TYPES,
  isMeToken,
  isTodayToken,
  type FilterOp,
  type GroupSortMode,
  type SortItem,
  type ViewConfig,
  type ViewFilterLeaf,
  type ViewFilterNode,
  type ViewFilterValue,
  type ViewGroupBy,
} from '@jotbury/shared';
import type { DatabaseProperty, WorkspaceMemberItem } from '../api.ts';
import { CloseIcon, MoreIcon, PlusIcon, PropertyTypeIcon, TrashIcon } from './icons.tsx';
import {
  MAX_CHILDREN,
  addGroup,
  addRule,
  canAddGroup,
  canAddRule,
  countRules,
  duplicateAt,
  fromAst,
  removeAt,
  setConnector,
  toAst,
  ungroup,
  updateRule,
  type Connector,
  type Group,
  type Path,
} from '@jotbury/shared/filter-tree';
import { Popover } from './popover.tsx';
import {
  FILTER_OP_LABELS,
  getOrderedProperties,
  getSelectOptions,
  getStatusOptions,
  todayIso,
} from './utils.ts';

export { FILTER_OP_LABELS };

function formulaResultType(prop: DatabaseProperty): string | null {
  const cfg = (prop.config ?? {}) as { resultType?: unknown };
  return typeof cfg.resultType === 'string' ? cfg.resultType : null;
}

export function defaultValueForOp(prop: DatabaseProperty, op: FilterOp): ViewFilterValue | undefined {
  if (op === 'is_empty' || op === 'is_not_empty') return undefined;
  if (prop.type === 'checkbox') return true;
  if (prop.type === 'number' || prop.type === 'autonumber') return 0;
  if (prop.type === 'formula') {
    const rt = formulaResultType(prop);
    if (rt === 'number') return 0;
    if (rt === 'boolean') return true;
    if (rt === 'date') return { $today: true };
    return '';
  }
  if (prop.type === 'date' || prop.type === 'created_time' || prop.type === 'last_edited_time') {
    return { $today: true };
  }
  if (prop.type === 'person') {
    return [{ $me: true }];
  }
  if (prop.type === 'created_by' || prop.type === 'last_edited_by') {
    return op === 'in' ? [{ $me: true }] : { $me: true };
  }
  if (prop.type === 'select' || prop.type === 'status') {
    const opts = prop.type === 'status' ? getStatusOptions(prop) : getSelectOptions(prop);
    const firstId = opts[0]?.id ?? '';
    return op === 'in' ? (firstId ? [firstId] : []) : firstId;
  }
  if (prop.type === 'multi_select') {
    const firstId = getSelectOptions(prop)[0]?.id;
    return firstId ? [firstId] : [];
  }
  if (op === 'has_any' || op === 'has_none' || op === 'in') return [];
  return '';
}

const RELATIVE_DATE_OPTIONS: readonly { key: string; label: string; offsetDays: number }[] = [
  { key: 'today', label: 'Today', offsetDays: 0 },
  { key: 'yesterday', label: 'Yesterday', offsetDays: -1 },
  { key: 'tomorrow', label: 'Tomorrow', offsetDays: 1 },
  { key: 'minus_7', label: '7 days ago', offsetDays: -7 },
  { key: 'plus_7', label: '7 days from now', offsetDays: 7 },
  { key: 'minus_30', label: '30 days ago', offsetDays: -30 },
  { key: 'plus_30', label: '30 days from now', offsetDays: 30 },
];

type DateRangeKey = 'past_7' | 'next_7' | 'past_30' | 'next_30';

const DATE_RANGE_PRESETS: readonly {
  key: DateRangeKey;
  label: string;
  startOffset: number | null;
  endOffset: number | null;
}[] = [
  { key: 'past_7', label: 'Past 7 days', startOffset: -7, endOffset: null },
  { key: 'next_7', label: 'Next 7 days', startOffset: null, endOffset: 7 },
  { key: 'past_30', label: 'Past 30 days', startOffset: -30, endOffset: null },
  { key: 'next_30', label: 'Next 30 days', startOffset: null, endOffset: 30 },
];

function todayTokenWithOffset(offsetDays: number | null): ViewFilterValue {
  return offsetDays === null || offsetDays === 0 ? { $today: true } : { $today: true, offsetDays };
}

function menuKey(kind: 'rule' | 'group', path: Path): string {
  return `${kind}:${path.join('.')}`;
}

export function FilterPopover({
  properties,
  members,
  filter,
  canEdit,
  onChange,
  onClose,
}: {
  properties: DatabaseProperty[];
  members: WorkspaceMemberItem[];
  filter: ViewFilterNode | null | undefined;
  canEdit: boolean;
  onChange: (next: ViewFilterNode | null) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);

  useEffect(() => {
    if (!openMenuKey) return;
    const onPointer = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('.db-filter-menu-wrap')) {
        setOpenMenuKey(null);
      }
    };
    window.addEventListener('mousedown', onPointer);
    return () => window.removeEventListener('mousedown', onPointer);
  }, [openMenuKey]);

  const filterableProps = properties.filter((p) => ALLOWED_OPS_BY_TYPE[p.type].length > 0);
  const firstDateProp = filterableProps.find((p) => TODAY_TOKEN_PROPERTY_TYPES.has(p.type));
  const root = fromAst(filter);
  const totalRules = countRules(root);

  function applyTree(next: Group) {
    onChange(toAst(next));
  }

  function makeDefaultRule(): ViewFilterLeaf | null {
    const firstProp = filterableProps[0];
    if (!firstProp) return null;
    const op = ALLOWED_OPS_BY_TYPE[firstProp.type][0];
    const value = defaultValueForOp(firstProp, op);
    return {
      propertyId: firstProp.id,
      op,
      ...(value !== undefined ? { value } : {}),
    };
  }

  function handleAddRule(groupPath: Path) {
    const leaf = makeDefaultRule();
    if (!leaf) return;
    applyTree(addRule(root, groupPath, leaf));
  }

  function handleAddGroup(groupPath: Path) {
    const leaf = makeDefaultRule();
    if (!leaf) return;
    applyTree(addGroup(root, groupPath, 'and', leaf));
  }

  function handleAddDateRange(groupPath: Path, key: DateRangeKey, currentChildCount: number) {
    if (!firstDateProp) return;
    const preset = DATE_RANGE_PRESETS.find((p) => p.key === key);
    if (!preset) return;
    const firstRule: ViewFilterLeaf = {
      propertyId: firstDateProp.id,
      op: 'on_or_after',
      value: todayTokenWithOffset(preset.startOffset),
    };
    const secondRule: ViewFilterLeaf = {
      propertyId: firstDateProp.id,
      op: 'on_or_before',
      value: todayTokenWithOffset(preset.endOffset),
    };
    const withGroup = addGroup(root, groupPath, 'and', firstRule);
    if (withGroup === root) return;
    const newGroupPath = [...groupPath, currentChildCount];
    applyTree(addRule(withGroup, newGroupPath, secondRule));
  }

  const addButtons = canEdit && filterableProps.length > 0 && (
    <>
      <button
        type="button"
        className="db-popover-add"
        disabled={!canAddRule(root, [])}
        onClick={() => handleAddRule([])}
      >
        <PlusIcon size={13} />
        <span>Add rule</span>
      </button>
      <button
        type="button"
        className="db-popover-add"
        disabled={!canAddGroup(root, [])}
        onClick={() => handleAddGroup([])}
      >
        <PlusIcon size={13} />
        <span>Add group</span>
      </button>
      {firstDateProp && (
        <select
          className="db-select-sm"
          value=""
          disabled={!canAddGroup(root, [])}
          aria-label="Add date range"
          onChange={(e) => {
            const val = e.target.value as DateRangeKey | '';
            if (val) handleAddDateRange([], val, root.children.length);
          }}
        >
          <option value="">Date range</option>
          {DATE_RANGE_PRESETS.map((p) => (
            <option key={p.key} value={p.key}>
              {p.label}
            </option>
          ))}
        </select>
      )}
    </>
  );

  return (
    <Popover ref={ref} onDismiss={onClose} placement="bottom-end" className="db-popover db-toolbar-popover db-filter-popover" role="dialog" aria-label="Filter rows">
      <div className="db-popover-head">
        <span className="db-popover-title">Filter</span>
      </div>

      {totalRules === 0 ? (
        <div className="db-popover-empty">No filters applied.</div>
      ) : (
        <FilterGroupChildren
          root={root}
          group={root}
          groupPath={[]}
          properties={properties}
          filterableProps={filterableProps}
          firstDateProp={firstDateProp}
          members={members}
          canEdit={canEdit}
          openMenuKey={openMenuKey}
          setOpenMenuKey={setOpenMenuKey}
          onApply={applyTree}
          onAddRule={handleAddRule}
          onAddGroup={handleAddGroup}
          onAddDateRange={handleAddDateRange}
        />
      )}

      {(addButtons || (totalRules > 0 && canEdit)) && (
        <div className="db-filter-footer">
          <div className="db-filter-group-actions">{addButtons}</div>
          {totalRules > 0 && canEdit && (
            <button type="button" className="db-link-btn" onClick={() => onChange(null)}>
              Clear all
            </button>
          )}
        </div>
      )}
    </Popover>
  );
}

function FilterGroupChildren({
  root,
  group,
  groupPath,
  properties,
  filterableProps,
  firstDateProp,
  members,
  canEdit,
  openMenuKey,
  setOpenMenuKey,
  onApply,
  onAddRule,
  onAddGroup,
  onAddDateRange,
}: {
  root: Group;
  group: Group;
  groupPath: Path;
  properties: DatabaseProperty[];
  filterableProps: DatabaseProperty[];
  firstDateProp: DatabaseProperty | undefined;
  members: WorkspaceMemberItem[];
  canEdit: boolean;
  openMenuKey: string | null;
  setOpenMenuKey: (key: string | null) => void;
  onApply: (next: Group) => void;
  onAddRule: (groupPath: Path) => void;
  onAddGroup: (groupPath: Path) => void;
  onAddDateRange: (groupPath: Path, key: DateRangeKey, currentChildCount: number) => void;
}) {
  return (
    <div className="db-filter-list">
      {group.children.map((item, idx) => {
        const itemPath: Path = [...groupPath, idx];
        if (item.kind === 'rule') {
          const prop = properties.find((p) => p.id === item.rule.propertyId) ?? filterableProps[0];
          if (!prop) return null;
          const ops = ALLOWED_OPS_BY_TYPE[prop.type];
          const needsValue = item.rule.op !== 'is_empty' && item.rule.op !== 'is_not_empty';
          const key = menuKey('rule', itemPath);
          const isMenuOpen = openMenuKey === key;

          return (
            <div key={`${item.rule.propertyId}-${itemPath.join('.')}`} className="db-filter-row">
              {idx === 0 ? (
                <span className="db-filter-prefix">Where</span>
              ) : (
                <select
                  className="db-select-sm db-filter-comb"
                  value={group.connector}
                  disabled={!canEdit}
                  aria-label="Filter combinator"
                  onChange={(e) => onApply(setConnector(root, groupPath, e.target.value as Connector))}
                >
                  <option value="and">And</option>
                  <option value="or">Or</option>
                </select>
              )}

              <select
                className="db-select-sm"
                value={prop.id}
                disabled={!canEdit}
                aria-label="Filter property"
                onChange={(e) => {
                  const nextProp = filterableProps.find((p) => p.id === e.target.value);
                  if (!nextProp) return;
                  const nextOp = ALLOWED_OPS_BY_TYPE[nextProp.type][0];
                  const nextVal = defaultValueForOp(nextProp, nextOp);
                  onApply(
                    updateRule(root, itemPath, {
                      propertyId: nextProp.id,
                      op: nextOp,
                      value: nextVal,
                    }),
                  );
                }}
              >
                {filterableProps.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>

              <select
                className="db-select-sm"
                value={item.rule.op}
                disabled={!canEdit}
                aria-label="Filter operator"
                onChange={(e) => {
                  const nextOp = e.target.value as FilterOp;
                  const nextVal = defaultValueForOp(prop, nextOp);
                  onApply(updateRule(root, itemPath, { op: nextOp, value: nextVal }));
                }}
              >
                {ops.map((op) => (
                  <option key={op} value={op}>
                    {FILTER_OP_LABELS[op]}
                  </option>
                ))}
              </select>

              {needsValue && (
                <FilterValueControl
                  property={prop}
                  op={item.rule.op}
                  value={item.rule.value}
                  members={members}
                  disabled={!canEdit}
                  onChange={(v) => onApply(updateRule(root, itemPath, { value: v }))}
                />
              )}

              {canEdit && (
                <>
                  <button
                    type="button"
                    className="db-icon-btn"
                    aria-label="Remove filter"
                    onClick={() => onApply(removeAt(root, itemPath))}
                  >
                    <TrashIcon size={13} />
                  </button>
                  <div className="db-filter-menu-wrap">
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label="Rule options"
                      aria-haspopup="menu"
                      aria-expanded={isMenuOpen}
                      onClick={() => setOpenMenuKey(isMenuOpen ? null : key)}
                    >
                      <MoreIcon size={13} />
                    </button>
                    {isMenuOpen && (
                      <div className="db-filter-menu" role="menu">
                        <button
                          type="button"
                          role="menuitem"
                          className="db-menu-item"
                          disabled={!canAddRule(root, groupPath)}
                          onClick={() => {
                            setOpenMenuKey(null);
                            onApply(duplicateAt(root, itemPath));
                          }}
                        >
                          Duplicate
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="db-menu-item db-menu-danger"
                          onClick={() => {
                            setOpenMenuKey(null);
                            onApply(removeAt(root, itemPath));
                          }}
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          );
        }

        const nestedGroup = item.group;
        const gKey = menuKey('group', itemPath);
        const isGroupMenuOpen = openMenuKey === gKey;
        const canUngroup = group.children.length - 1 + nestedGroup.children.length <= MAX_CHILDREN;

        return (
          <div key={`group-${itemPath.join('.')}`} className="db-filter-group">
            <div className="db-filter-group-head">
              <select
                className="db-select-sm db-filter-comb"
                value={nestedGroup.connector}
                disabled={!canEdit}
                aria-label="Filter combinator"
                onChange={(e) => onApply(setConnector(root, itemPath, e.target.value as Connector))}
              >
                <option value="and">And</option>
                <option value="or">Or</option>
              </select>

              {canEdit && (
                <div className="db-filter-menu-wrap">
                  <button
                    type="button"
                    className="db-icon-btn"
                    aria-label="Group options"
                    aria-haspopup="menu"
                    aria-expanded={isGroupMenuOpen}
                    onClick={() => setOpenMenuKey(isGroupMenuOpen ? null : gKey)}
                  >
                    <MoreIcon size={13} />
                  </button>
                  {isGroupMenuOpen && (
                    <div className="db-filter-menu" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        className="db-menu-item"
                        disabled={!canUngroup}
                        onClick={() => {
                          setOpenMenuKey(null);
                          onApply(ungroup(root, itemPath));
                        }}
                      >
                        Ungroup
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="db-menu-item"
                        disabled={!canAddRule(root, groupPath)}
                        onClick={() => {
                          setOpenMenuKey(null);
                          onApply(duplicateAt(root, itemPath));
                        }}
                      >
                        Duplicate
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="db-menu-item db-menu-danger"
                        onClick={() => {
                          setOpenMenuKey(null);
                          onApply(removeAt(root, itemPath));
                        }}
                      >
                        Delete group
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            <FilterGroupChildren
              root={root}
              group={nestedGroup}
              groupPath={itemPath}
              properties={properties}
              filterableProps={filterableProps}
              firstDateProp={firstDateProp}
              members={members}
              canEdit={canEdit}
              openMenuKey={openMenuKey}
              setOpenMenuKey={setOpenMenuKey}
              onApply={onApply}
              onAddRule={onAddRule}
              onAddGroup={onAddGroup}
              onAddDateRange={onAddDateRange}
            />

            {canEdit && filterableProps.length > 0 && (
              <div className="db-filter-group-actions">
                <button
                  type="button"
                  className="db-popover-add"
                  disabled={!canAddRule(root, itemPath)}
                  onClick={() => onAddRule(itemPath)}
                >
                  <PlusIcon size={13} />
                  <span>Add rule</span>
                </button>
                <button
                  type="button"
                  className="db-popover-add"
                  disabled={!canAddGroup(root, itemPath)}
                  onClick={() => onAddGroup(itemPath)}
                >
                  <PlusIcon size={13} />
                  <span>Add group</span>
                </button>
                {firstDateProp && (
                  <select
                    className="db-select-sm"
                    value=""
                    disabled={!canAddGroup(root, itemPath)}
                    aria-label="Add date range"
                    onChange={(e) => {
                      const val = e.target.value as DateRangeKey | '';
                      if (val) onAddDateRange(itemPath, val, nestedGroup.children.length);
                    }}
                  >
                    <option value="">Date range</option>
                    {DATE_RANGE_PRESETS.map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function DateFilterValueControl({
  value,
  disabled,
  onChange,
}: {
  value: ViewFilterValue | undefined;
  disabled: boolean;
  onChange: (val: ViewFilterValue) => void;
}) {
  const usingToday = isTodayToken(value);
  const offset = usingToday ? (value.offsetDays ?? 0) : null;
  const matchedOption =
    offset !== null ? RELATIVE_DATE_OPTIONS.find((opt) => opt.offsetDays === offset) : undefined;
  const selectValue = matchedOption ? matchedOption.key : 'exact';
  const dateStr = typeof value === 'string' ? value.slice(0, 10) : todayIso();

  return (
    <div className="db-filter-date-val">
      <select
        className="db-select-sm"
        value={selectValue}
        disabled={disabled}
        aria-label="Date mode"
        onChange={(e) => {
          const opt = RELATIVE_DATE_OPTIONS.find((o) => o.key === e.target.value);
          if (opt) {
            onChange(opt.offsetDays === 0 ? { $today: true } : { $today: true, offsetDays: opt.offsetDays });
          } else {
            onChange(todayIso());
          }
        }}
      >
        {RELATIVE_DATE_OPTIONS.map((opt) => (
          <option key={opt.key} value={opt.key}>
            {opt.label}
          </option>
        ))}
        <option value="exact">Exact date</option>
      </select>
      {selectValue === 'exact' && (
        <input
          type="date"
          className="db-input-sm"
          value={dateStr}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

export function FilterValueControl({
  property,
  op,
  value,
  members,
  disabled,
  onChange,
}: {
  property: DatabaseProperty;
  op: FilterOp;
  value: ViewFilterValue | undefined;
  members: WorkspaceMemberItem[];
  disabled: boolean;
  onChange: (val: ViewFilterValue) => void;
}) {
  if (property.type === 'checkbox') {
    return (
      <select
        className="db-select-sm"
        value={value === false ? 'false' : 'true'}
        disabled={disabled}
        aria-label="Checkbox filter value"
        onChange={(e) => onChange(e.target.value === 'true')}
      >
        <option value="true">Checked</option>
        <option value="false">Unchecked</option>
      </select>
    );
  }

  if (property.type === 'select' || property.type === 'status' || property.type === 'multi_select') {
    const options =
      property.type === 'status' ? getStatusOptions(property) : getSelectOptions(property);
    const isArrayOp = op === 'in' || op === 'has_any' || op === 'has_none';
    const currentId = isArrayOp
      ? Array.isArray(value) && typeof value[0] === 'string'
        ? value[0]
        : ''
      : typeof value === 'string'
        ? value
        : '';

    return (
      <select
        className="db-select-sm"
        value={currentId}
        disabled={disabled}
        aria-label="Option filter value"
        onChange={(e) => {
          const nextId = e.target.value;
          onChange(isArrayOp ? (nextId ? [nextId] : []) : nextId);
        }}
      >
        <option value="">Choose option…</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    );
  }

  if (ME_TOKEN_PROPERTY_TYPES.has(property.type)) {
    const isArrayOp = property.type === 'person' || op === 'in' || op === 'has_any' || op === 'has_none';
    const current = isArrayOp
      ? Array.isArray(value)
        ? isMeToken(value[0])
          ? '__me__'
          : typeof value[0] === 'string'
            ? value[0]
            : ''
        : isMeToken(value)
          ? '__me__'
          : ''
      : isMeToken(value)
        ? '__me__'
        : typeof value === 'string'
          ? value
          : '';

    return (
      <select
        className="db-select-sm"
        value={current}
        disabled={disabled}
        aria-label="Person filter value"
        onChange={(e) => {
          const v = e.target.value;
          if (v === '__me__') {
            onChange(isArrayOp ? [{ $me: true }] : { $me: true });
          } else {
            onChange(isArrayOp ? (v ? [v] : []) : v);
          }
        }}
      >
        <option value="__me__">Me</option>
        {members.map((m) => (
          <option key={m.userId} value={m.userId}>
            {m.user.name}
          </option>
        ))}
      </select>
    );
  }

  if (TODAY_TOKEN_PROPERTY_TYPES.has(property.type)) {
    return <DateFilterValueControl value={value} disabled={disabled} onChange={onChange} />;
  }

  if (property.type === 'number' || property.type === 'autonumber') {
    return (
      <input
        type="number"
        step="any"
        className="db-input-sm"
        value={typeof value === 'number' ? String(value) : ''}
        disabled={disabled}
        placeholder="Number"
        onChange={(e) => {
          const n = Number(e.target.value);
          if (Number.isFinite(n)) onChange(n);
        }}
      />
    );
  }

  if (property.type === 'formula') {
    const rt = formulaResultType(property);
    if (rt === 'number') {
      return (
        <input
          type="number"
          step="any"
          className="db-input-sm"
          value={typeof value === 'number' ? String(value) : ''}
          disabled={disabled}
          placeholder="Number"
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n)) onChange(n);
          }}
        />
      );
    }
    if (rt === 'boolean') {
      return (
        <select
          className="db-select-sm"
          value={value === false ? 'false' : 'true'}
          disabled={disabled}
          aria-label="Formula (boolean) filter value"
          onChange={(e) => onChange(e.target.value === 'true')}
        >
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    }
    if (rt === 'date') {
      return <DateFilterValueControl value={value} disabled={disabled} onChange={onChange} />;
    }
    // string / list / unknown: text input (contains/eq on the stored string)
    return (
      <input
        type="text"
        className="db-input-sm"
        value={typeof value === 'string' ? value : ''}
        disabled={disabled}
        placeholder="Value…"
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  return (
    <input
      type="text"
      className="db-input-sm"
      value={typeof value === 'string' ? value : ''}
      disabled={disabled}
      placeholder="Value…"
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export function SortPopover({
  properties,
  sorts,
  canEdit,
  onChange,
  onClose,
}: {
  properties: DatabaseProperty[];
  sorts: SortItem[];
  canEdit: boolean;
  onChange: (next: SortItem[]) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  const sortableProps = properties.filter(
    (p) =>
      !UNSORTABLE_PROPERTY_TYPES.has(p.type) &&
      !(p.type === 'formula' && formulaResultType(p) === 'list'),
  );

  function addSort() {
    if (sorts.length >= MAX_SORT_FIELDS) return;
    const used = new Set(sorts.map((s) => s.propertyId));
    const candidate = sortableProps.find((p) => !used.has(p.id)) ?? sortableProps[0];
    if (!candidate) return;
    onChange([...sorts, { propertyId: candidate.id, direction: 'asc' }]);
  }

  return (
    <Popover ref={ref} onDismiss={onClose} placement="bottom-end" className="db-popover db-toolbar-popover" role="dialog" aria-label="Sort rows">
      <div className="db-popover-head">
        <span className="db-popover-title">Sort</span>
        {sorts.length > 0 && canEdit && (
          <button type="button" className="db-link-btn" onClick={() => onChange([])}>
            Clear all
          </button>
        )}
      </div>

      {sorts.length === 0 ? (
        <div className="db-popover-empty">Manual row order.</div>
      ) : (
        <div className="db-sort-list">
          {sorts.map((s, idx) => (
            <div key={`${s.propertyId}-${idx}`} className="db-sort-row">
              <select
                className="db-select-sm"
                value={s.propertyId}
                disabled={!canEdit}
                aria-label="Sort property"
                onChange={(e) =>
                  onChange(
                    sorts.map((item, i) =>
                      i === idx ? { ...item, propertyId: e.target.value } : item,
                    ),
                  )
                }
              >
                {sortableProps.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <select
                className="db-select-sm"
                value={s.direction}
                disabled={!canEdit}
                aria-label="Sort direction"
                onChange={(e) =>
                  onChange(
                    sorts.map((item, i) =>
                      i === idx
                        ? { ...item, direction: e.target.value as 'asc' | 'desc' }
                        : item,
                    ),
                  )
                }
              >
                <option value="asc">Ascending</option>
                <option value="desc">Descending</option>
              </select>
              {canEdit && (
                <button
                  type="button"
                  className="db-icon-btn"
                  aria-label="Remove sort"
                  onClick={() => onChange(sorts.filter((_, i) => i !== idx))}
                >
                  <TrashIcon size={13} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {canEdit && sorts.length < MAX_SORT_FIELDS && sortableProps.length > 0 && (
        <button type="button" className="db-popover-add" onClick={addSort}>
          <PlusIcon size={13} />
          <span>Add sort</span>
        </button>
      )}
    </Popover>
  );
}

export function GroupPopover({
  properties,
  groupBy,
  requireGroup,
  canEdit,
  onChange,
  onClose,
}: {
  properties: DatabaseProperty[];
  groupBy: ViewGroupBy | null | undefined;
  requireGroup: boolean;
  canEdit: boolean;
  onChange: (next: ViewGroupBy | null) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  const groupableProps = properties.filter((p) => GROUPABLE_PROPERTY_TYPES.has(p.type));

  return (
    <Popover ref={ref} onDismiss={onClose} placement="bottom-end" className="db-popover db-toolbar-popover" role="dialog" aria-label="Group rows">
      <div className="db-popover-head">
        <span className="db-popover-title">Group by</span>
        {groupBy && !requireGroup && canEdit && (
          <button type="button" className="db-link-btn" onClick={() => onChange(null)}>
            None
          </button>
        )}
      </div>

      {groupableProps.length === 0 ? (
        <div className="db-popover-empty">
          Add a select, status, person, or checkbox property to group rows.
        </div>
      ) : (
        <div className="db-group-controls">
          <label className="db-field-label">
            <span>Property</span>
            <select
              className="db-select-sm"
              value={groupBy?.propertyId ?? ''}
              disabled={!canEdit}
              onChange={(e) => {
                const pid = e.target.value;
                if (!pid) {
                  if (!requireGroup) onChange(null);
                  return;
                }
                onChange({
                  propertyId: pid,
                  hideEmpty: groupBy?.hideEmpty ?? false,
                  sortGroups: groupBy?.sortGroups ?? 'manual',
                });
              }}
            >
              {!requireGroup && <option value="">None</option>}
              {groupableProps.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          {groupBy && (
            <>
              <label className="db-field-label">
                <span>Sort groups</span>
                <select
                  className="db-select-sm"
                  value={groupBy.sortGroups ?? 'manual'}
                  disabled={!canEdit}
                  onChange={(e) =>
                    onChange({
                      ...groupBy,
                      sortGroups: e.target.value as GroupSortMode,
                    })
                  }
                >
                  <option value="manual">Manual</option>
                  <option value="asc">Alphabetical</option>
                  <option value="desc">Reverse alphabetical</option>
                </select>
              </label>

              <label className="db-checkbox-label">
                <input
                  type="checkbox"
                  checked={groupBy.hideEmpty === true}
                  disabled={!canEdit}
                  onChange={(e) =>
                    onChange({
                      ...groupBy,
                      hideEmpty: e.target.checked,
                    })
                  }
                />
                <span>Hide empty groups</span>
              </label>
            </>
          )}
        </div>
      )}
    </Popover>
  );
}

export function PropertiesPopover({
  properties,
  viewConfig,
  isBoard,
  canEdit,
  onChangeVisible,
  onClose,
}: {
  properties: DatabaseProperty[];
  viewConfig: ViewConfig;
  isBoard: boolean;
  canEdit: boolean;
  onChangeVisible: (nextIds: string[]) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');

  const ordered = getOrderedProperties(properties, viewConfig);
  const activeIds = isBoard
    ? viewConfig.board?.cardProperties ??
      ordered.filter((p) => p.type !== 'title').slice(0, 3).map((p) => p.id)
    : viewConfig.visibleProperties && viewConfig.visibleProperties.length > 0
      ? viewConfig.visibleProperties
      : ordered.map((p) => p.id);
  const activeSet = new Set(activeIds);

  const filtered = ordered.filter(
    (p) =>
      (!isBoard || p.type !== 'title') &&
      p.name.toLowerCase().includes(query.trim().toLowerCase()),
  );

  function toggleProp(prop: DatabaseProperty) {
    if (!canEdit) return;
    if (!isBoard && prop.type === 'title') return;
    const next = activeSet.has(prop.id)
      ? activeIds.filter((id) => id !== prop.id)
      : [...activeIds, prop.id];
    onChangeVisible(next);
  }

  return (
    <Popover ref={ref} onDismiss={onClose} placement="bottom-end" className="db-popover db-toolbar-popover" role="dialog" aria-label="Property visibility">
      <div className="db-popover-head">
        <span className="db-popover-title">
          {isBoard ? 'Card properties' : 'Shown properties'}
        </span>
        <button type="button" className="db-icon-btn" aria-label="Close" onClick={onClose}>
          <CloseIcon size={13} />
        </button>
      </div>
      <input
        type="text"
        className="db-popover-search"
        placeholder="Search properties…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="db-popover-list">
        {filtered.map((prop) => {
          const isTitleLocked = !isBoard && prop.type === 'title';
          const shown = isTitleLocked || activeSet.has(prop.id);
          return (
            <label key={prop.id} className={`db-prop-vis-row ${isTitleLocked ? 'locked' : ''}`}>
              <input
                type="checkbox"
                checked={shown}
                disabled={!canEdit || isTitleLocked}
                onChange={() => toggleProp(prop)}
              />
              <PropertyTypeIcon type={prop.type} size={13} className="db-prop-icon" />
              <span className="db-prop-vis-name">{prop.name}</span>
            </label>
          );
        })}
      </div>
    </Popover>
  );
}
