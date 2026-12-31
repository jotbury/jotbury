import { useEffect, useMemo, useRef, useState } from 'react';
import {
  MAX_FILES_ITEMS,
  MAX_ROW_SEARCH_LENGTH,
  SELECT_COLORS,
  STATUS_GROUPS,
  isComputedPropertyType,
  rollupMissesProperty,
  type DateConfig,
  type DateValue,
  type FileRefValue,
  type RelationConfig,
  type RollupConfig,
  type SelectColor,
  type SelectOption,
  type StatusGroup,
  type StatusOption,
} from '@jotbury/shared';
import {
  api,
  downloadStoredFile,
  uploadFileWithProgress,
  type DatabaseProperty,
  type DatabaseRow,
  type WorkspaceMemberItem,
} from '../api.ts';
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  ExternalLinkIcon,
  PlusIcon,
  TrashIcon,
} from './icons.tsx';
import {
  buildMonthGrid,
  monthOfIso,
  monthTitle,
  shiftMonth,
  weekdayLabels,
} from '@jotbury/shared';
import { isLinkableEmail, parseDateInput } from '@jotbury/shared';
import { useSaveBeforeLeaving } from '../leaving.ts';
import { Popover } from './popover.tsx';
import {
  SELECT_COLOR_LABELS,
  STATUS_GROUP_LABELS,
  combineDateAndTimeIso,
  SEARCH_PAUSE_MS,
  findOption,
  formatDateRange,
  formatDateShort,
  formatNumberValue,
  formatRollupValue,
  formatTimestamp,
  getSelectOptions,
  getStatusOptions,
  isDateValue,
  isSafeLinkUrl,
  memberInitials,
  toIsoDatePart,
  toLocalTimePart,
  todayIso,
} from './utils.ts';

export { isComputedPropertyType };

function parseFileRefs(value: unknown): FileRefValue[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is FileRefValue =>
      Boolean(item) &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      typeof (item as FileRefValue).fileId === 'string' &&
      typeof (item as FileRefValue).name === 'string',
  );
}

export type CellEditorProps = {
  property: DatabaseProperty;
  rowId?: string;
  value: unknown;
  canEdit: boolean;
  editing: boolean;
  initialText?: string | null;
  onStartEdit: () => void;
  onStopEdit: () => void;
  onCommit: (nextValue: unknown) => Promise<void> | void;
  /**
   * Stores what is typed so far when the person leaves in the middle of it; the field stays as it is. Not called with an
   * empty value, nor with one that is not whole yet. Without it, such text is dropped.
   */
  onLeave?: (nextValue: unknown) => Promise<void>;
  onUpdateProperty?: (
    propId: string,
    patch: { name?: string; config?: Record<string, unknown> },
  ) => Promise<void>;
  members: WorkspaceMemberItem[];
  relationRowTitles: ReadonlyMap<string, string>;
  /** Told the title of a row picked in a relation, by row id, so that its chip can show it. */
  onLinkTitles?: (titles: Record<string, string>) => void;
  onOpenRow?: () => void;
  compact?: boolean;
};

