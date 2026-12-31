import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api } from './api.ts';

type TokenItem = Awaited<ReturnType<typeof api.listTokens>>['items'][number];
type WorkspaceRole = Awaited<ReturnType<typeof api.listTokens>>['role'];

const READ_SCOPES: Array<{ id: string; label: string; desc: string }> = [
  { id: 'workspace:read', label: 'workspace:read', desc: 'Inspect token metadata and workspace info' },
  { id: 'pages:read', label: 'pages:read', desc: 'List and read pages' },
  { id: 'blocks:read', label: 'blocks:read', desc: 'Read page blocks and document content' },
  { id: 'databases:read', label: 'databases:read', desc: 'List, read, and query databases and rows' },
  { id: 'search:read', label: 'search:read', desc: 'Search pages across the workspace' },
];

const WRITE_SCOPES: Array<{ id: string; label: string; desc: string }> = [
  { id: 'pages:write', label: 'pages:write', desc: 'Create and update page titles and icons' },
  { id: 'blocks:write', label: 'blocks:write', desc: 'Replace page document content' },
  { id: 'databases:write', label: 'databases:write', desc: 'Create and update database rows and properties' },
];

const EXPIRY_OPTIONS = [
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days (default)' },
  { days: 180, label: '180 days' },
  { days: 365, label: '365 days' },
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
      <path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3.5 8.5l3 3 6-7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function WarningIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 2.2 14 13H2L8 2.2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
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

function tokenStatus(t: TokenItem): { label: 'Active' | 'Revoked' | 'Expired'; kind: 'active' | 'revoked' | 'expired' } {
  if (t.revokedAt) return { label: 'Revoked', kind: 'revoked' };
  if (t.expiresAt && new Date(t.expiresAt).getTime() <= Date.now()) {
    return { label: 'Expired', kind: 'expired' };
  }
  return { label: 'Active', kind: 'active' };
}

export interface TokensPanelProps {
  workspaceId: string;
  workspaceName: string;
  instanceAdmin?: boolean;
  onClose: () => void;
}

export function TokensPanel({ workspaceId, workspaceName, instanceAdmin = false, onClose }: TokensPanelProps) {
  const [neverExpires, setNeverExpires] = useState(false);
  const [items, setItems] = useState<TokenItem[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [role, setRole] = useState<WorkspaceRole>('viewer');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<Set<string>>(
    () => new Set(['workspace:read', 'pages:read']),
  );
  const [expiresInDays, setExpiresInDays] = useState(90);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const canWrite = role === 'owner' || role === 'admin' || role === 'editor';

  const loadTokens = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listTokens(workspaceId);
      setItems(res.items);
      setIsAdmin(res.isAdmin);
      setRole(res.role);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load API tokens.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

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

  function toggleScope(scopeId: string) {
    setSelectedScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scopeId)) next.delete(scopeId);
      else next.add(scopeId);
      return next;
    });
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError('Enter a name for this token.');
      return;
    }
    if (selectedScopes.size === 0) {
      setFormError('Select at least one scope.');
      return;
    }
    setCreating(true);
    setFormError(null);
    try {
      const created = await api.createToken(workspaceId, {
        name: trimmed,
        scopes: [...selectedScopes],
        expiresInDays,
        ...(instanceAdmin && neverExpires ? { neverExpires: true } : {}),
      });
      setRevealedSecret(created.token);
      setCopied(false);
      setName('');
      setSelectedScopes(new Set(['workspace:read', 'pages:read']));
      setExpiresInDays(90);
      setNeverExpires(false);
      setShowForm(false);
      await loadTokens();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not create token.');
    } finally {
      setCreating(false);
    }
  }

  async function handleCopy() {
    if (!revealedSecret) return;
    try {
      await navigator.clipboard.writeText(revealedSecret);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  async function handleRevoke(tokenId: string) {
    setRevokingId(tokenId);
    setError(null);
    try {
      await api.revokeToken(tokenId);
      setConfirmRevokeId(null);
      await loadTokens();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke token.');
    } finally {
      setRevokingId(null);
    }
  }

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
        aria-labelledby="tokens-dialog-title"
      >
        <div className="tokens-header">
          <div>
            <h2 id="tokens-dialog-title" className="tokens-title">
              API tokens
            </h2>
            <p className="tokens-subtitle">
              Scoped personal tokens for {workspaceName}. Effective access is limited by both token scopes and your current workspace role.
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="tokens-close-btn"
            onClick={onClose}
            aria-label="Close API tokens dialog"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="tokens-body">
          {revealedSecret && (
            <div className="tokens-reveal" role="status" aria-live="polite">
              <div className="tokens-reveal-warn">
                <WarningIcon />
                <span>You will not see this again. Copy and store this token somewhere safe now.</span>
              </div>
              <div className="tokens-reveal-row">
                <code className="tokens-secret-code">{revealedSecret}</code>
                <button type="button" className="tokens-copy-btn" onClick={handleCopy}>
                  {copied ? <CheckIcon /> : <CopyIcon />}
                  <span>{copied ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  className="tokens-dismiss-btn"
                  onClick={() => setRevealedSecret(null)}
                >
                  Done
                </button>
              </div>
            </div>
          )}

          <div className="tokens-toolbar">
            <span className="tokens-count">
              {loading ? 'Loading…' : `${items.length} ${items.length === 1 ? 'token' : 'tokens'}`}
            </span>
            <button
              type="button"
              className="tokens-primary-btn"
              onClick={() => {
                setShowForm((v) => !v);
                setFormError(null);
              }}
            >
              {showForm ? 'Cancel' : 'Create token'}
            </button>
          </div>

          {showForm && (
            <form className="tokens-form" onSubmit={handleCreate}>
              <div className="tokens-field">
                <label htmlFor="token-name-input" className="tokens-label">
                  Token name
                </label>
                <input
                  id="token-name-input"
                  type="text"
                  className="tokens-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. n8n automation"
                  maxLength={100}
                  required
                />
              </div>

              <div className="tokens-scopes-grid">
                <fieldset className="tokens-scope-group">
                  <legend className="tokens-legend">Read scopes</legend>
                  {READ_SCOPES.map((s) => (
                    <label key={s.id} className="tokens-checkbox-row">
                      <input
                        type="checkbox"
                        checked={selectedScopes.has(s.id)}
                        onChange={() => toggleScope(s.id)}
                      />
                      <span className="tokens-checkbox-text">
                        <span className="tokens-scope-name">{s.label}</span>
                        <span className="tokens-scope-desc">{s.desc}</span>
                      </span>
                    </label>
                  ))}
                </fieldset>

                <fieldset className="tokens-scope-group">
                  <legend className="tokens-legend">Write scopes</legend>
                  {!canWrite && (
                    <p className="tokens-role-note">
                      Your current role ({role}) can only create read-only tokens.
                    </p>
                  )}
                  {WRITE_SCOPES.map((s) => (
                    <label
                      key={s.id}
                      className={`tokens-checkbox-row ${!canWrite ? 'disabled' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={canWrite && selectedScopes.has(s.id)}
                        disabled={!canWrite}
                        onChange={() => toggleScope(s.id)}
                      />
                      <span className="tokens-checkbox-text">
                        <span className="tokens-scope-name">{s.label}</span>
                        <span className="tokens-scope-desc">{s.desc}</span>
                      </span>
                    </label>
                  ))}
                </fieldset>
              </div>

              <div className="tokens-field tokens-expiry-field">
                <label htmlFor="token-expiry-select" className="tokens-label">
                  Expires in
                </label>
                <select
                  id="token-expiry-select"
                  className="tokens-select"
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(Number(e.target.value))}
                  disabled={instanceAdmin && neverExpires}
                >
                  {EXPIRY_OPTIONS.map((opt) => (
                    <option key={opt.days} value={opt.days}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                {instanceAdmin && (
                  <label className="tokens-scope-row">
                    <input
                      type="checkbox"
                      checked={neverExpires}
                      onChange={(e) => setNeverExpires(e.target.checked)}
                    />
                    <span className="tokens-scope-name">No end date</span>
                  </label>
                )}
              </div>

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
                  {creating ? 'Creating…' : 'Create token'}
                </button>
              </div>
            </form>
          )}

          {error && <div className="tokens-error">{error}</div>}

          {!loading && items.length === 0 ? (
            <div className="tokens-empty">
              No API tokens yet. Create one to connect scripts, n8n, or other integrations to this workspace.
            </div>
          ) : (
            <div className="tokens-table-wrap">
              <table className="tokens-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    {isAdmin && <th>Owner</th>}
                    <th>Prefix</th>
                    <th>Scopes</th>
                    <th>Last used</th>
                    <th>Expires</th>
                    <th>Status</th>
                    <th className="tokens-col-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((t) => {
                    const st = tokenStatus(t);
                    const isConfirming = confirmRevokeId === t.id;
                    return (
                      <tr key={t.id} className={st.kind !== 'active' ? 'tokens-row-inactive' : ''}>
                        <td className="tokens-cell-name">{t.name}</td>
                        {isAdmin && <td className="tokens-cell-owner">{t.ownerName ?? '—'}</td>}
                        <td>
                          <code className="tokens-prefix">{`jotbury_pat_${t.prefix}…`}</code>
                        </td>
                        <td>
                          <div className="tokens-chips">
                            {t.scopes.map((sc) => (
                              <span key={sc} className="tokens-chip">
                                {sc}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="tokens-cell-date">{formatDate(t.lastUsedAt)}</td>
                        <td className="tokens-cell-date">{formatDate(t.expiresAt)}</td>
                        <td>
                          <span className={`tokens-status tokens-status-${st.kind}`}>{st.label}</span>
                        </td>
                        <td className="tokens-col-actions">
                          {t.revokedAt ? (
                            <span className="tokens-muted">—</span>
                          ) : isConfirming ? (
                            <span className="tokens-confirm-inline">
                              <button
                                type="button"
                                className="tokens-danger-btn"
                                disabled={revokingId === t.id}
                                onClick={() => void handleRevoke(t.id)}
                              >
                                {revokingId === t.id ? 'Revoking…' : 'Confirm revoke'}
                              </button>
                              <button
                                type="button"
                                className="tokens-cancel-inline"
                                disabled={revokingId === t.id}
                                onClick={() => setConfirmRevokeId(null)}
                              >
                                Cancel
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="tokens-revoke-btn"
                              onClick={() => setConfirmRevokeId(t.id)}
                            >
                              Revoke
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
