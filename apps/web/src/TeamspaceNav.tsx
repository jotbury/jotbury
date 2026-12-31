import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type MoveTargets,
  type PageVisibility,
  type PageWithSpace,
  type Teamspace,
  type TeamspaceMemberItem,
  type TeamspaceRole,
  type WorkspaceMemberItem,
  type WorkspaceRole,
} from './api.ts';
import { ContextMenu } from './ContextMenu.tsx';
import {
  CloseIcon,
  LayersIcon,
  LockIcon,
  MoreHorizontalIcon,
  PlusIcon,
  UsersIcon,
} from './icons.tsx';
import { losesAccessText, moveErrorText, moveParents, otherGuestsRemovedText, privateSections } from './page-rights.ts';

const TS_ROLES: TeamspaceRole[] = ['owner', 'editor', 'commenter', 'viewer'];

export function TeamspaceNav({
  workspaceId,
  myRole,
  teamspaces,
  rootPages,
  renderTree,
  onCreatePageInSpace,
  onOpenNewDatabaseMenu,
  onTeamspacesChanged,
}: {
  workspaceId: string;
  myRole: WorkspaceRole;
  teamspaces: Teamspace[];
  rootPages: PageWithSpace[];
  renderTree: (pages: PageWithSpace[]) => React.ReactNode;
  onCreatePageInSpace: (visibility: PageVisibility, teamspaceId?: string | null) => void;
  onOpenNewDatabaseMenu?: (coords: { top: number; bottom: number; left: number }) => void;
  onTeamspacesChanged: () => Promise<void>;
}) {
  const canManageSpaces = myRole === 'owner' || myRole === 'admin';
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [spaceMenu, setSpaceMenu] = useState<{ ts: Teamspace; x: number; y: number } | null>(null);
  const [showNewDialog, setShowNewDialog] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Teamspace | null>(null);
  const [membersTarget, setMembersTarget] = useState<Teamspace | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { shared: sharedRoots, private: privateRoots } = privateSections(rootPages);
  const workspaceRoots = rootPages.filter(
    (p) => !p.visibility || p.visibility === 'workspace',
  );
  const teamspaceRootsById = (tsId: string) =>
    rootPages.filter((p) => p.visibility === 'teamspace' && p.teamspaceId === tsId);

  const toggleSpace = (key: string) => {
    setCollapsed((cur) => ({ ...cur, [key]: !cur[key] }));
  };

  async function handleDeleteSpace(ts: Teamspace) {
    if (!window.confirm(`Delete teamspace "${ts.name}"? Only empty teamspaces can be deleted.`)) {
      return;
    }
    setError(null);
    try {
      await api.deleteTeamspace(ts.id);
      await onTeamspacesChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete teamspace.');
    }
  }

  return (
    <div className="space-nav">
      {error && (
        <div className="space-nav-error" role="alert">
          <span>{error}</span>
          <button type="button" className="icon-btn" onClick={() => setError(null)} aria-label="Dismiss error">
            <CloseIcon size={12} />
          </button>
        </div>
      )}

      {/* Private section */}
      <div className="space-section">
        <div className="space-section-header">
          <button
            type="button"
            className="space-section-toggle"
            onClick={() => toggleSpace('private')}
            aria-expanded={!collapsed.private}
          >
            <LockIcon size={12} />
            <span>Private</span>
          </button>
          <button
            type="button"
            className="space-action-btn"
            onClick={() => onCreatePageInSpace('private', null)}
            aria-label="New private page"
            title="New private page"
          >
            <PlusIcon size={13} />
          </button>
        </div>
        {!collapsed.private && (
          privateRoots.length > 0 ? (
            renderTree(privateRoots)
          ) : (
            <div className="space-empty">Only visible to you</div>
          )
        )}
      </div>

      {/* Shared private pages */}
      {sharedRoots.length > 0 && (
        <div className="space-section">
          <div className="space-section-header">
            <button
              type="button"
              className="space-section-toggle"
              onClick={() => toggleSpace('shared')}
              aria-expanded={!collapsed.shared}
            >
              <UsersIcon size={12} />
              <span>Shared</span>
            </button>
          </div>
          {!collapsed.shared && renderTree(sharedRoots)}
        </div>
      )}

      {/* Legacy workspace-wide pages */}
      <div className="space-section">
        <div className="space-section-header">
          <span className="space-section-title">Workspace</span>
          <button
            type="button"
            className="space-action-btn"
            onClick={(e) => {
              if (onOpenNewDatabaseMenu) {
                const rect = e.currentTarget.getBoundingClientRect();
                onOpenNewDatabaseMenu({ top: rect.top, bottom: rect.bottom, left: rect.left });
              } else {
                onCreatePageInSpace('workspace', null);
              }
            }}
            aria-label={onOpenNewDatabaseMenu ? 'New database' : 'New workspace page'}
            title={onOpenNewDatabaseMenu ? 'New database' : 'New workspace page'}
          >
            <PlusIcon size={13} />
          </button>
        </div>
        {renderTree(workspaceRoots)}
      </div>

      {/* Teamspaces section */}
      <div className="space-section">
        <div className="space-section-header">
          <span className="space-section-title">Teamspaces</span>
          {canManageSpaces && (
            <button
              type="button"
              className="space-action-btn"
              onClick={() => setShowNewDialog(true)}
              aria-label="New teamspace"
              title="New teamspace"
            >
              <PlusIcon size={13} />
            </button>
          )}
        </div>
        {teamspaces.length === 0 ? (
          <div className="space-empty">
            {canManageSpaces ? 'No teamspaces yet' : 'No teamspaces'}
          </div>
        ) : (
          teamspaces.map((ts) => {
            const isClosed = Boolean(collapsed[ts.id]);
            const pagesInTs = teamspaceRootsById(ts.id);
            const canAddPage =
              ts.myRole === 'owner' ||
              ts.myRole === 'editor' ||
              (canManageSpaces && ts.myRole !== null);
            const canManageThisSpace = canManageSpaces || ts.myRole === 'owner';

            return (
              <div key={ts.id} className="ts-group">
                <div className="ts-row">
                  <button
                    type="button"
                    className="ts-row-toggle"
                    onClick={() => toggleSpace(ts.id)}
                    aria-expanded={!isClosed}
                  >
                    <LayersIcon size={13} />
                    <span className="ts-row-name">{ts.name}</span>
                  </button>
                  <span className="ts-row-actions">
                    {canAddPage && (
                      <button
                        type="button"
                        className="space-action-btn"
                        onClick={() => onCreatePageInSpace('teamspace', ts.id)}
                        aria-label={`New page in ${ts.name}`}
                        title={`New page in ${ts.name}`}
                      >
                        <PlusIcon size={13} />
                      </button>
                    )}
                    {canManageThisSpace && (
                      <button
                        type="button"
                        className="space-action-btn"
                        aria-label={`Manage ${ts.name}`}
                        title={`Manage ${ts.name}`}
                        onClick={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          setSpaceMenu({ ts, x: rect.left, y: rect.bottom + 4 });
                        }}
                      >
                        <MoreHorizontalIcon size={13} />
                      </button>
                    )}
                  </span>
                </div>
                {!isClosed && renderTree(pagesInTs)}
              </div>
            );
          })
        )}
      </div>

      {spaceMenu && (
        <ContextMenu
          x={spaceMenu.x}
          y={spaceMenu.y}
          items={[
            ...(canManageSpaces
              ? [{ id: 'rename', label: 'Rename', onSelect: () => setRenameTarget(spaceMenu.ts) }]
              : []),
            { id: 'members', label: 'Members', onSelect: () => setMembersTarget(spaceMenu.ts) },
            ...(canManageSpaces
              ? [
                  {
                    id: 'delete',
                    label: 'Delete',
                    danger: true,
                    separatorBefore: true,
                    onSelect: () => handleDeleteSpace(spaceMenu.ts),
                  },
                ]
              : []),
          ]}
          onClose={() => setSpaceMenu(null)}
        />
      )}

      {showNewDialog && (
        <NewTeamspaceDialog
          workspaceId={workspaceId}
          onClose={() => setShowNewDialog(false)}
          onCreated={async () => {
            setShowNewDialog(false);
            await onTeamspacesChanged();
          }}
        />
      )}

      {renameTarget && (
        <RenameTeamspaceDialog
          teamspace={renameTarget}
          onClose={() => setRenameTarget(null)}
          onRenamed={async () => {
            setRenameTarget(null);
            await onTeamspacesChanged();
          }}
        />
      )}

      {membersTarget && (
        <TeamspaceMembersDialog
          workspaceId={workspaceId}
          teamspace={membersTarget}
          onClose={() => setMembersTarget(null)}
          onChanged={onTeamspacesChanged}
        />
      )}
    </div>
  );
}

