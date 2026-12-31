import { useEffect, useState } from 'react';
import { api, type ShareInfo, type SharePermission } from './api.ts';

// In-app share manager. A member who can see a page opens this from the editor
// toolbar to create/update/revoke the page's single public link and to choose
// whether the link is view-only or editable.
export function SharePanel({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  const [info, setInfo] = useState<ShareInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api
      .getShare(pageId)
      .then((s) => live && setInfo(s))
      .catch(() => {})
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [pageId]);

  async function setPermission(p: SharePermission) {
    setBusy(true);
    setError(null);
    try {
      setInfo(await api.createShare(pageId, p));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update sharing');
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    setBusy(true);
    setError(null);
    try {
      await api.revokeShare(pageId);
      setInfo({ shared: false });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to turn off sharing');
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!info?.url) return;
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${info.url}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('Could not copy the link.');
    }
  }

  if (loading) return <div className="share-panel"><p className="muted">Loading…</p></div>;

  const shared = info?.shared ?? false;
  const perm: SharePermission = info?.permission ?? 'view';
  const link = shared && info?.url ? `${window.location.origin}${info.url}` : '';

  return (
    <div className="share-panel">
      <div className="share-panel-head">
        <h3>Share this page</h3>
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
      </div>

      {!shared ? (
        <div>
          <p className="muted">
            This page isn&apos;t shared yet. Pick a permission to create a link anyone with it can use — no Jotbury
            account needed.
          </p>
          <div className="share-perm-row">
            <button type="button" className={perm === 'view' ? 'active' : ''} disabled={busy} onClick={() => void setPermission('view')}>
              👁 Can view
            </button>
            <button type="button" className={perm === 'edit' ? 'active' : ''} disabled={busy} onClick={() => void setPermission('edit')}>
              ✎ Can edit
            </button>
          </div>
          <p className="ai-hint">Choosing one creates the link. You can change it or turn it off anytime.</p>
        </div>
      ) : (
        <div>
          <div className="share-link-row">
            <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Share link" />
            <button type="button" onClick={() => void copy()}>
              {copied ? 'Copied!' : 'Copy link'}
            </button>
          </div>
          <div className="share-perm-row">
            <button type="button" className={perm === 'view' ? 'active' : ''} disabled={busy} onClick={() => void setPermission('view')}>
              👁 Can view
            </button>
            <button type="button" className={perm === 'edit' ? 'active' : ''} disabled={busy} onClick={() => void setPermission('edit')}>
              ✎ Can edit
            </button>
          </div>
          <button type="button" className="danger" disabled={busy} onClick={() => void revoke()}>
            Turn off sharing
          </button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
