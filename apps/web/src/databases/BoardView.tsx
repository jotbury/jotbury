import { useMemo, useState } from 'react';
import { boardGroupProperty, groupRows, groupValueForKey, type RowColors, type ViewConfig } from '@jotbury/shared';
import type {
  DatabaseProperty,
  DatabaseRow,
  ViewGroupHeader,
  WorkspaceMemberItem,
} from '../api.ts';
import { CellDisplay, OptionPill } from './CellEditor.tsx';
import { PlusIcon } from './icons.tsx';

export function BoardView({
  properties,
  rows,
  countedRows,
  groups,
  viewConfig,
  canEdit,
  members,
  relationRowTitles,
  colorsOf = null,
  onUpdateCell,
  onCreateRowWithValues,
  onOpenRow,
}: {
  properties: DatabaseProperty[];
  rows: DatabaseRow[];
  /** The loaded rows when `groups` arrived. */
  countedRows: DatabaseRow[];
  groups: ViewGroupHeader[] | null;
  viewConfig: ViewConfig;
  canEdit: boolean;
  members: WorkspaceMemberItem[];
  relationRowTitles: ReadonlyMap<string, string>;
  colorsOf?: ((row: DatabaseRow) => RowColors) | null;
  onUpdateCell: (rowId: string, propId: string, value: unknown) => Promise<void>;
  onCreateRowWithValues: (values: Record<string, unknown>) => Promise<void>;
  onOpenRow: (row: DatabaseRow) => void;
}) {
  const [dragRowId, setDragRowId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);

  const groupProp = useMemo(
    () => boardGroupProperty(properties, viewConfig.groupBy?.propertyId),
    [properties, viewConfig.groupBy],
  );

  const cardProps = useMemo(() => {
    const ids = viewConfig.board?.cardProperties;
    if (ids && ids.length > 0) {
      return ids
        .map((id) => properties.find((p) => p.id === id))
        .filter((p): p is DatabaseProperty => Boolean(p && p.type !== 'title'));
    }
    return properties
      .filter((p) => p.type !== 'title' && p.id !== groupProp?.id)
      .slice(0, 3);
  }, [properties, viewConfig.board, groupProp]);

  const { visibleColumns, hiddenColumns } = useMemo(() => {
    const { visibleGroups, hiddenGroups } = groupRows({
      groupProp,
      rows,
      countedRows,
      groups,
      members,
      hideEmpty: viewConfig.groupBy?.hideEmpty === true,
    });
    return { visibleColumns: visibleGroups, hiddenColumns: hiddenGroups };
  }, [groupProp, rows, countedRows, groups, members, viewConfig.groupBy]);

  if (!groupProp) {
    return (
      <div className="db-empty-state">
        <p className="db-empty-title">Board view needs a status or select property to group by.</p>
      </div>
    );
  }

  function valueForColumn(colKey: string | null): unknown {
    if (!groupProp) return null;
    return groupValueForKey(groupProp.type, colKey);
  }

  function handleDrop(colKey: string | null) {
    if (!canEdit || !dragRowId || !groupProp) {
      setDragRowId(null);
      setDragOverCol(null);
      return;
    }
    const row = rows.find((r) => r.id === dragRowId);
    setDragRowId(null);
    setDragOverCol(null);
    if (!row) return;
    const nextVal = valueForColumn(colKey);
    void onUpdateCell(row.id, groupProp.id, nextVal);
  }

  return (
    <div className="db-board-wrap">
      <div className="db-board-columns" role="region" aria-label={`Board grouped by ${groupProp.name}`}>
        {visibleColumns.map((col) => {
          const colId = col.key ?? '__null__';
          const isOver = dragOverCol === colId;
          return (
            <section
              key={colId}
              className={`db-board-col ${isOver ? 'is-drag-over' : ''}`}
              aria-label={col.label}
              onDragOver={(e) => {
                if (!canEdit || !dragRowId) return;
                e.preventDefault();
                setDragOverCol(colId);
              }}
              onDragLeave={() => {
                if (dragOverCol === colId) setDragOverCol(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                handleDrop(col.key);
              }}
            >
              <div className="db-board-col-head">
                <OptionPill name={col.label} color={col.color} />
                <span className="db-board-col-count">{col.count}</span>
              </div>

              <div className="db-board-cards">
                {col.rows.map((row) => (
                  <article
                    key={row.id}
                    data-rule-bg={colorsOf?.(row).row ?? undefined}
                    className={`db-board-card ${dragRowId === row.id ? 'is-dragging' : ''}`}
                    draggable={canEdit}
                    tabIndex={0}
                    onClick={() => onOpenRow(row)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onOpenRow(row);
                      }
                    }}
                    onDragStart={(e) => {
                      if (!canEdit) return;
                      setDragRowId(row.id);
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', row.id);
                    }}
                    onDragEnd={() => {
                      setDragRowId(null);
                      setDragOverCol(null);
                    }}
                  >
                    <div className="db-board-card-title">{row.title || 'Untitled'}</div>
                    {cardProps.length > 0 && (
                      <div className="db-board-card-props">
                        {cardProps.map((prop) => {
                          const val = row.values[prop.id];
                          if (
                            val === null ||
                            val === undefined ||
                            val === '' ||
                            (Array.isArray(val) && val.length === 0)
                          ) {
                            return null;
                          }
                          return (
                            <div key={prop.id} className="db-board-card-prop">
                              <CellDisplay
                                property={prop}
                                value={val}
                                members={members}
                                relationRowTitles={relationRowTitles}
                                compact
                              />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </article>
                ))}
              </div>

              {canEdit && (
                <button
                  type="button"
                  className="db-board-new-btn"
                  onClick={() => {
                    const initVal = valueForColumn(col.key);
                    void onCreateRowWithValues(
                      initVal !== null ? { [groupProp.id]: initVal } : {},
                    );
                  }}
                >
                  <PlusIcon size={13} />
                  <span>New</span>
                </button>
              )}
            </section>
          );
        })}

        {hiddenColumns.length > 0 && (
          <div className="db-board-hidden">
            <button
              type="button"
              className="db-board-hidden-toggle"
              aria-expanded={showHidden}
              onClick={() => setShowHidden((s) => !s)}
            >
              Hidden groups ({hiddenColumns.length})
            </button>
            {showHidden && (
              <div className="db-board-hidden-list">
                {hiddenColumns.map((col) => (
                  <div key={col.key ?? '__null__'} className="db-board-hidden-item">
                    <OptionPill name={col.label} color={col.color} />
                    <span className="db-board-col-count">0</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
