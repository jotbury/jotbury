// Stream S3 — workspace settings: rename + emoji icon (owner/admin), read-only member
// count and your role, and a danger zone with "Leave workspace" for non-owners.
import { useEffect, useState } from 'react';
import { api, type Workspace, type WorkspaceRole } from './api.ts';
import { CloseIcon } from './icons.tsx';
import './workspace-settings.css';

export function WorkspaceSettings({
  workspace,
  myRole,
  onClose,
  onRenamed,
  onLeftWorkspace,
}: {
  workspace: Workspace;
  myRole: WorkspaceRole;
  onClose: () => void;
  onRenamed: (patch: { name?: string; icon?: string | null }) => void;
  onLeftWorkspace: () => void;
}) {
  const canManage = myRole === 'owner' || myRole === 'admin';
  const isOwner = myRole === 'owner';

  const [name, setName] = useState(workspace.name);
  const [icon, setIcon] = useState(workspace.icon ?? '');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const nameDirty = name.trim() !== workspace.name;
  const iconDirty = icon.trim() !== (workspace.icon ?? '');
  const dirty = canManage && (nameDirty || iconDirty);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const patch: { name?: string; icon?: string | null } = {};
      if (nameDirty) patch.name = name.trim();
      if (iconDirty) patch.icon = icon.trim() === '' ? null : icon.trim();
      const updated = await api.updateWorkspace(workspace.id, patch);
      onRenamed({ name: updated.name, icon: updated.icon });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save workspace settings.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLeave() {
    setLeaving(true);
    setError(null);
    try {
      await api.leaveWorkspace(workspace.id);
      onLeftWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not leave the workspace.');
      setLeaving(false);
      setConfirmLeave(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-dialog members-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ws-settings-title"
      >
        <div className="modal-header">
          <div>
            <h2 id="ws-settings-title">Workspace settings</h2>
            <p className="muted small">{workspace.name}</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close workspace settings">
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="modal-body">
          {error && (
            <div className="members-error" role="alert">
              {error}
            </div>
          )}

          <form onSubmit={handleSave}>
            <section className="members-section">
              <h3>General</h3>
              <label className="ws-settings-label" htmlFor="ws-settings-name">
                Workspace name
              </label>
              <input
                id="ws-settings-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                minLength={1}
                maxLength={100}
                disabled={!canManage}
                aria-describedby="ws-settings-hint"
              />
              <p className="muted small" id="ws-settings-hint">
                {canManage ? '1–100 characters.' : 'Only the owner or an admin can rename this workspace.'}
              </p>

              <label className="ws-settings-label" htmlFor="ws-settings-icon">
                Workspace icon
              </label>
              <div className="ws-settings-icon-row">
                <span className="ws-settings-icon-preview" aria-hidden="true">
                  {icon.trim() || workspace.name.trim().charAt(0).toUpperCase() || 'W'}
                </span>
                <input
                  id="ws-settings-icon"
                  type="text"
                  value={icon}
                  onChange={(e) => setIcon(e.target.value)}
                  maxLength={8}
                  placeholder="🚀"
                  disabled={!canManage}
                  aria-label="Workspace icon (emoji, up to 8 characters)"
                />
              </div>
              <p className="muted small">An emoji, up to 8 characters. Leave empty to use the first letter.</p>

              <div className="ws-settings-actions">
                <button type="submit" disabled={!dirty || busy}>
                  {busy ? 'Saving…' : 'Save changes'}
                </button>
                {saved && !dirty && <span className="muted small" role="status">Saved</span>}
              </div>
            </section>
          </form>

          <section className="members-section">
            <h3>About this workspace</h3>
            <dl className="ws-settings-facts">
              <dt>Members</dt>
              <dd>{workspace.memberCount ?? '—'}</dd>
              <dt>Your role</dt>
              <dd>{myRole}</dd>
            </dl>
          </section>

          {!isOwner && (
            <section className="members-section ws-settings-danger">
              <h3>Danger zone</h3>
              <p className="muted small">
                Leave this workspace. You keep your account and your other workspaces; you lose access to this one
                until someone invites you again.
              </p>
              {!confirmLeave ? (
                <button type="button" className="btn-danger-sm" onClick={() => setConfirmLeave(true)}>
                  Leave workspace
                </button>
              ) : (
                <div className="ws-settings-confirm">
                  <span>Are you sure?</span>
                  <button type="button" className="btn-danger-sm" disabled={leaving} onClick={() => void handleLeave()}>
                    {leaving ? 'Leaving…' : 'Yes, leave'}
                  </button>
                  <button type="button" disabled={leaving} onClick={() => setConfirmLeave(false)}>
                    Cancel
                  </button>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
