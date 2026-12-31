import { useEffect, useMemo, useRef, useState } from 'react';
import { viewDateProperties, type RowColors, type TimelineZoom, type ViewConfig } from '@jotbury/shared';
import type { DatabaseProperty, DatabaseRow } from '../api.ts';
import { ChevronLeftIcon, ChevronRightIcon, PlusIcon } from './icons.tsx';
import {
  TIMELINE_DAYS,
  TIMELINE_LEAD_DAYS,
  firstTimelineScale,
  timelineDays,
  timelinePeriod,
  type ShownPeriod,
  type TimelineScale,
} from './periods.ts';
import {
  addDaysIso,
  diffDaysIso,
  formatDateShort,
  isDateValue,
  todayIso,
} from './utils.ts';

const PX_PER_DAY: Record<TimelineScale, number> = {
  day: 44,
  week: 22,
  month: 10,
};

type DragPreview = {
  rowId: string;
  start: string;
  end: string;
};

export function TimelineView({
  properties,
  rows,
  countedRows,
  undatedTotal,
  onPeriodChange,
  viewConfig,
  canEdit,
  colorsOf = null,
  onUpdateCell,
  onOpenRow,
  onChangeZoom,
}: {
  properties: DatabaseProperty[];
  rows: DatabaseRow[];
  /** How many rows without a date there are, and the loaded rows when that number arrived. */
  countedRows: DatabaseRow[];
  undatedTotal: number;
  /** Told the days on the screen, so that all their rows are loaded. */
  onPeriodChange: (period: ShownPeriod) => void;
  viewConfig: ViewConfig;
  canEdit: boolean;
  colorsOf?: ((row: DatabaseRow) => RowColors) | null;
  onUpdateCell: (rowId: string, propId: string, value: unknown) => Promise<void>;
  onOpenRow: (row: DatabaseRow) => void;
  onChangeZoom: (zoom: TimelineZoom) => void;
}) {
  const [scale, setScale] = useState<TimelineScale>(() => firstTimelineScale({ config: viewConfig }));
  const [originOffsetDays, setOriginOffsetDays] = useState(-TIMELINE_LEAD_DAYS);
  const [noDateOpen, setNoDateOpen] = useState(true);
  const [dragPreview, setDragPreview] = useState<DragPreview | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const { start: dateProp, end: endProp } = useMemo(
    () => viewDateProperties('timeline', viewConfig, properties) ?? { start: null, end: null },
    [properties, viewConfig],
  );

  const today = todayIso();
  const totalDays = TIMELINE_DAYS[scale];
  const pxPerDay = PX_PER_DAY[scale];
  const windowStart = addDaysIso(today, originOffsetDays);
  useEffect(() => onPeriodChange(timelinePeriod(scale, originOffsetDays)), [scale, originOffsetDays, today, onPeriodChange]);
  const totalWidth = totalDays * pxPerDay;
  const todayOffset = diffDaysIso(windowStart, today);

  const { datedRows, undatedRows } = useMemo(() => {
    if (!dateProp) return { datedRows: [] as Array<{ row: DatabaseRow; start: string; end: string }>, undatedRows: rows };
    const dated: Array<{ row: DatabaseRow; start: string; end: string }> = [];
    const undated: DatabaseRow[] = [];
    for (const row of rows) {
      const days = timelineDays(row, { start: dateProp, end: endProp });
      if (days) dated.push({ row, ...days });
      else undated.push(row);
    }
    return { datedRows: dated, undatedRows: undated };
  }, [rows, dateProp, endProp]);

  const undatedCount = useMemo(() => {
    const countedUndated = countedRows.filter((row) => dateProp && !isDateValue(row.values[dateProp.id])).length;
    return undatedRows.length + Math.max(0, undatedTotal - countedUndated);
  }, [countedRows, undatedRows, undatedTotal, dateProp]);

  const headerTicks = useMemo(() => {
    const ticks: Array<{ iso: string; label: string; left: number; width: number }> = [];
    const step = scale === 'day' ? 1 : scale === 'week' ? 7 : 15;
    for (let i = 0; i < totalDays; i += step) {
      const iso = addDaysIso(windowStart, i);
      ticks.push({
        iso,
        label: formatDateShort(iso),
        left: i * pxPerDay,
        width: step * pxPerDay,
      });
    }
    return ticks;
  }, [windowStart, totalDays, pxPerDay, scale]);

  function startBarDrag(
    e: React.PointerEvent,
    row: DatabaseRow,
    start: string,
    end: string,
    mode: 'move' | 'resize-start' | 'resize-end',
  ) {
    if (!canEdit || !dateProp) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    let latestStart = start;
    let latestEnd = end;
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      const deltaDays = Math.round((ev.clientX - startX) / pxPerDay);
      if (deltaDays !== 0) moved = true;
      if (mode === 'move') {
        latestStart = addDaysIso(start, deltaDays);
        latestEnd = addDaysIso(end, deltaDays);
      } else if (mode === 'resize-start') {
        const candidate = addDaysIso(start, deltaDays);
        latestStart = candidate > end ? end : candidate;
        latestEnd = end;
      } else {
        const candidate = addDaysIso(end, deltaDays);
        latestStart = start;
        latestEnd = candidate < start ? start : candidate;
      }
      setDragPreview({ rowId: row.id, start: latestStart, end: latestEnd });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setDragPreview(null);
      if (!moved) return;
      if (endProp) {
        void onUpdateCell(row.id, dateProp.id, { start: latestStart });
        void onUpdateCell(row.id, endProp.id, { start: latestEnd });
      } else {
        void onUpdateCell(
          row.id,
          dateProp.id,
          latestEnd !== latestStart
            ? { start: latestStart, end: latestEnd }
            : { start: latestStart },
        );
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  if (!dateProp) {
    return (
      <div className="db-empty-state">
        <p className="db-empty-title">Timeline view requires a date property.</p>
      </div>
    );
  }

  return (
    <div className="db-timeline-wrap">
      <div className="db-timeline-controls">
        <div className="db-timeline-nav">
          <button
            type="button"
            className="db-btn-sm"
            aria-label="Previous range"
            onClick={() => setOriginOffsetDays((d) => d - (scale === 'day' ? 7 : 14))}
          >
            <ChevronLeftIcon size={14} />
          </button>
          <button
            type="button"
            className="db-btn-sm"
            onClick={() => setOriginOffsetDays(-TIMELINE_LEAD_DAYS)}
          >
            Today
          </button>
          <button
            type="button"
            className="db-btn-sm"
            aria-label="Next range"
            onClick={() => setOriginOffsetDays((d) => d + (scale === 'day' ? 7 : 14))}
          >
            <ChevronRightIcon size={14} />
          </button>
        </div>

        <div className="db-scale-group" role="group" aria-label="Timeline scale">
          {(['day', 'week', 'month'] as TimelineScale[]).map((s) => (
            <button
              key={s}
              type="button"
              className={`db-btn-sm ${scale === s ? 'active' : ''}`}
              onClick={() => {
                setScale(s);
                if (s === 'week' || s === 'month') onChangeZoom(s);
              }}
            >
              {s.charAt(0).toUpperCase() + s.slice(1)}
            </button>
          ))}
        </div>
      </div>

      <div className="db-timeline-body">
        <div className="db-timeline-scroll" ref={scrollRef}>
          <div className="db-timeline-canvas" style={{ width: totalWidth }}>
            {/* Time header */}
            <div className="db-timeline-axis">
              {headerTicks.map((t) => (
                <div
                  key={t.iso}
                  className="db-timeline-tick"
                  style={{ left: t.left, width: t.width }}
                >
                  {t.label}
                </div>
              ))}
            </div>

            {/* Today marker */}
            {todayOffset >= 0 && todayOffset <= totalDays && (
              <div
                className="db-timeline-today"
                style={{ left: todayOffset * pxPerDay }}
                aria-label="Today"
              />
            )}

            {/* Bars */}
            <div className="db-timeline-lanes">
              {datedRows.length === 0 ? (
                <div className="db-timeline-empty">No scheduled items in this view.</div>
              ) : (
                datedRows.map(({ row, start, end }) => {
                  const activeStart =
                    dragPreview?.rowId === row.id ? dragPreview.start : start;
                  const activeEnd =
                    dragPreview?.rowId === row.id ? dragPreview.end : end;
                  const startDays = diffDaysIso(windowStart, activeStart);
                  const spanDays = Math.max(1, diffDaysIso(activeStart, activeEnd) + 1);
                  const left = startDays * pxPerDay;
                  const width = Math.max(28, spanDays * pxPerDay);

                  return (
                    <div key={row.id} className="db-timeline-lane">
                      <div
                        data-rule-bg={colorsOf?.(row).row ?? undefined}
                        className={`db-timeline-bar ${dragPreview?.rowId === row.id ? 'is-dragging' : ''}`}
                        style={{ left, width }}
                        title={`${row.title || 'Untitled'} (${formatDateShort(activeStart)} \u2013 ${formatDateShort(activeEnd)})`}
                        onPointerDown={(e) => startBarDrag(e, row, start, end, 'move')}
                      >
                        {canEdit && (
                          <div
                            className="db-timeline-handle db-timeline-handle-left"
                            onPointerDown={(e) =>
                              startBarDrag(e, row, start, end, 'resize-start')
                            }
                          />
                        )}
                        <button
                          type="button"
                          className="db-timeline-bar-label"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenRow(row);
                          }}
                        >
                          {row.title || 'Untitled'}
                        </button>
                        {canEdit && (
                          <div
                            className="db-timeline-handle db-timeline-handle-right"
                            onPointerDown={(e) =>
                              startBarDrag(e, row, start, end, 'resize-end')
                            }
                          />
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Undated rows drawer */}
        <aside className="db-timeline-nodate" aria-label="Rows without dates">
          <button
            type="button"
            className="db-nodate-header"
            aria-expanded={noDateOpen}
            onClick={() => setNoDateOpen((o) => !o)}
          >
            <span>No date</span>
            <span className="db-board-col-count">{undatedCount}</span>
          </button>
          {noDateOpen && (
            <div className="db-nodate-list">
              {undatedRows.length === 0 ? (
                <div className="db-popover-empty">All items are scheduled.</div>
              ) : (
                undatedRows.map((row) => (
                  <div key={row.id} className="db-nodate-item">
                    <button
                      type="button"
                      className="db-nodate-title"
                      onClick={() => onOpenRow(row)}
                    >
                      {row.title || 'Untitled'}
                    </button>
                    {canEdit && (
                      <button
                        type="button"
                        className="db-nodate-add"
                        title="Schedule for today"
                        aria-label={`Schedule ${row.title || 'Untitled'} for today`}
                        onClick={() =>
                          void onUpdateCell(row.id, dateProp.id, {
                            start: today,
                            end: addDaysIso(today, 3),
                          })
                        }
                      >
                        <PlusIcon size={12} />
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
