import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type DatabaseDetail,
  type DatabaseRow,
  type WorkspaceMemberItem,
} from '../api.ts';
import { CellDisplay } from './CellEditor.tsx';
import { DatabaseIcon, PlusIcon } from './icons.tsx';

export type InlineDatabaseViewProps = {
  targetDatabaseId: string;
  relationPropertyId: string;
  sourceRowPageId: string;
  canEdit: boolean;
  members: WorkspaceMemberItem[];
  onRowChanged?: () => void;
};

export function InlineLinkedView({
  targetDatabaseId,
  relationPropertyId,
  sourceRowPageId,
  canEdit,
  members,
  onRowChanged,
}: InlineDatabaseViewProps) {
  const [targetDb, setTargetDb] = useState<DatabaseDetail | null>(null);
  const [rows, setRows] = useState<DatabaseRow[]>([]);
  const [linkTitles, setLinkTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [db, list] = await Promise.all([
        api.getDatabase(targetDatabaseId),
        api.listRows(targetDatabaseId, {
          limit: 50,
          filter: {
            propertyId: relationPropertyId,
            op: 'has_any',
            value: [sourceRowPageId],
          },
        }),
      ]);
      setTargetDb(db);
      setRows(list.items);
      setLinkTitles(new Map(Object.entries(list.linkTitles)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load linked rows.');
    } finally {
      setLoading(false);
    }
  }, [targetDatabaseId, relationPropertyId, sourceRowPageId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function addLinkedRow() {
    if (!canEdit || creating) return;
    setCreating(true);
    try {
      const created = await api.createRow(
        targetDatabaseId,
        {
          title: '',
          values: { [relationPropertyId]: [sourceRowPageId] },
        },
        crypto.randomUUID(),
      );
      setRows((prev) => [...prev, created]);
      onRowChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add linked row.');
    } finally {
      setCreating(false);
    }
  }

  if (loading) {
    return (
      <div className="db-inline-view">
        <div className="db-skeleton-line" />
      </div>
    );
  }

  if (error || !targetDb) {
    return (
      <div className="db-inline-view">
        <p className="db-inline-error" role="alert">
          {error || 'Linked database unavailable.'}
        </p>
      </div>
    );
  }

  const displayProps = targetDb.properties
    .filter((p) => p.type !== 'title' && p.id !== relationPropertyId)
    .slice(0, 4);

  // `2fr repeat(auto-fit, ...)` is invalid CSS (a flexible track cannot sit next to an auto-repeat), so the column
  // template is set from the real column count instead.
  const rowStyle = {
    gridTemplateColumns: `minmax(120px, 2fr) repeat(${displayProps.length}, minmax(80px, 1fr))`,
  };

  return (
    <section className="db-inline-view" aria-label={targetDb.name}>
      <div className="db-inline-view-head">
        <div className="db-inline-view-title">
          <DatabaseIcon size={14} />
          <span>{targetDb.name}</span>
          <span className="db-board-col-count">{rows.length}</span>
        </div>
        {canEdit && (
          <button
            type="button"
            className="db-btn-sm"
            disabled={creating}
            onClick={() => void addLinkedRow()}
          >
            <PlusIcon size={12} />
            <span>{creating ? 'Adding…' : 'New'}</span>
          </button>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="db-inline-view-empty">No linked items yet.</div>
      ) : (
        <div className="db-inline-table" role="grid">
          <div className="db-inline-tr db-inline-th-row" role="row" style={rowStyle}>
            <div className="db-inline-th" role="columnheader">
              Name
            </div>
            {displayProps.map((p) => (
              <div key={p.id} className="db-inline-th" role="columnheader">
                {p.name}
              </div>
            ))}
          </div>
          {rows.map((r) => (
            <div key={r.id} className="db-inline-tr" role="row" style={rowStyle}>
              <div className="db-inline-td db-inline-td-title" role="gridcell">
                {r.title || 'Untitled'}
              </div>
              {displayProps.map((p) => (
                <div key={p.id} className="db-inline-td" role="gridcell">
                  <CellDisplay
                    property={p}
                    value={r.values[p.id]}
                    members={members}
                    relationRowTitles={linkTitles}
                    compact
                  />
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
