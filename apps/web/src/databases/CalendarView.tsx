import { useEffect, useMemo, useState } from 'react';
import { viewDateProperties, type RowColors, type ViewConfig } from '@jotbury/shared';
import type { DatabaseProperty, DatabaseRow } from '../api.ts';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, PlusIcon } from './icons.tsx';
import { calendarPeriod, type ShownPeriod } from './periods.ts';
import {
  addDaysIso,
  diffDaysIso,
  getMonthGrid,
  isDateValue,
  toIsoDatePart,
  todayIso,
} from './utils.ts';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = [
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

const MAX_VISIBLE_PER_DAY = 3;

export function CalendarView({
  properties,
  rows,
  onPeriodChange,
  viewConfig,
  canEdit,
  colorsOf = null,
  onUpdateCell,
  onCreateRowWithValues,
  onOpenRow,
}: {
  properties: DatabaseProperty[];
  rows: DatabaseRow[];
  /** Told the days on the screen, so that all their rows are loaded. */
  onPeriodChange: (period: ShownPeriod) => void;
  viewConfig: ViewConfig;
  canEdit: boolean;
  colorsOf?: ((row: DatabaseRow) => RowColors) | null;
  onUpdateCell: (rowId: string, propId: string, value: unknown) => Promise<void>;
  onCreateRowWithValues: (values: Record<string, unknown>) => Promise<void>;
  onOpenRow: (row: DatabaseRow) => void;
}) {
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth());
  const [dragRowId, setDragRowId] = useState<string | null>(null);
  const [dragOverDay, setDragOverDay] = useState<string | null>(null);
  const [overflowDay, setOverflowDay] = useState<string | null>(null);

  const dateProp = useMemo(
    () => viewDateProperties('calendar', viewConfig, properties)?.start ?? null,
    [properties, viewConfig],
  );

  const cells = useMemo(() => getMonthGrid(year, month), [year, month]);
  useEffect(() => onPeriodChange(calendarPeriod(year, month)), [year, month, onPeriodChange]);
  const today = todayIso();

  const rowsByDay = useMemo(() => {
    const map = new Map<string, DatabaseRow[]>();
    if (!dateProp) return map;
    for (const row of rows) {
      const raw = row.values[dateProp.id];
      if (!isDateValue(raw)) continue;
      const key = toIsoDatePart(raw.start);
      (map.get(key) ?? (map.set(key, []), map.get(key)!)).push(row);
    }
    return map;
  }, [rows, dateProp]);

  function prevMonth() {
    if (month === 0) {
      setYear((y) => y - 1);
      setMonth(11);
    } else {
      setMonth((m) => m - 1);
    }
  }

  function nextMonth() {
    if (month === 11) {
      setYear((y) => y + 1);
      setMonth(0);
    } else {
      setMonth((m) => m + 1);
    }
  }

  function goToday() {
    const t = new Date();
    setYear(t.getFullYear());
    setMonth(t.getMonth());
  }

  function handleDropOnDay(targetIso: string) {
    if (!canEdit || !dragRowId || !dateProp) {
      setDragRowId(null);
      setDragOverDay(null);
      return;
    }
    const row = rows.find((r) => r.id === dragRowId);
    setDragRowId(null);
    setDragOverDay(null);
    if (!row) return;
    const prev = row.values[dateProp.id];
    if (isDateValue(prev) && prev.end) {
      const span = Math.max(0, diffDaysIso(prev.start, prev.end));
      void onUpdateCell(row.id, dateProp.id, {
        start: targetIso,
        end: addDaysIso(targetIso, span),
      });
    } else {
      void onUpdateCell(row.id, dateProp.id, { start: targetIso });
    }
  }

  if (!dateProp) {
    return (
      <div className="db-empty-state">
        <p className="db-empty-title">Calendar view requires a date property.</p>
      </div>
    );
  }

  const overflowRows = overflowDay ? rowsByDay.get(overflowDay) ?? [] : [];

  return (
    <div className="db-cal-wrap">
      <div className="db-cal-toolbar">
        <h2 className="db-cal-month">
          {MONTH_NAMES[month]} {year}
        </h2>
        <div className="db-cal-nav">
          <button type="button" className="db-btn-sm" onClick={prevMonth} aria-label="Previous month">
            <ChevronLeftIcon size={14} />
          </button>
          <button type="button" className="db-btn-sm" onClick={goToday}>
            Today
          </button>
          <button type="button" className="db-btn-sm" onClick={nextMonth} aria-label="Next month">
            <ChevronRightIcon size={14} />
          </button>
        </div>
      </div>

      <div className="db-cal-grid" role="grid" aria-label={`${MONTH_NAMES[month]} ${year}`}>
        <div className="db-cal-weekdays" role="row">
          {WEEKDAYS.map((wd) => (
            <div key={wd} role="columnheader" className="db-cal-weekday">
              {wd}
            </div>
          ))}
        </div>

        <div className="db-cal-days">
          {cells.map((cell) => {
            const dayRows = rowsByDay.get(cell.iso) ?? [];
            const visible = dayRows.slice(0, MAX_VISIBLE_PER_DAY);
            const overflowCount = dayRows.length - visible.length;
            const isToday = cell.iso === today;
            const isOver = dragOverDay === cell.iso;

            return (
              <div
                key={cell.iso}
                role="gridcell"
                className={`db-cal-cell ${cell.inMonth ? '' : 'is-outside'} ${isToday ? 'is-today' : ''} ${isOver ? 'is-drag-over' : ''}`}
                onDragOver={(e) => {
                  if (!canEdit || !dragRowId) return;
                  e.preventDefault();
                  setDragOverDay(cell.iso);
                }}
                onDragLeave={() => {
                  if (dragOverDay === cell.iso) setDragOverDay(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDropOnDay(cell.iso);
                }}
              >
                <div className="db-cal-cell-head">
                  <span className={`db-cal-day-num ${isToday ? 'is-today-badge' : ''}`}>
                    {cell.day}
                  </span>
                  {canEdit && (
                    <button
                      type="button"
                      className="db-cal-add-btn"
                      aria-label={`Add item on ${cell.iso}`}
                      title={`Add item on ${cell.iso}`}
                      onClick={() =>
                        void onCreateRowWithValues({
                          [dateProp.id]: { start: cell.iso },
                        })
                      }
                    >
                      <PlusIcon size={12} />
                    </button>
                  )}
                </div>

                <div className="db-cal-items">
                  {visible.map((row) => (
                    <button
                      key={row.id}
                      type="button"
                      data-rule-bg={colorsOf?.(row).row ?? undefined}
                      className="db-cal-chip"
                      draggable={canEdit}
                      onClick={() => onOpenRow(row)}
                      onDragStart={(e) => {
                        if (!canEdit) return;
                        setDragRowId(row.id);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', row.id);
                      }}
                      onDragEnd={() => {
                        setDragRowId(null);
                        setDragOverDay(null);
                      }}
                    >
                      {row.title || 'Untitled'}
                    </button>
                  ))}
                  {overflowCount > 0 && (
                    <button
                      type="button"
                      className="db-cal-more-btn"
                      onClick={() => setOverflowDay(cell.iso)}
                    >
                      +{overflowCount} more
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {overflowDay && (
        <div className="db-modal-backdrop" onClick={() => setOverflowDay(null)}>
          <div
            className="db-popover db-cal-overflow-modal"
            role="dialog"
            aria-label={`Items on ${overflowDay}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="db-popover-head">
              <span className="db-popover-title">{overflowDay}</span>
              <button
                type="button"
                className="db-icon-btn"
                aria-label="Close"
                onClick={() => setOverflowDay(null)}
              >
                <CloseIcon size={14} />
              </button>
            </div>
            <div className="db-popover-list">
              {overflowRows.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  className="db-popover-option"
                  onClick={() => {
                    setOverflowDay(null);
                    onOpenRow(row);
                  }}
                >
                  <span>{row.title || 'Untitled'}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
