import { useEffect, useState } from 'react';
import {
  api,
  type InstantiateTemplateResponse,
  type TemplateDetail,
  type TemplateListItem,
  type WorkspaceRole,
} from '../api.ts';
import {
  CloseIcon,
  DatabaseIcon,
  TemplateIcon,
  ViewTypeIcon,
} from './icons.tsx';
import { canEditRole } from './utils.ts';
import './databases.css';

const CATEGORY_LABELS: Record<string, string> = {
  project_management: 'Project management',
  personal: 'Personal',
  product: 'Product',
  engineering: 'Engineering',
  operations: 'Operations',
  docs: 'Docs',
};

export function TemplateGallery({
  workspaceId,
  myRole,
  onInstantiated,
  onClose,
}: {
  workspaceId: string;
  myRole: WorkspaceRole | undefined;
  onInstantiated: (result: InstantiateTemplateResponse) => Promise<void> | void;
  onClose: () => void;
}) {
  const canEdit = canEditRole(myRole);
  const [templates, setTemplates] = useState<TemplateListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TemplateDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [includeSamples, setIncludeSamples] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .listTemplates()
      .then((items) => {
        if (cancelled) return;
        setTemplates(items);
        if (items.length > 0) setSelectedId(items[0].id);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load templates.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    api
      .getTemplate(selectedId)
      .then((d) => {
        if (!cancelled) setDetail(d);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  async function handleInstantiate() {
    if (!selectedId || !canEdit || busy) return;
    setBusy(true);
    setError(null);
    try {
      const idempotencyKey = crypto.randomUUID();
      const res = await api.instantiateTemplate(
        workspaceId,
        selectedId,
        { includeSamples },
        idempotencyKey,
      );
      await onInstantiated(res);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not create databases from this template. Please try again.',
      );
      setBusy(false);
    }
  }

  return (
    <div
      className="db-modal-backdrop"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="db-template-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="db-tpl-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="db-template-head">
          <div className="db-template-head-title">
            <TemplateIcon size={17} />
            <h2 id="db-tpl-title">Templates</h2>
          </div>
          <button
            type="button"
            className="db-icon-btn"
            aria-label="Close templates"
            disabled={busy}
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        {error && (
          <div className="db-banner-error" role="alert">
            {error}
          </div>
        )}

        <div className="db-template-body">
          <div className="db-template-list" role="listbox" aria-label="Available templates">
            {loading ? (
              <div className="db-template-skeleton">
                <div className="db-skeleton-line" />
                <div className="db-skeleton-line" />
              </div>
            ) : templates.length === 0 ? (
              <div className="db-popover-empty">No templates available.</div>
            ) : (
              templates.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="option"
                  aria-selected={selectedId === t.id}
                  className={`db-template-item ${selectedId === t.id ? 'active' : ''}`}
                  onClick={() => setSelectedId(t.id)}
                >
                  <div className="db-template-item-icon">
                    <DatabaseIcon size={16} />
                  </div>
                  <div className="db-template-item-meta">
                    <div className="db-template-item-name">{t.name}</div>
                    <div className="db-template-item-sub">
                      {CATEGORY_LABELS[t.category] ?? t.category} ·{' '}
                      {t.databaseCount === 1
                        ? '1 database'
                        : `${t.databaseCount} databases`}
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>

          <div className="db-template-preview">
            {detailLoading ? (
              <div className="db-template-skeleton">
                <div className="db-skeleton-line" />
                <div className="db-skeleton-line" />
                <div className="db-skeleton-line" />
              </div>
            ) : detail ? (
              <>
                <h3 className="db-template-preview-title">{detail.name}</h3>
                <p className="db-template-preview-desc">{detail.description}</p>

                <div className="db-template-creates">
                  <div className="db-template-section-label">What this creates</div>
                  {detail.databases.map((db) => (
                    <div key={db.key} className="db-template-db-card">
                      <div className="db-template-db-name">
                        <DatabaseIcon size={14} />
                        <span>{db.name}</span>
                      </div>
                      {db.description && (
                        <p className="db-template-db-desc">{db.description}</p>
                      )}
                      <div className="db-template-views-row">
                        {db.views.map((v) => (
                          <span key={v.key} className="db-template-view-chip">
                            <ViewTypeIcon type={v.type} size={12} />
                            <span>{v.name}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                  {detail.relations.length > 0 && (
                    <div className="db-template-meta-note">
                      Includes {detail.relations.length}{' '}
                      {detail.relations.length === 1 ? 'linked relation' : 'linked relations'}
                      {detail.rollups.length > 0
                        ? ` and ${detail.rollups.length} ${detail.rollups.length === 1 ? 'rollup' : 'rollups'}`
                        : ''}
                      .
                    </div>
                  )}
                </div>

                <div className="db-template-footer">
                  {detail.sampleRowCount > 0 && (
                    <label className="db-checkbox-label">
                      <input
                        type="checkbox"
                        checked={includeSamples}
                        disabled={busy || !canEdit}
                        onChange={(e) => setIncludeSamples(e.target.checked)}
                      />
                      <span>Include {detail.sampleRowCount} sample rows</span>
                    </label>
                  )}

                  {canEdit ? (
                    <button
                      type="button"
                      className="db-btn-primary"
                      disabled={busy}
                      onClick={() => void handleInstantiate()}
                    >
                      {busy ? 'Creating…' : 'Use template'}
                    </button>
                  ) : (
                    <span className="db-readonly-note">
                      Editors and admins can create from templates.
                    </span>
                  )}
                </div>
              </>
            ) : (
              <div className="db-popover-empty">Select a template to see what it creates.</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