export function OptionPill({
  name,
  color,
  onRemove,
}: {
  name: string;
  color: SelectColor | string;
  onRemove?: () => void;
}) {
  const safeColor = SELECT_COLORS.includes(color as SelectColor) ? color : 'default';
  return (
    <span className={`db-pill db-pill-${safeColor}`}>
      <span className="db-pill-text">{name}</span>
      {onRemove && (
        <button
          type="button"
          className="db-pill-remove"
          aria-label={`Remove ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          <CloseIcon size={10} />
        </button>
      )}
    </span>
  );
}

export function CellDisplay({
  property,
  value,
  members,
  relationRowTitles,
  compact = false,
  onRemoveFile,
}: {
  property: DatabaseProperty;
  value: unknown;
  members: WorkspaceMemberItem[];
  relationRowTitles: ReadonlyMap<string, string>;
  compact?: boolean;
  onRemoveFile?: (fileId: string) => void;
}) {
  const membersById = useMemo(
    () => new Map(members.map((m) => [m.userId, m])),
    [members],
  );

  switch (property.type) {
    case 'title': {
      const text = typeof value === 'string' ? value : '';
      return (
        <span className={`db-cell-title ${text ? '' : 'db-cell-empty'}`}>
          {text || 'Untitled'}
        </span>
      );
    }
    case 'text': {
      const text = typeof value === 'string' ? value : '';
      return <span className="db-cell-text">{text}</span>;
    }
    case 'number': {
      const formatted = formatNumberValue(value, property.config);
      return <span className="db-cell-number">{formatted}</span>;
    }
    case 'select':
    case 'status': {
      const opt = findOption(property, value);
      if (!opt) return null;
      return <OptionPill name={opt.name} color={opt.color} />;
    }
    case 'multi_select': {
      const ids = Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
      if (ids.length === 0) return null;
      return (
        <span className="db-pills-row">
          {ids.map((id) => {
            const opt = findOption(property, id);
            return opt ? <OptionPill key={id} name={opt.name} color={opt.color} /> : null;
          })}
        </span>
      );
    }
    case 'date': {
      if (!isDateValue(value)) return null;
      const includeTime = Boolean((property.config as Partial<DateConfig> | undefined)?.includeTime);
      return <span className="db-cell-date">{formatDateRange(value, includeTime)}</span>;
    }
    case 'person': {
      const ids = Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
      if (ids.length === 0) return null;
      return (
        <span className="db-person-list">
          {ids.map((uid) => {
            const member = membersById.get(uid);
            const name = member?.user.name ?? 'Member';
            return (
              <span key={uid} className="db-person-chip">
                <span className="db-avatar" aria-hidden="true">
                  {memberInitials(name)}
                </span>
                {!compact && <span className="db-person-name">{name}</span>}
              </span>
            );
          })}
        </span>
      );
    }
    case 'checkbox': {
      const checked = value === true;
      return (
        <span className={`db-checkbox-display ${checked ? 'checked' : ''}`} aria-hidden="true">
          {checked && <CheckIcon size={11} />}
        </span>
      );
    }
    case 'url': {
      const raw = typeof value === 'string' ? value : '';
      if (!raw) return null;
      if (isSafeLinkUrl(raw)) {
        return (
          <a
            className="db-cell-link"
            href={raw}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
          >
            <span>{raw.replace(/^https?:\/\//, '')}</span>
            <ExternalLinkIcon size={11} />
          </a>
        );
      }
      return <span className="db-cell-text">{raw}</span>;
    }
    case 'email': {
      const raw = typeof value === 'string' ? value : '';
      if (!raw) return null;
      if (!isLinkableEmail(raw)) return <span className="db-cell-text">{raw}</span>;
      return (
        <a
          className="db-cell-link"
          href={`mailto:${raw}`}
          onClick={(e) => e.stopPropagation()}
        >
          {raw}
        </a>
      );
    }
    case 'phone': {
      const raw = typeof value === 'string' ? value : '';
      if (!raw) return null;
      return (
        <a
          className="db-cell-link"
          href={`tel:${raw.replace(/[^+\d]/g, '')}`}
          onClick={(e) => e.stopPropagation()}
        >
          {raw}
        </a>
      );
    }
    case 'relation': {
      const ids = Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
      if (ids.length === 0) return null;
      return (
        <span className="db-relation-list">
          {ids.map((id) => (
            <span key={id} className="db-relation-chip">
              {relationRowTitles.get(id) || 'Untitled'}
            </span>
          ))}
        </span>
      );
    }
    case 'files': {
      const items = parseFileRefs(value);
      if (items.length === 0) return null;
      return (
        <span className="db-files-list">
          {items.map((f) => (
            <span key={f.fileId} className="db-file-chip">
              <button
                type="button"
                className="db-file-chip-btn"
                title={`Download ${f.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void downloadStoredFile(f.fileId, f.name);
                }}
              >
                {f.name}
              </button>
              {onRemoveFile && (
                <button
                  type="button"
                  className="db-pill-remove"
                  aria-label={`Remove ${f.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveFile(f.fileId);
                  }}
                >
                  <CloseIcon size={10} />
                </button>
              )}
            </span>
          ))}
        </span>
      );
    }
    case 'rollup': {
      const cfg = (property.config ?? {}) as Partial<RollupConfig>;
      if (rollupMissesProperty(cfg)) return <span className="db-cell-error">Property missing</span>;
      const formatted = formatRollupValue(value, cfg);
      if (
        (cfg.fn === 'percent_done' || cfg.fn === 'percent_checked') &&
        typeof value === 'number'
      ) {
        const pct = Math.max(0, Math.min(100, Math.round(value * 100)));
        return (
          <span className="db-rollup-progress">
            <span className="db-progress-track" aria-hidden="true">
              <span className="db-progress-fill" style={{ width: `${pct}%` }} />
            </span>
            <span className="db-rollup-pct">{pct}%</span>
          </span>
        );
      }
      return <span className="db-cell-readonly">{formatted}</span>;
    }
    case 'formula': {
      if (value === null || value === undefined) return null;
      if (
        typeof value === 'object' &&
        !Array.isArray(value) &&
        typeof (value as { error?: unknown }).error === 'string'
      ) {
        return <span className="db-cell-error">Error: {(value as { error: string }).error}</span>;
      }
      if (Array.isArray(value)) {
        const items = value.map((v) => (typeof v === 'string' ? v : String(v))).join(', ');
        return <span className="db-cell-text">{items}</span>;
      }
      if (typeof value === 'number') {
        return (
          <span className="db-cell-readonly">
            {Number.isInteger(value) ? String(value) : value.toFixed(2)}
          </span>
        );
      }
      if (typeof value === 'boolean') {
        return <span className="db-cell-readonly">{value ? 'true' : 'false'}</span>;
      }
      if (typeof value === 'string') {
        const cfg = (property.config ?? {}) as { resultType?: unknown };
        if (cfg.resultType === 'date') {
          return <span className="db-cell-date">{formatDateShort(value)}</span>;
        }
        return <span className="db-cell-text">{value}</span>;
      }
      return null;
    }
    case 'autonumber': {
      const n = typeof value === 'number' ? value : null;
      if (n === null) return null;
      const cfg = (property.config ?? {}) as { prefix?: unknown };
      const prefix = typeof cfg.prefix === 'string' ? cfg.prefix : '';
      return <span className="db-cell-readonly">{`${prefix}${n}`}</span>;
    }
    case 'created_time':
    case 'last_edited_time':
      return <span className="db-cell-readonly">{formatTimestamp(value)}</span>;
    case 'created_by':
    case 'last_edited_by': {
      const uid = typeof value === 'string' ? value : null;
      if (!uid) return null;
      const member = membersById.get(uid);
      const name = member?.user.name ?? 'Member';
      return (
        <span className="db-person-chip">
          <span className="db-avatar" aria-hidden="true">
            {memberInitials(name)}
          </span>
          <span className="db-person-name">{name}</span>
        </span>
      );
    }
  }
}

export function CellEditor({
  property,
  rowId,
  value,
  canEdit,
  editing,
  initialText = null,
  onStartEdit,
  onStopEdit,
  onCommit,
  onLeave,
  onUpdateProperty,
  members,
  relationRowTitles,
  onLinkTitles,
  onOpenRow,
  compact = false,
}: CellEditorProps) {
  const isReadOnly = !canEdit || isComputedPropertyType(property.type);

  if (property.type === 'files') {
    return (
      <FilesCell
        property={property}
        rowId={rowId}
        files={parseFileRefs(value)}
        canEdit={!isReadOnly}
        editing={editing}
        onStartEdit={onStartEdit}
        onStopEdit={onStopEdit}
        onCommit={onCommit}
        members={members}
        relationRowTitles={relationRowTitles}
        compact={compact}
      />
    );
  }

  if (property.type === 'checkbox') {
    const checked = value === true;
    return (
      <div className="db-cell-inner db-cell-checkbox-wrap">
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          aria-label={property.name}
          disabled={isReadOnly}
          className={`db-checkbox-btn ${checked ? 'checked' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            if (!isReadOnly) void onCommit(!checked);
          }}
        >
          {checked && <CheckIcon size={11} />}
        </button>
      </div>
    );
  }

  if (isReadOnly || !editing) {
    return (
      <div
        className={`db-cell-inner ${isReadOnly ? 'is-readonly' : 'is-editable'}`}
        onClick={() => {
          if (!isReadOnly) onStartEdit();
        }}
      >
        <CellDisplay
          property={property}
          value={value}
          members={members}
          relationRowTitles={relationRowTitles}
          compact={compact}
        />
        {property.type === 'title' && onOpenRow && (
          <button
            type="button"
            className="db-row-open-btn"
            onClick={(e) => {
              e.stopPropagation();
              onOpenRow();
            }}
          >
            Open
          </button>
        )}
      </div>
    );
  }

  switch (property.type) {
    case 'title':
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return (
        <InlineTextInput
          property={property}
          initialValue={typeof value === 'string' ? value : ''}
          initialText={initialText}
          onCommit={async (next) => {
            await onCommit(next);
            onStopEdit();
          }}
          onLeave={onLeave}
          onCancel={onStopEdit}
        />
      );
    case 'number':
      return (
        <InlineNumberInput
          initialValue={typeof value === 'number' ? value : null}
          initialText={initialText}
          onCommit={async (next) => {
            await onCommit(next);
            onStopEdit();
          }}
          onLeave={onLeave}
          onCancel={onStopEdit}
        />
      );
    case 'select':
    case 'multi_select':
    case 'status':
      return (
        <SelectPickerPopover
          property={property}
          value={value}
          onCommit={onCommit}
          onUpdateProperty={onUpdateProperty}
          onClose={onStopEdit}
        />
      );
    case 'date':
      return (
        <DatePickerPopover
          property={property}
          value={isDateValue(value) ? value : null}
          onCommit={onCommit}
          onLeave={onLeave}
          onUpdateProperty={onUpdateProperty}
          onClose={onStopEdit}
        />
      );
    case 'person':
      return (
        <PersonPickerPopover
          members={members}
          selectedIds={Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []}
          onCommit={onCommit}
          onClose={onStopEdit}
        />
      );
    case 'relation':
      return (
        <RelationPickerPopover
          property={property}
          selectedIds={Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []}
          onCommit={onCommit}
          onLinkTitles={onLinkTitles}
          onClose={onStopEdit}
        />
      );
    default:
      return (
        <div className="db-cell-inner is-readonly">
          <CellDisplay
            property={property}
            value={value}
            members={members}
            relationRowTitles={relationRowTitles}
            compact={compact}
          />
        </div>
      );
  }
}

/**
 * `unsaved`: what a field holds that is not stored, as the value to store; undefined when there is nothing. A value is sent
 * once this way: one that could not be saved, of which the person has been told, waits for a change, Enter or a click
 * elsewhere, so that it does not go over what somebody else may have stored since.
 */
function useCellSavedOnLeaving<T>(unsaved: () => T | undefined, onLeave?: (value: T) => Promise<void>) {
  const last = useRef<string | undefined>(undefined);
  useSaveBeforeLeaving(() => {
    const value = unsaved();
    const key = JSON.stringify(value);
    if (value === undefined || key === last.current) return;
    last.current = key;
    void onLeave?.(value);
  });
}

function InlineTextInput({
  property,
  initialValue,
  initialText = null,
  onCommit,
  onLeave,
  onCancel,
}: {
  property: DatabaseProperty;
  initialValue: string;
  initialText?: string | null;
  onCommit: (next: string | null) => Promise<void>;
  onLeave?: (next: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(
    initialText !== null && initialText !== undefined ? initialText : initialValue,
  );
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Typed, and neither saved nor given up yet. The field also loses the focus when Escape or Enter closes it.
  const typed = useRef(initialText !== null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (initialText !== null && initialText !== undefined) {
      try {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      } catch {
        // Some input types (e.g. email) do not support setSelectionRange
      }
    } else {
      el.select();
    }
  }, []);

  useCellSavedOnLeaving(() => {
    const text = draft.trim();
    return typed.current && text && text !== initialValue ? text : undefined;
  }, onLeave);

  async function save() {
    if (!typed.current) {
      onCancel();
      return;
    }
    typed.current = false;
    const trimmed = draft.trim();
    if (property.type === 'title') {
      if (draft !== initialValue) {
        await onCommit(draft);
      } else {
        onCancel();
      }
      return;
    }
    if (trimmed === '') {
      if (initialValue !== '') {
        await onCommit(null);
      } else {
        onCancel();
      }
      return;
    }
    if (trimmed !== initialValue) {
      await onCommit(trimmed);
    } else {
      onCancel();
    }
  }

  return (
    <div className="db-inline-edit-wrap">
      <input
        ref={inputRef}
        type="text"
        className="db-inline-input"
        value={draft}
        aria-label={property.name}
        onChange={(e) => {
          typed.current = true;
          setDraft(e.target.value);
          setError(null);
        }}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void save();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            typed.current = false;
            onCancel();
          }
        }}
      />
      {error && (
        <div className="db-inline-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/** What a number may begin with and is none yet. A number field takes it when it is typed, but not as its value. */
const NUMBER_START = /^[-.]$/;

function InlineNumberInput({
  initialValue,
  initialText = null,
  onCommit,
  onLeave,
  onCancel,
}: {
  initialValue: number | null;
  initialText?: string | null;
  onCommit: (next: number | null) => Promise<void>;
  onLeave?: (next: number) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(
    initialText !== null && initialText !== undefined
      ? initialText
      : initialValue !== null
        ? String(initialValue)
        : '',
  );
  const inputRef = useRef<HTMLInputElement>(null);
  // Typed, and neither saved nor given up yet. The field also loses the focus when Escape or Enter closes it.
  const typed = useRef(Boolean(initialText?.trim())); // a space opens the cell and is no part of a number
  const dropped = useRef(''); // the first key, if the browser did not let it be typed: it is put before the next ones

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (initialText !== null && initialText !== undefined) {
      if (NUMBER_START.test(initialText) && !document.execCommand('insertText', false, initialText)) dropped.current = initialText;
      try {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      } catch {
        // Number inputs do not support setSelectionRange in all browsers
      }
    } else {
      el.select();
    }
  }, []);

  useCellSavedOnLeaving(() => {
    const number = Number(draft);
    return typed.current && draft && !Number.isNaN(number) && number !== initialValue ? number : undefined;
  }, onLeave);

  async function save() {
    if (!typed.current) {
      onCancel();
      return;
    }
    typed.current = false;
    const trimmed = draft.trim();
    if (inputRef.current?.validity.badInput) {
      onCancel(); // "-" or "1e": no number yet, which the browser reports as an empty field
      return;
    }
    if (trimmed === '') {
      if (initialValue !== null) await onCommit(null);
      else onCancel();
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      onCancel();
      return;
    }
    if (parsed !== initialValue) await onCommit(parsed);
    else onCancel();
  }

  return (
    <div className="db-inline-edit-wrap">
      <input
        ref={inputRef}
        type="number"
        step="any"
        className="db-inline-input db-inline-number"
        value={NUMBER_START.test(draft) ? '' : draft}
        onChange={(e) => {
          typed.current = true;
          const whole = dropped.current + e.target.value;
          dropped.current = '';
          setDraft(Number.isNaN(Number(whole)) ? e.target.value : whole);
        }}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void save();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            typed.current = false;
            onCancel();
          }
        }}
      />
    </div>
  );
}

function SelectPickerPopover({
  property,
  value,
  onCommit,
  onUpdateProperty,
  onClose,
}: {
  property: DatabaseProperty;
  value: unknown;
  onCommit: (nextValue: unknown) => Promise<void> | void;
  onUpdateProperty?: (
    propId: string,
    patch: { name?: string; config?: Record<string, unknown> },
  ) => Promise<void>;
  onClose: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);

  const isMulti = property.type === 'multi_select';
  const isStatus = property.type === 'status';
  const options = isStatus ? getStatusOptions(property) : getSelectOptions(property);
  const selectedIds = isMulti
    ? Array.isArray(value)
      ? value.filter((x): x is string => typeof x === 'string')
      : []
    : typeof value === 'string'
      ? [value]
      : [];

  const [query, setQuery] = useState('');
  const [editingOptId, setEditingOptId] = useState<string | null>(null);
  const [optNameDraft, setOptNameDraft] = useState('');
  const [newStatusGroup, setNewStatusGroup] = useState<StatusGroup>('not_started');

  const filtered = options.filter((o) =>
    o.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const exactMatch = options.some(
    (o) => o.name.toLowerCase() === query.trim().toLowerCase(),
  );

  async function toggleOption(optId: string) {
    if (isMulti) {
      const next = selectedIds.includes(optId)
        ? selectedIds.filter((id) => id !== optId)
        : [...selectedIds, optId];
      await onCommit(next);
    } else {
      await onCommit(selectedIds[0] === optId ? null : optId);
      onClose();
    }
  }

  async function createOption(name: string) {
    if (!onUpdateProperty) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    const id = crypto.randomUUID();
    const color: SelectColor = SELECT_COLORS[(options.length + 1) % SELECT_COLORS.length] ?? 'blue';
    if (isStatus) {
      const nextOpts: StatusOption[] = [
        ...getStatusOptions(property),
        { id, name: trimmed, color, group: newStatusGroup },
      ];
      await onUpdateProperty(property.id, { config: { options: nextOpts } });
    } else {
      const nextOpts: SelectOption[] = [
        ...getSelectOptions(property),
        { id, name: trimmed, color },
      ];
      await onUpdateProperty(property.id, { config: { options: nextOpts } });
    }
    setQuery('');
    if (isMulti) {
      await onCommit([...selectedIds, id]);
    } else {
      await onCommit(id);
      onClose();
    }
  }

  async function updateOptionColor(optId: string, color: SelectColor) {
    if (!onUpdateProperty) return;
    if (isStatus) {
      const nextOpts = getStatusOptions(property).map((o) =>
        o.id === optId ? { ...o, color } : o,
      );
      await onUpdateProperty(property.id, { config: { options: nextOpts } });
    } else {
      const nextOpts = getSelectOptions(property).map((o) =>
        o.id === optId ? { ...o, color } : o,
      );
      await onUpdateProperty(property.id, { config: { options: nextOpts } });
    }
  }

  async function renameOption(optId: string, nextName: string) {
    if (!onUpdateProperty) return;
    const trimmed = nextName.trim();
    if (!trimmed) return;
    if (isStatus) {
      const nextOpts = getStatusOptions(property).map((o) =>
        o.id === optId ? { ...o, name: trimmed } : o,
      );
      await onUpdateProperty(property.id, { config: { options: nextOpts } });
    } else {
      const nextOpts = getSelectOptions(property).map((o) =>
        o.id === optId ? { ...o, name: trimmed } : o,
      );
      await onUpdateProperty(property.id, { config: { options: nextOpts } });
    }
    setEditingOptId(null);
  }

  async function removeOption(optId: string) {
    if (!onUpdateProperty) return;
    if (isStatus) {
      const nextOpts = getStatusOptions(property).filter((o) => o.id !== optId);
      await onUpdateProperty(property.id, { config: { options: nextOpts } });
    } else {
      const nextOpts = getSelectOptions(property).filter((o) => o.id !== optId);
      await onUpdateProperty(property.id, { config: { options: nextOpts } });
    }
    setEditingOptId(null);
  }

  return (
    <Popover ref={wrapRef} onDismiss={onClose} placement="bottom-start" className="db-popover db-select-popover" role="dialog" aria-label={`Edit ${property.name}`}>
      <input
        type="text"
        className="db-popover-search"
        placeholder={onUpdateProperty ? 'Search or create option…' : 'Search options…'}
        value={query}
        autoFocus
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && query.trim() && !exactMatch && onUpdateProperty) {
            e.preventDefault();
            void createOption(query);
          }
        }}
      />
      <div className="db-popover-list">
        {filtered.map((opt) => {
          const isSelected = selectedIds.includes(opt.id);
          const isEditingThis = editingOptId === opt.id;
          return (
            <div key={opt.id} className="db-select-opt-row">
              {isEditingThis ? (
                <div className="db-opt-editor">
                  <input
                    type="text"
                    className="db-opt-rename-input"
                    value={optNameDraft}
                    autoFocus
                    onChange={(e) => setOptNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void renameOption(opt.id, optNameDraft);
                      } else if (e.key === 'Escape') {
                        setEditingOptId(null);
                      }
                    }}
                  />
                  <div className="db-color-swatches" role="radiogroup" aria-label="Option color">
                    {SELECT_COLORS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={`db-swatch db-pill-${c} ${opt.color === c ? 'active' : ''}`}
                        title={SELECT_COLOR_LABELS[c]}
                        aria-label={SELECT_COLOR_LABELS[c]}
                        onClick={() => void updateOptionColor(opt.id, c)}
                      />
                    ))}
                  </div>
                  <div className="db-opt-editor-actions">
                    <button
                      type="button"
                      className="db-btn-sm"
                      onClick={() => void renameOption(opt.id, optNameDraft)}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      className="db-btn-sm db-btn-danger"
                      onClick={() => void removeOption(opt.id)}
                    >
                      <TrashIcon size={12} />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className={`db-popover-option ${isSelected ? 'selected' : ''}`}
                    onClick={() => void toggleOption(opt.id)}
                  >
                    <OptionPill name={opt.name} color={opt.color} />
                    {isSelected && <CheckIcon size={12} className="db-opt-check" />}
                  </button>
                  {onUpdateProperty && (
                    <button
                      type="button"
                      className="db-opt-edit-trigger"
                      aria-label={`Edit option ${opt.name}`}
                      title="Edit option"
                      onClick={() => {
                        setEditingOptId(opt.id);
                        setOptNameDraft(opt.name);
                      }}
                    >
                      Edit
                    </button>
                  )}
                </>
              )}
            </div>
          );
        })}
        {query.trim() && !exactMatch && onUpdateProperty && (
          <div className="db-create-opt-block">
            {isStatus && (
              <select
                className="db-select-sm"
                value={newStatusGroup}
                aria-label="Status group"
                onChange={(e) => setNewStatusGroup(e.target.value as StatusGroup)}
              >
                {STATUS_GROUPS.map((g) => (
                  <option key={g} value={g}>
                    {STATUS_GROUP_LABELS[g]}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="db-popover-create"
              onClick={() => void createOption(query)}
            >
              <PlusIcon size={12} />
              <span>Create “{query.trim()}”</span>
            </button>
          </div>
        )}
        {!isMulti && selectedIds.length > 0 && (
          <button
            type="button"
            className="db-popover-clear"
            onClick={() => {
              void onCommit(null);
              onClose();
            }}
          >
            Clear
          </button>
        )}
      </div>
    </Popover>
  );
}

function isSameDateValue(a: DateValue | null, b: DateValue | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.start === b.start && (a.end ?? undefined) === (b.end ?? undefined);
}

const FULL_MONTH_NAMES: readonly string[] = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function formatDayAriaLabel(iso: string): string {
  const [yStr, mStr, dStr] = iso.split('-');
  const y = Number.parseInt(yStr ?? '', 10);
  const m = Number.parseInt(mStr ?? '', 10);
  const d = Number.parseInt(dStr ?? '', 10);
  const monthName = FULL_MONTH_NAMES[m - 1];
  if (!monthName || Number.isNaN(y) || Number.isNaN(d)) return iso;
  return `${monthName} ${d}, ${y}`;
}

function DatePickerPopover({
  property,
  value,
  onCommit,
  onLeave,
  onUpdateProperty,
  onClose,
}: {
  property: DatabaseProperty;
  value: DateValue | null;
  onCommit: (next: DateValue | null) => Promise<void> | void;
  onLeave?: (next: DateValue) => Promise<void>;
  onUpdateProperty?: (
    propId: string,
    patch: { name?: string; config?: Record<string, unknown> },
  ) => Promise<void>;
  onClose: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);

  const today = useMemo(() => todayIso(), []);
  const initialIncludeTime = Boolean((property.config as Partial<DateConfig> | undefined)?.includeTime);
  const initialStart = value?.start ? toIsoDatePart(value.start) : '';
  const initialStartTime = value?.start ? toLocalTimePart(value.start) : '';
  const initialHasEnd = Boolean(value?.end);
  const initialEnd = value?.end ? toIsoDatePart(value.end) : '';
  const initialEndTime = value?.end ? toLocalTimePart(value.end) : '';

  const [includeTime, setIncludeTime] = useState(initialIncludeTime);
  const [start, setStart] = useState(initialStart);
  const [startTime, setStartTime] = useState(initialStartTime || (initialIncludeTime ? '09:00' : ''));
  const [hasEnd, setHasEnd] = useState(initialHasEnd);
  const [end, setEnd] = useState(initialEnd);
  const [endTime, setEndTime] = useState(initialEndTime || (initialIncludeTime ? '09:00' : ''));
  const [startDraft, setStartDraft] = useState(initialStart);
  const [endDraft, setEndDraft] = useState(initialEnd);
  const [activeField, setActiveField] = useState<'start' | 'end'>('start');
  const [shownMonth, setShownMonth] = useState<{ year: number; month: number }>(() => {
    const fromStart = initialStart ? monthOfIso(initialStart) : null;
    if (fromStart) return fromStart;
    const fromToday = monthOfIso(today);
    if (fromToday) return fromToday;
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() + 1 };
  });
  const [error, setError] = useState<string | null>(null);

  const lastCommittedRef = useRef<DateValue | null>(
    value?.start
      ? value.end
        ? { start: value.start, end: value.end }
        : { start: value.start }
      : null,
  );

  function commitValue(next: DateValue | null) {
    if (isSameDateValue(next, lastCommittedRef.current)) return;
    const prev = lastCommittedRef.current;
    lastCommittedRef.current = next;
    void Promise.resolve(onCommit(next)).catch((err: unknown) => {
      if (isSameDateValue(lastCommittedRef.current, next)) {
        lastCommittedRef.current = prev;
      }
      const message =
        err instanceof Error && err.message ? err.message : 'Failed to save date.';
      setError(message);
    });
  }

  /** Null when the end is before the start. */
  function dateValueOf(
    nextStart: string,
    nextHasEnd: boolean,
    nextEnd: string,
    nextIncludeTime: boolean,
    nextStartTime: string,
    nextEndTime: string,
  ): DateValue | null {
    const startIso =
      nextIncludeTime && nextStartTime ? combineDateAndTimeIso(nextStart, nextStartTime) : nextStart;
    const endIso =
      nextHasEnd && nextEnd
        ? nextIncludeTime && nextEndTime
          ? combineDateAndTimeIso(nextEnd, nextEndTime)
          : nextEnd
        : '';
    if (endIso && Date.parse(endIso) < Date.parse(startIso)) return null;
    return endIso ? { start: startIso, end: endIso } : { start: startIso };
  }

  function saveIfValid(
    nextStart: string,
    nextHasEnd: boolean,
    nextEnd: string,
    nextIncludeTime = includeTime,
    nextStartTime = startTime,
    nextEndTime = endTime,
  ) {
    if (!nextStart) {
      setError(null);
      commitValue(null);
      return;
    }
    const next = dateValueOf(nextStart, nextHasEnd, nextEnd, nextIncludeTime, nextStartTime, nextEndTime);
    if (!next) {
      setError('End date must be on or after start date.');
      return;
    }
    setError(null);
    commitValue(next);
  }

  function handleTextCommit(field: 'start' | 'end', raw: string) {
    const trimmed = raw.trim();
    if (trimmed === '') {
      if (field === 'start') {
        setStart('');
        setStartDraft('');
        saveIfValid('', hasEnd, end);
      } else {
        setEnd('');
        setEndDraft('');
        saveIfValid(start, hasEnd, '');
      }
      return;
    }
    const parsed = parseDateInput(trimmed, { today });
    if (parsed === null) {
      setError('Try "Dec 15" or "next fri"');
      return;
    }
    const nextMonth = monthOfIso(parsed);
    if (nextMonth) {
      setShownMonth(nextMonth);
    }
    if (field === 'start') {
      setStart(parsed);
      setStartDraft(parsed);
      saveIfValid(parsed, hasEnd, end);
    } else {
      setEnd(parsed);
      setEndDraft(parsed);
      saveIfValid(start, hasEnd, parsed);
    }
  }

  // Leaving the popover saves what was typed ("moving away applies", like Notion); Escape closes without applying typed text.
  // The latest drafts are read through a ref so the listeners below are registered once.
  const flushDraftsRef = useRef<() => void>(() => {});
  flushDraftsRef.current = () => {
    if (startDraft.trim() !== start) handleTextCommit('start', startDraft);
    if (hasEnd && endDraft.trim() !== end) handleTextCommit('end', endDraft);
  };
  const dismissed = useRef(false);
  useCellSavedOnLeaving(() => {
    const read = (draft: string, known: string) => parseDateInput(draft.trim(), { today }) ?? known;
    const [typedStart, typedEnd] = [read(startDraft, start), read(endDraft, end)];
    if (dismissed.current || !typedStart || (typedStart === start && typedEnd === end)) return undefined;
    return dateValueOf(typedStart, hasEnd, typedEnd, includeTime, startTime, endTime) ?? undefined;
  }, onLeave);
  function pickDay(iso: string) {
    const nextMonth = monthOfIso(iso);
    if (nextMonth) {
      setShownMonth(nextMonth);
    }
    if (activeField === 'end' && hasEnd) {
      setEnd(iso);
      setEndDraft(iso);
      saveIfValid(start, hasEnd, iso);
    } else {
      setStart(iso);
      setStartDraft(iso);
      saveIfValid(iso, hasEnd, end);
    }
  }

  const weekdays = useMemo(() => weekdayLabels(0), []);
  const grid = useMemo(
    () => buildMonthGrid(shownMonth.year, shownMonth.month, 0, today),
    [shownMonth.year, shownMonth.month, today],
  );
  const title = monthTitle(shownMonth.year, shownMonth.month);

  return (
    <Popover
      ref={wrapRef}
      onDismiss={(reason) => {
        if (reason === 'outside') flushDraftsRef.current();
        dismissed.current = true;
        onClose();
      }}
      placement="bottom-start" className="db-popover db-date-popover" role="dialog" aria-label="Edit date">
      <div className="db-date-inputs">
        <input
          type="text"
          className={`db-input-sm db-date-input ${activeField === 'start' ? 'is-active' : ''}`}
          aria-label="Date"
          placeholder="Dec 15, tomorrow, next fri"
          value={startDraft}
          autoFocus
          onFocus={() => setActiveField('start')}
          onChange={(e) => {
            setStartDraft(e.target.value);
            if (error) setError(null);
          }}
          onBlur={() => handleTextCommit('start', startDraft)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleTextCommit('start', startDraft);
            }
          }}
        />
        {hasEnd && (
          <input
            type="text"
            className={`db-input-sm db-date-input ${activeField === 'end' ? 'is-active' : ''}`}
            aria-label="End date"
            placeholder="End date"
            value={endDraft}
            onFocus={() => setActiveField('end')}
            onChange={(e) => {
              setEndDraft(e.target.value);
              if (error) setError(null);
            }}
            onBlur={() => handleTextCommit('end', endDraft)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleTextCommit('end', endDraft);
              }
            }}
          />
        )}
      </div>

      <div className="db-date-cal">
        <div className="db-date-cal-head">
          <span className="db-date-cal-title">{title}</span>
          <div className="db-date-cal-actions">
            <button
              type="button"
              className="db-link-btn db-date-today-btn"
              onClick={() => pickDay(today)}
            >
              Today
            </button>
            <button
              type="button"
              className="db-icon-btn db-date-nav-btn"
              aria-label="Previous month"
              onClick={() => setShownMonth((m) => shiftMonth(m.year, m.month, -1))}
            >
              <ChevronLeftIcon size={14} />
            </button>
            <button
              type="button"
              className="db-icon-btn db-date-nav-btn"
              aria-label="Next month"
              onClick={() => setShownMonth((m) => shiftMonth(m.year, m.month, 1))}
            >
              <ChevronRightIcon size={14} />
            </button>
          </div>
        </div>

        <div className="db-date-weekdays" aria-hidden="true">
          {weekdays.map((label) => (
            <span key={label} className="db-date-weekday">
              {label}
            </span>
          ))}
        </div>

        <div className="db-date-grid">
          {grid.flat().map((cell) => {
            const isStart = Boolean(start && cell.iso === start);
            const isEnd = Boolean(hasEnd && end && cell.iso === end);
            const isSelected = isStart || isEnd;
            const inRange = Boolean(
              hasEnd && start && end && start <= end && cell.iso > start && cell.iso < end,
            );
            const classes = [
              'db-date-day',
              !cell.inMonth ? 'is-outside' : '',
              cell.isToday ? 'is-today' : '',
              inRange ? 'is-in-range' : '',
              isSelected ? 'is-selected' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <button
                key={cell.iso}
                type="button"
                className={classes}
                aria-label={formatDayAriaLabel(cell.iso)}
                aria-pressed={isSelected}
                onClick={() => pickDay(cell.iso)}
              >
                {cell.day}
              </button>
            );
          })}
        </div>
      </div>

      <label className="db-checkbox-label">
        <input
          type="checkbox"
          checked={hasEnd}
          onChange={(e) => {
            const nextHasEnd = e.target.checked;
            const nextEnd = nextHasEnd && !end && start ? start : end;
            setHasEnd(nextHasEnd);
            if (nextHasEnd) {
              if (!end && start) {
                setEnd(start);
                setEndDraft(start);
              }
              setActiveField('end');
            } else if (activeField === 'end') {
              setActiveField('start');
            }
            saveIfValid(start, nextHasEnd, nextEnd);
          }}
        />
        <span>End date</span>
      </label>

      <div className="db-date-settings">
        <div className="db-date-setting-row">
          <span>Include time</span>
          <button
            type="button"
            role="switch"
            aria-checked={includeTime}
            aria-label="Include time"
            className={`db-date-toggle ${includeTime ? 'is-on' : ''}`}
            onClick={() => {
              const nextInclude = !includeTime;
              const nextStartTime = nextInclude ? startTime || '09:00' : '';
              const nextEndTime = nextInclude ? endTime || '09:00' : '';
              setIncludeTime(nextInclude);
              if (nextInclude) {
                if (!startTime) setStartTime('09:00');
                if (!endTime) setEndTime('09:00');
              }
              if (onUpdateProperty) {
                void onUpdateProperty(property.id, {
                  config: { ...(property.config ?? {}), includeTime: nextInclude },
                });
              }
              saveIfValid(start, hasEnd, end, nextInclude, nextStartTime, nextEndTime);
            }}
          >
            {includeTime ? 'On' : 'Off'}
          </button>
        </div>
        {includeTime && (
          <>
            <label className="db-date-setting-row">
              <span>Time</span>
              <input
                type="time"
                className="db-input-sm db-date-time-input"
                aria-label="Time"
                value={startTime}
                onChange={(e) => {
                  const t = e.target.value;
                  setStartTime(t);
                  saveIfValid(start, hasEnd, end, includeTime, t, endTime);
                }}
              />
            </label>
            {hasEnd && (
              <label className="db-date-setting-row">
                <span>End time</span>
                <input
                  type="time"
                  className="db-input-sm db-date-time-input"
                  aria-label="End time"
                  value={endTime}
                  onChange={(e) => {
                    const t = e.target.value;
                    setEndTime(t);
                    saveIfValid(start, hasEnd, end, includeTime, startTime, t);
                  }}
                />
              </label>
            )}
            <div className="db-date-setting-row">
              <span>Time zone</span>
              <span className="db-date-setting-val">Your device</span>
            </div>
          </>
        )}
      </div>

      {error && (
        <div className="db-inline-error" role="alert">
          {error}
        </div>
      )}

      <div className="db-popover-footer">
        <button
          type="button"
          className="db-btn-sm"
          onClick={() => {
            setError(null);
            lastCommittedRef.current = null;
            void Promise.resolve(onCommit(null)).catch((err: unknown) => {
              const message =
                err instanceof Error && err.message ? err.message : 'Failed to save date.';
              setError(message);
            });
            onClose();
          }}
        >
          Clear
        </button>
      </div>
    </Popover>
  );
}

