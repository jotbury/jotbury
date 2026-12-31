import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  api,
  type ConnectionActivityItem,
  type ConnectionItem,
  type ConnectionKind,
  type ConnectionLevel,
  type ConnectionScope,
  type PageWithSpace,
} from './api.ts';

const KIND_OPTIONS: Array<{ value: ConnectionKind; label: string }> = [
  { value: 'n8n', label: 'n8n workflow' },
  { value: 'ai_agent', label: 'AI agent' },
  { value: 'custom', label: 'Custom integration' },
];

const LEVEL_OPTIONS: Array<{ value: ConnectionLevel; label: string; desc: string }> = [
  {
    value: 'read',
    label: 'Read',
    desc: 'Read-only access to pages, blocks, and search inside the selected scope.',
  },
  {
    value: 'comment',
    label: 'Comment',
    desc: 'Read access plus posting comments on pages inside scope. Cannot edit page content.',
  },
  {
    value: 'suggest',
    label: 'Suggest',
    desc: 'Read access plus proposing document edits as suggestions that an editor must accept.',
  },
  {
    value: 'edit',
    label: 'Edit',
    desc: 'Full write access to create and edit pages inside scope. Blocked when reading untrusted content.',
  },
];

function CloseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"
        stroke="currentColor"
        strokeWidth="1.4"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 8.5l3 3 6-7"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function WarningIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 2.2 14 13H2L8 2.2Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M8 6.2v3.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="8" cy="11.2" r="0.75" fill="currentColor" />
    </svg>
  );
}

function formatDate(iso: string | null): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function connectionStatus(c: ConnectionItem): {
  label: 'Active' | 'Disabled' | 'Revoked';
  kind: 'active' | 'expired' | 'revoked';
} {
  if (c.revokedAt) return { label: 'Revoked', kind: 'revoked' };
  if (!c.enabled) return { label: 'Disabled', kind: 'expired' };
  return { label: 'Active', kind: 'active' };
}

function kindLabel(kind: ConnectionKind): string {
  if (kind === 'n8n') return 'n8n';
  if (kind === 'ai_agent') return 'AI agent';
  return 'Custom';
}

export interface ConnectionsPanelProps {
  workspaceId: string;
  workspaceName: string;
  pages: PageWithSpace[];
  onClose: () => void;
}