function NewTeamspaceDialog({
  workspaceId,
  onClose,
  onCreated,
}: {
  workspaceId: string;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [defaultRole, setDefaultRole] = useState<TeamspaceRole>('editor');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.createTeamspace(workspaceId, { name: name.trim(), defaultRole });
      await onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create teamspace.');
    } finally {
      setBusy(false);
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
      <form
        className="modal-dialog modal-dialog-sm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-ts-title"
        onSubmit={submit}
      >
        <div className="modal-header">
          <h2 id="new-ts-title">New teamspace</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="modal-body">
          <label className="field-label" htmlFor="new-ts-name">
            Name
          </label>
          <input
            id="new-ts-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Engineering"
            required
            autoFocus
          />
          <label className="field-label" htmlFor="new-ts-role">
            Default role
          </label>
          <select
            id="new-ts-role"
            value={defaultRole}
            onChange={(e) => setDefaultRole(e.target.value as TeamspaceRole)}
          >
            {TS_ROLES.map((r) => (
              <option key={r} value={r}>
                {r[0].toUpperCase() + r.slice(1)}
              </option>
            ))}
          </select>
          {error && <div className="members-error" role="alert">{error}</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? 'Creating…' : 'Create teamspace'}
          </button>
        </div>
      </form>
    </div>
  );
}