function PersonPickerPopover({
  members,
  selectedIds,
  onCommit,
  onClose,
}: {
  members: WorkspaceMemberItem[];
  selectedIds: string[];
  onCommit: (next: string[]) => Promise<void> | void;
  onClose: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');

  const filtered = members.filter(
    (m) =>
      m.user.name.toLowerCase().includes(query.trim().toLowerCase()) ||
      m.user.email.toLowerCase().includes(query.trim().toLowerCase()),
  );

  function toggle(uid: string) {
    const next = selectedIds.includes(uid)
      ? selectedIds.filter((id) => id !== uid)
      : [...selectedIds, uid];
    void onCommit(next);
  }

  return (
    <Popover ref={wrapRef} onDismiss={onClose} placement="bottom-start" className="db-popover db-person-popover" role="dialog" aria-label="Select people">
      <input
        type="text"
        className="db-popover-search"
        placeholder="Search workspace members…"
        value={query}
        autoFocus
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="db-popover-list">
        {filtered.length === 0 ? (
          <div className="db-popover-empty">No matching members</div>
        ) : (
          filtered.map((m) => {
            const selected = selectedIds.includes(m.userId);
            return (
              <button
                key={m.userId}
                type="button"
                className={`db-popover-option ${selected ? 'selected' : ''}`}
                onClick={() => toggle(m.userId)}
              >
                <span className="db-person-chip">
                  <span className="db-avatar" aria-hidden="true">
                    {memberInitials(m.user.name)}
                  </span>
                  <span className="db-person-name">{m.user.name}</span>
                </span>
                {selected && <CheckIcon size={12} className="db-opt-check" />}
              </button>
            );
          })
        )}
      </div>
    </Popover>
  );
}

function RelationPickerPopover({
  property,
  selectedIds,
  onCommit,
  onLinkTitles,
  onClose,
}: {
  property: DatabaseProperty;
  selectedIds: string[];
  onCommit: (next: string[]) => Promise<void> | void;
  onLinkTitles?: (titles: Record<string, string>) => void;
  onClose: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);

  const cfg = property.config as Partial<RelationConfig>;
  const targetDbId = cfg.targetDatabaseId;
  const isSingle = cfg.limit === 'one';

  const [rows, setRows] = useState<DatabaseRow[]>([]);
  const [loadedSearch, setLoadedSearch] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const search = query.trim();

  useEffect(() => {
    if (!targetDbId) return;
    // The whole target database is searched on the server, a moment after the last key.
    let cancelled = false;
    const timer = setTimeout(
      () => {
        api
          .listRows(targetDbId, { limit: 100, title: search })
          .then((res) => {
            if (!cancelled) setRows(res.items);
          })
          .catch(() => {
            if (!cancelled) setRows([]);
          })
          .finally(() => {
            if (!cancelled) setLoadedSearch(search);
          });
      },
      search ? SEARCH_PAUSE_MS : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [targetDbId, search]);

  // Until the answer is there, the rows at hand that fit are shown.
  const filtered = rows.filter((r) => (r.title || 'Untitled').toLowerCase().includes(search.toLowerCase()));
  const loading = Boolean(targetDbId) && loadedSearch !== search;

  function toggle(row: DatabaseRow) {
    const rowId = row.id;
    onLinkTitles?.({ [rowId]: row.title });
    if (isSingle) {
      const next = selectedIds[0] === rowId ? [] : [rowId];
      void onCommit(next);
      onClose();
      return;
    }
    const next = selectedIds.includes(rowId)
      ? selectedIds.filter((id) => id !== rowId)
      : [...selectedIds, rowId];
    void onCommit(next);
  }

  return (
    <Popover ref={wrapRef} onDismiss={onClose} placement="bottom-start" className="db-popover db-relation-popover" role="dialog" aria-label={`Link ${property.name}`}>
      <input
        type="text"
        className="db-popover-search"
        placeholder="Search linked rows…"
        maxLength={MAX_ROW_SEARCH_LENGTH}
        value={query}
        autoFocus
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="db-popover-list">
        {filtered.length === 0 ? (
          <div className="db-popover-empty">{loading ? 'Loading…' : 'No rows found'}</div>
        ) : (
          filtered.map((r) => {
            const selected = selectedIds.includes(r.id);
            return (
              <button
                key={r.id}
                type="button"
                className={`db-popover-option ${selected ? 'selected' : ''}`}
                onClick={() => toggle(r)}
              >
                <span className="db-relation-opt-title">{r.title || 'Untitled'}</span>
                {selected && <CheckIcon size={12} className="db-opt-check" />}
              </button>
            );
          })
        )}
      </div>
    </Popover>
  );
}

function FilesCell({
  property,
  rowId,
  files,
  canEdit,
  editing,
  onStartEdit,
  onStopEdit,
  onCommit,
  members,
  relationRowTitles,
  compact,
}: {
  property: DatabaseProperty;
  rowId?: string;
  files: FileRefValue[];
  canEdit: boolean;
  editing: boolean;
  onStartEdit: () => void;
  onStopEdit: () => void;
  onCommit: (nextValue: unknown) => Promise<void> | void;
  members: WorkspaceMemberItem[];
  relationRowTitles: ReadonlyMap<string, string>;
  compact: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function uploadFiles(incoming: FileList | File[]) {
    if (!canEdit || !rowId) return;
    const list = Array.from(incoming);
    if (list.length === 0) return;
    setError(null);
    let nextFiles = [...files];
    if (nextFiles.length >= MAX_FILES_ITEMS) {
      setError(`Maximum ${MAX_FILES_ITEMS} files allowed`);
      return;
    }
    setUploading(true);
    try {
      for (const file of list) {
        if (nextFiles.length >= MAX_FILES_ITEMS) {
          setError(`Maximum ${MAX_FILES_ITEMS} files allowed`);
          break;
        }
        const uploaded = await uploadFileWithProgress(rowId, file, 'file');
        const ref: FileRefValue = {
          fileId: uploaded.id,
          name: (uploaded.originalName || file.name).slice(0, 200),
        };
        if (!nextFiles.some((f) => f.fileId === ref.fileId)) {
          nextFiles = [...nextFiles, ref];
        }
      }
      await onCommit(nextFiles);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
    }
  }

  function removeFile(fileId: string) {
    if (!canEdit) return;
    setError(null);
    void onCommit(files.filter((f) => f.fileId !== fileId));
  }

  return (
    <div
      ref={wrapRef}
      className={`db-cell-inner db-files-cell ${canEdit ? 'is-editable' : 'is-readonly'} ${dragOver ? 'is-file-drag-over' : ''}`}
      onClick={() => {
        if (canEdit) onStartEdit();
      }}
      onDragOver={(e) => {
        if (!canEdit || !rowId) return;
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          e.stopPropagation();
          setDragOver(true);
        }
      }}
      onDragLeave={() => {
        if (dragOver) setDragOver(false);
      }}
      onDrop={(e) => {
        if (!canEdit || !rowId) return;
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          setDragOver(false);
          void uploadFiles(e.dataTransfer.files);
        }
      }}
    >
      <CellDisplay
        property={property}
        value={files}
        members={members}
        relationRowTitles={relationRowTitles}
        compact={compact}
        onRemoveFile={canEdit ? removeFile : undefined}
      />
      {uploading && <span className="db-cell-readonly">Uploading…</span>}
      {error && !editing && (
        <span className="db-cell-error" role="alert" title={error}>
          {error}
        </span>
      )}
      {editing && canEdit && (
        <Popover
          onDismiss={onStopEdit}
          placement="bottom-start"
          className="db-popover db-files-popover"
          role="dialog"
          aria-label={`Files for ${property.name}`}
        >
          <div className="db-popover-head">
            <span className="db-popover-title">{property.name}</span>
            <button type="button" className="db-icon-btn" aria-label="Close" onClick={onStopEdit}>
              <CloseIcon size={13} />
            </button>
          </div>
          {files.length > 0 && (
            <div className="db-popover-list">
              {files.map((f) => (
                <div key={f.fileId} className="db-file-popover-row">
                  <button
                    type="button"
                    className="db-file-chip-btn"
                    onClick={() => void downloadStoredFile(f.fileId, f.name)}
                  >
                    {f.name}
                  </button>
                  <button
                    type="button"
                    className="db-icon-btn"
                    aria-label={`Remove ${f.name}`}
                    onClick={() => removeFile(f.fileId)}
                  >
                    <CloseIcon size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {error && (
            <div className="db-inline-error" role="alert">
              {error}
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="db-sr-only"
            aria-label="Upload file"
            onChange={(e) => {
              if (e.target.files) void uploadFiles(e.target.files);
              e.target.value = '';
            }}
          />
          {rowId && (
            <button
              type="button"
              className="db-popover-add"
              disabled={uploading || files.length >= MAX_FILES_ITEMS}
              onClick={() => fileInputRef.current?.click()}
            >
              <PlusIcon size={13} />
              <span>{uploading ? 'Uploading…' : 'Add file or drop on cell'}</span>
            </button>
          )}
        </Popover>
      )}
    </div>
  );
}