export function ConnectionsPanel({
  workspaceId,
  workspaceName,
  pages,
  onClose,
}: ConnectionsPanelProps) {
  const [items, setItems] = useState<ConnectionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<ConnectionKind>('n8n');
  const [level, setLevel] = useState<ConnectionLevel>('read');
  const [readsUntrusted, setReadsUntrusted] = useState(false);
  const [scope, setScope] = useState<ConnectionScope>('workspace');
  const [selectedPageIds, setSelectedPageIds] = useState<Set<string>>(() => new Set());
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [revealed, setRevealed] = useState<{
    token: string;
    signingSecret: string;
    hookPath: string;
  } | null>(null);
  const [copiedField, setCopiedField] = useState<'token' | 'secret' | null>(null);

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmRotateId, setConfirmRotateId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [activityConn, setActivityConn] = useState<ConnectionItem | null>(null);
  const [activityItems, setActivityItems] = useState<ConnectionActivityItem[]>([]);
  const [activityCursor, setActivityCursor] = useState<string | null>(null);
  const [activityLoading, setActivityLoading] = useState(false);
  const [activityError, setActivityError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const loadConnections = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listConnections(workspaceId);
      setItems(res.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load connections.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    void loadConnections();
  }, [loadConnections]);

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    return () => {
      prev?.focus();
    };
  }, []);

  function handleKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  }

  function togglePage(pageId: string) {
    setSelectedPageIds((prev) => {
      const next = new Set(prev);
      if (next.has(pageId)) next.delete(pageId);
      else next.add(pageId);
      return next;
    });
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError('Enter a name for this connection.');
      return;
    }
    if (scope === 'pages' && selectedPageIds.size === 0) {
      setFormError('Select at least one page for a page-scoped connection.');
      return;
    }
    setCreating(true);
    setFormError(null);
    try {
      const effectiveSubmitLevel: ConnectionLevel =
        readsUntrusted && level === 'edit' ? 'suggest' : level;
      const created = await api.createConnection(workspaceId, {
        name: trimmed,
        kind,
        level: effectiveSubmitLevel,
        scope,
        pageIds: scope === 'pages' ? [...selectedPageIds] : undefined,
        readsUntrustedContent: readsUntrusted,
      });
      setRevealed({
        token: created.token,
        signingSecret: created.signingSecret,
        hookPath: created.hookPath,
      });
      setCopiedField(null);
      setName('');
      setKind('n8n');
      setLevel('read');
      setReadsUntrusted(false);
      setScope('workspace');
      setSelectedPageIds(new Set());
      setShowForm(false);
      await loadConnections();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not create connection.');
    } finally {
      setCreating(false);
    }
  }

  async function handleCopy(field: 'token' | 'secret', value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField(null), 2000);
    } catch {
      setCopiedField(null);
    }
  }

  async function handleRevoke(connectionId: string) {
    setBusyId(connectionId);
    setError(null);
    try {
      await api.revokeConnection(connectionId);
      setConfirmRevokeId(null);
      await loadConnections();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke connection.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleRotate(connectionId: string) {
    setBusyId(connectionId);
    setError(null);
    try {
      const rotated = await api.rotateConnection(connectionId);
      setConfirmRotateId(null);
      setRevealed({
        token: rotated.token,
        signingSecret: rotated.signingSecret,
        hookPath: rotated.hookPath,
      });
      setCopiedField(null);
      await loadConnections();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not rotate connection credentials.');
    } finally {
      setBusyId(null);
    }
  }

  async function loadActivity(conn: ConnectionItem, cursor?: string) {
    setActivityConn(conn);
    setActivityLoading(true);
    setActivityError(null);
    try {
      const res = await api.listConnectionActivity(conn.id, { limit: 25, cursor });
      setActivityItems((prev) => (cursor ? [...prev, ...res.items] : res.items));
      setActivityCursor(res.nextCursor);
    } catch (err) {
      setActivityError(err instanceof Error ? err.message : 'Could not load activity.');
    } finally {
      setActivityLoading(false);
    }
  }

  const selectedLevelInfo =
    LEVEL_OPTIONS.find((opt) => opt.value === (readsUntrusted && level === 'edit' ? 'suggest' : level)) ??
    LEVEL_OPTIONS[0];

  return (
    <div
      className="tokens-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        className="tokens-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="connections-dialog-title"
      >
        <div className="tokens-header">
          <div>
            <h2 id="connections-dialog-title" className="tokens-title">
              Connections
            </h2>
            <p className="tokens-subtitle">
              External integrations and AI agents for {workspaceName}. Effective access is the intersection of the creator’s access, the connection’s scope, and its permission level.
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="tokens-close-btn"
            onClick={onClose}
            aria-label="Close connections dialog"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="tokens-body">
          {revealed && (
            <div className="tokens-reveal" role="status" aria-live="polite">
              <div className="tokens-reveal-warn">
                <WarningIcon />
                <span>
                  You will not see these secrets again. Copy and store both the API token and the inbound hook signing secret now.
                </span>
              </div>
              <div className="tokens-reveal-row">
                <span className="tokens-label">API token</span>
                <code className="tokens-secret-code">{revealed.token}</code>
                <button
                  type="button"
                  className="tokens-copy-btn"
                  onClick={() => void handleCopy('token', revealed.token)}
                >
                  {copiedField === 'token' ? <CheckIcon /> : <CopyIcon />}
                  <span>{copiedField === 'token' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <div className="tokens-reveal-row">
                <span className="tokens-label">Hook secret</span>
                <code className="tokens-secret-code">{revealed.signingSecret}</code>
                <button
                  type="button"
                  className="tokens-copy-btn"
                  onClick={() => void handleCopy('secret', revealed.signingSecret)}
                >
                  {copiedField === 'secret' ? <CheckIcon /> : <CopyIcon />}
                  <span>{copiedField === 'secret' ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  className="tokens-dismiss-btn"
                  onClick={() => setRevealed(null)}
                >
                  Done
                </button>
              </div>
              <p className="tokens-role-note">
                Inbound trigger endpoint: <code>{revealed.hookPath}</code>
              </p>
            </div>
          )}

          <div className="tokens-toolbar">
            <span className="tokens-count">
              {loading
                ? 'Loading…'
                : `${items.length} ${items.length === 1 ? 'connection' : 'connections'}`}
            </span>
            <button
              type="button"
              className="tokens-primary-btn"
              onClick={() => {
                setShowForm((v) => !v);
                setFormError(null);
              }}
            >
              {showForm ? 'Cancel' : 'Create connection'}
            </button>
          </div>

          {showForm && (
            <form className="tokens-form" onSubmit={handleCreate}>
              <div className="tokens-field">
                <label htmlFor="conn-name-input" className="tokens-label">
                  Connection name
                </label>
                <input
                  id="conn-name-input"
                  type="text"
                  className="tokens-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Daily digest n8n workflow"
                  maxLength={100}
                  required
                />
              </div>

              <div className="tokens-scopes-grid">
                <div className="tokens-field">
                  <label htmlFor="conn-kind-select" className="tokens-label">
                    Kind
                  </label>
                  <select
                    id="conn-kind-select"
                    className="tokens-select"
                    value={kind}
                    onChange={(e) => setKind(e.target.value as ConnectionKind)}
                  >
                    {KIND_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="tokens-field">
                  <label htmlFor="conn-level-select" className="tokens-label">
                    Permission level
                  </label>
                  <select
                    id="conn-level-select"
                    className="tokens-select"
                    value={readsUntrusted && level === 'edit' ? 'suggest' : level}
                    onChange={(e) => setLevel(e.target.value as ConnectionLevel)}
                  >
                    {LEVEL_OPTIONS.map((opt) => (
                      <option
                        key={opt.value}
                        value={opt.value}
                        disabled={readsUntrusted && opt.value === 'edit'}
                      >
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <p className="tokens-role-note">{selectedLevelInfo.desc}</p>
                </div>
              </div>

              <label className="tokens-checkbox-row">
                <input
                  type="checkbox"
                  checked={readsUntrusted}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setReadsUntrusted(checked);
                    if (checked && level === 'edit') {
                      setLevel('suggest');
                    }
                  }}
                />
                <span className="tokens-checkbox-text">
                  <span className="tokens-scope-name">Reads untrusted content</span>
                  <span className="tokens-scope-desc">
                    Forces Suggest level so this connection cannot silently overwrite pages.
                  </span>
                </span>
              </label>

              <div className="tokens-field">
                <label htmlFor="conn-scope-select" className="tokens-label">
                  Scope
                </label>
                <select
                  id="conn-scope-select"
                  className="tokens-select"
                  value={scope}
                  onChange={(e) => setScope(e.target.value as ConnectionScope)}
                >
                  <option value="workspace">Entire workspace (within creator’s visibility)</option>
                  <option value="pages">Specific page subtrees</option>
                </select>
              </div>

              {scope === 'pages' && (
                <fieldset className="tokens-scope-group">
                  <legend className="tokens-legend">Allowed root pages (includes sub-pages)</legend>
                  {pages.length === 0 ? (
                    <p className="tokens-role-note">No pages available in this workspace.</p>
                  ) : (
                    pages.map((p) => (
                      <label key={p.id} className="tokens-checkbox-row">
                        <input
                          type="checkbox"
                          checked={selectedPageIds.has(p.id)}
                          onChange={() => togglePage(p.id)}
                        />
                        <span className="tokens-checkbox-text">
                          <span className="tokens-scope-name">{p.title || 'Untitled'}</span>
                        </span>
                      </label>
                    ))
                  )}
                </fieldset>
              )}

              {formError && <div className="tokens-error">{formError}</div>}

              <div className="tokens-form-actions">
                <button
                  type="button"
                  onClick={() => {
                    setShowForm(false);
                    setFormError(null);
                  }}
                >
                  Cancel
                </button>
                <button type="submit" className="tokens-primary-btn" disabled={creating}>
                  {creating ? 'Creating…' : 'Create connection'}
                </button>
              </div>
            </form>
          )}

          {error && <div className="tokens-error">{error}</div>}

          {!loading && items.length === 0 ? (
            <div className="tokens-empty">
              No connections yet. Create one to grant scoped, auditable access to n8n workflows, scripts, or AI agents.
            </div>
          ) : (
            <div className="tokens-table-wrap">
              <table className="tokens-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Kind</th>
                    <th>Level</th>
                    <th>Scope</th>
                    <th>Token</th>
                    <th>Last used</th>
                    <th>Status</th>
                    <th className="tokens-col-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((c) => {
                    const st = connectionStatus(c);
                    const isRevoking = confirmRevokeId === c.id;
                    const isRotating = confirmRotateId === c.id;
                    const isBusy = busyId === c.id;
                    return (
                      <tr key={c.id} className={st.kind !== 'active' ? 'tokens-row-inactive' : ''}>
                        <td className="tokens-cell-name">{c.name}</td>
                        <td>{kindLabel(c.kind)}</td>
                        <td>
                          <div className="tokens-chips">
                            <span className="tokens-chip">{c.effectiveLevel}</span>
                            {c.readsUntrustedContent && (
                              <span className="tokens-chip">untrusted-safe</span>
                            )}
                          </div>
                        </td>
                        <td>
                          {c.scope === 'workspace'
                            ? 'Workspace'
                            : `${c.pageIds.length} ${c.pageIds.length === 1 ? 'page' : 'pages'}`}
                        </td>
                        <td>
                          <code className="tokens-prefix">{`jotbury_pat_${c.tokenPrefix}…`}</code>
                        </td>
                        <td className="tokens-cell-date">{formatDate(c.lastUsedAt)}</td>
                        <td>
                          <span className={`tokens-status tokens-status-${st.kind}`}>
                            {st.label}
                          </span>
                        </td>
                        <td className="tokens-col-actions">
                          <span className="tokens-confirm-inline">
                            <button
                              type="button"
                              className="tokens-cancel-inline"
                              onClick={() => void loadActivity(c)}
                            >
                              Activity
                            </button>
                            {!c.revokedAt &&
                              (isRotating ? (
                                <>
                                  <button
                                    type="button"
                                    className="tokens-primary-btn"
                                    disabled={isBusy}
                                    onClick={() => void handleRotate(c.id)}
                                  >
                                    {isBusy ? 'Rotating…' : 'Confirm rotate'}
                                  </button>
                                  <button
                                    type="button"
                                    className="tokens-cancel-inline"
                                    disabled={isBusy}
                                    onClick={() => setConfirmRotateId(null)}
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : isRevoking ? (
                                <>
                                  <button
                                    type="button"
                                    className="tokens-danger-btn"
                                    disabled={isBusy}
                                    onClick={() => void handleRevoke(c.id)}
                                  >
                                    {isBusy ? 'Revoking…' : 'Confirm revoke'}
                                  </button>
                                  <button
                                    type="button"
                                    className="tokens-cancel-inline"
                                    disabled={isBusy}
                                    onClick={() => setConfirmRevokeId(null)}
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="tokens-cancel-inline"
                                    onClick={() => {
                                      setConfirmRotateId(c.id);
                                      setConfirmRevokeId(null);
                                    }}
                                  >
                                    Rotate
                                  </button>
                                  <button
                                    type="button"
                                    className="tokens-revoke-btn"
                                    onClick={() => {
                                      setConfirmRevokeId(c.id);
                                      setConfirmRotateId(null);
                                    }}
                                  >
                                    Revoke
                                  </button>
                                </>
                              ))}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {activityConn && (
            <div className="tokens-form" style={{ marginTop: 16 }}>
              <div className="tokens-toolbar">
                <span className="tokens-label">Activity for {activityConn.name}</span>
                <button
                  type="button"
                  className="tokens-cancel-inline"
                  onClick={() => {
                    setActivityConn(null);
                    setActivityItems([]);
                    setActivityCursor(null);
                  }}
                >
                  Close activity
                </button>
              </div>
              {activityError && <div className="tokens-error">{activityError}</div>}
              {activityItems.length === 0 && !activityLoading ? (
                <p className="tokens-role-note">No recorded actions for this connection yet.</p>
              ) : (
                <div className="tokens-table-wrap">
                  <table className="tokens-table">
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>Action</th>
                        <th>Target</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activityItems.map((row) => (
                        <tr key={row.id}>
                          <td className="tokens-cell-date">{formatDateTime(row.createdAt)}</td>
                          <td>
                            <span className="tokens-chip">{row.action}</span>
                          </td>
                          <td>
                            {row.targetType ? `${row.targetType}: ${row.targetId ?? '—'}` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {activityCursor && (
                <div className="tokens-form-actions">
                  <button
                    type="button"
                    disabled={activityLoading}
                    onClick={() => void loadActivity(activityConn, activityCursor)}
                  >
                    {activityLoading ? 'Loading…' : 'Load more'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