function RenameTeamspaceDialog({
  teamspace,
  onClose,
  onRenamed,
}: {
  teamspace: Teamspace;
  onClose: () => void;
  onRenamed: () => Promise<void>;
}) {
  const [name, setName] = useState(teamspace.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.updateTeamspace(teamspace.id, { name: name.trim() });
      await onRenamed();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not rename teamspace.');
    } finally {
      setBusy(false);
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
      <form
        className="modal-dialog modal-dialog-sm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-ts-title"
        onSubmit={submit}
      >
        <div className="modal-header">
          <h2 id="rename-ts-title">Rename teamspace</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="modal-body">
          <label className="field-label" htmlFor="rename-ts-name">
            Name
          </label>
          <input
            id="rename-ts-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            autoFocus
          />
          {error && <div className="members-error" role="alert">{error}</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}

function TeamspaceMembersDialog({
  workspaceId,
  teamspace,
  onClose,
  onChanged,
}: {
  workspaceId: string;
  teamspace: Teamspace;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [tsMembers, setTsMembers] = useState<TeamspaceMemberItem[]>([]);
  const [wsMembers, setWsMembers] = useState<WorkspaceMemberItem[]>([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [selectedRole, setSelectedRole] = useState<TeamspaceRole>(teamspace.defaultRole);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [tm, wm] = await Promise.all([
        api.listTeamspaceMembers(teamspace.id),
        api.listMembers(workspaceId),
      ]);
      setTsMembers(tm);
      setWsMembers(wm);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load members.');
    }
  }, [teamspace.id, workspaceId]);

  useEffect(() => {
    load();
  }, [load]);

  const existingIds = new Set(tsMembers.map((m) => m.userId));
  const candidates = wsMembers.filter((m) => !existingIds.has(m.userId));

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedUserId) return;
    setBusy(true);
    setError(null);
    try {
      await api.upsertTeamspaceMember(teamspace.id, selectedUserId, selectedRole);
      setSelectedUserId('');
      await load();
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add member.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRole(userId: string, role: TeamspaceRole) {
    setError(null);
    try {
      await api.upsertTeamspaceMember(teamspace.id, userId, role);
      setTsMembers((cur) => cur.map((m) => (m.userId === userId ? { ...m, role } : m)));
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update role.');
    }
  }

  async function handleRemove(userId: string) {
    setError(null);
    try {
      await api.removeTeamspaceMember(teamspace.id, userId);
      setTsMembers((cur) => cur.filter((m) => m.userId !== userId));
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove member.');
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
        className="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ts-members-title"
      >
        <div className="modal-header">
          <div>
            <h2 id="ts-members-title">{teamspace.name} members</h2>
            <p className="muted small">Only members of this teamspace can view its pages.</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="modal-body">
          {error && <div className="members-error" role="alert">{error}</div>}
          {candidates.length > 0 && (
            <form className="ts-add-member-form" onSubmit={handleAdd}>
              <select
                value={selectedUserId}
                onChange={(e) => setSelectedUserId(e.target.value)}
                aria-label="Workspace member"
                required
              >
                <option value="">Select workspace member…</option>
                {candidates.map((c) => (
                  <option key={c.userId} value={c.userId}>
                    {c.user.name} ({c.user.email})
                  </option>
                ))}
              </select>
              <select
                value={selectedRole}
                onChange={(e) => setSelectedRole(e.target.value as TeamspaceRole)}
                aria-label="Teamspace role"
              >
                {TS_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r[0].toUpperCase() + r.slice(1)}
                  </option>
                ))}
              </select>
              <button type="submit" className="btn-primary" disabled={busy}>
                Add
              </button>
            </form>
          )}
          <table className="members-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Role</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {tsMembers.map((m) => (
                <tr key={m.userId}>
                  <td>
                    {m.user.name}
                    <div className="muted small">{m.user.email}</div>
                  </td>
                  <td>
                    <select
                      value={m.role}
                      aria-label={`Role for ${m.user.name}`}
                      onChange={(e) => handleRole(m.userId, e.target.value as TeamspaceRole)}
                    >
                      {TS_ROLES.map((r) => (
                        <option key={r} value={r}>
                          {r[0].toUpperCase() + r.slice(1)}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="members-actions-cell">
                    <button
                      type="button"
                      className="btn-ghost-sm"
                      onClick={() => handleRemove(m.userId)}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

export function MovePageSpaceDialog({
  page,
  targets,
  pages,
  teamspaces,
  onClose,
  onMoved,
}: {
  page: PageWithSpace;
  /** The spaces the server accepts this page in. */
  targets: MoveTargets;
  /** Pages already listed in the sidebar; those of the same space can take this page as a sub-page. */
  pages: PageWithSpace[];
  teamspaces: Teamspace[];
  onClose: () => void;
  /** `notice`: something about the move that the person does not know yet. */
  onMoved: (notice: string | null) => Promise<void>;
}) {
  const parents = moveParents(page, pages);
  const spaces = [
    ...(targets.workspace ? [{ value: 'workspace', label: 'Workspace (all members)' }] : []),
    ...(targets.private ? [{ value: 'private', label: 'Private (only you)' }] : []),
    ...teamspaces
      .filter((t) => targets.teamspaceIds.includes(t.id))
      .map((t) => ({ value: `ts:${t.id}`, label: `Teamspace: ${t.name}` })),
  ];
  // Starts on the space the page is in. Someone who may only put it under a page chooses which: nothing is
  // preselected, and the browser asks for a choice (required) on Move.
  const current = page.visibility === 'teamspace' ? `ts:${page.teamspaceId}` : page.visibility;
  const [target, setTarget] = useState<string>(spaces.find((s) => s.value === current)?.value ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const losing = targets.losesAccess ?? { guests: [], invites: [] };
  const warning = target === 'private' ? losesAccessText(losing) : null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    let notice: string | null = null;
    try {
      if (target.startsWith('page:')) {
        await api.movePage(page.id, { parentId: target.slice(5) });
      } else if (target === 'private') {
        notice = otherGuestsRemovedText(losing, await api.movePageSpace(page.id, { visibility: 'private', teamspaceId: null }));
      } else if (target === 'workspace') {
        await api.movePageSpace(page.id, { visibility: 'workspace', teamspaceId: null });
      } else if (target.startsWith('ts:')) {
        await api.movePageSpace(page.id, {
          visibility: 'teamspace',
          teamspaceId: target.slice(3),
        });
      }
      await onMoved(notice);
    } catch (err) {
      setError(moveErrorText(err, 'Could not move page.'));
    } finally {
      setBusy(false);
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
      <form
        className="modal-dialog modal-dialog-sm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="move-space-title"
        onSubmit={submit}
      >
        <div className="modal-header">
          <h2 id="move-space-title">Move “{page.title || 'Untitled'}”</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="modal-body">
          <label className="field-label" htmlFor="move-space-select">
            Destination
          </label>
          <select
            id="move-space-select"
            required
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            {target === '' && <option value="" disabled hidden />}
            {spaces.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
            {parents.length > 0 && (
              <optgroup label="Under a page">
                {parents.map((p) => (
                  <option key={p.id} value={`page:${p.id}`}>
                    {p.title || 'Untitled'}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <p className="muted small">All sub-pages move together and inherit the new access.</p>
          {warning && (
            <p className="small move-loses-access" role="alert">
              {warning}
            </p>
          )}
          {error && <div className="members-error" role="alert">{error}</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? 'Moving…' : warning ? 'Move and remove guests' : 'Move'}
          </button>
        </div>
      </form>
    </div>
  );
}
