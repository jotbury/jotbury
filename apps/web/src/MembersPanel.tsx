import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  api,
  type AdminAccountItem,
  type CreatedInvite,
  type GuestRosterEntry,
  type PendingInvite,
  type WorkspaceMemberItem,
  type WorkspaceRole,
} from './api.ts';
import { CloseIcon, CopyIcon } from './icons.tsx';
import { guestRoleLabel } from '@jotbury/shared';

const ALL_ROLES: WorkspaceRole[] = ['owner', 'admin', 'editor', 'commenter', 'viewer'];

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function resolveInviteUrl(link: string | null, invitePath: string | null): string | null {
  if (link) return link;
  return invitePath ? `${window.location.origin}${invitePath}` : null;
}

export function MembersPanel({
  workspaceId,
  workspaceName,
  currentUserId,
  myRole,
  instanceAdmin = false,
  onClose,
  onLeftWorkspace,
}: {
  workspaceId: string;
  workspaceName: string;
  currentUserId: string;
  myRole: WorkspaceRole;
  instanceAdmin?: boolean;
  onClose: () => void;
  onLeftWorkspace: () => void;
}) {
  const canManage = myRole === 'owner' || myRole === 'admin';
  const isOwner = myRole === 'owner';

  const [members, setMembers] = useState<WorkspaceMemberItem[]>([]);
  const [invites, setInvites] = useState<PendingInvite[]>([]);
  // Guests (server flag JOTBURY_GUESTS): null while unknown or when guests are off (the roster route 404s).
  const [guests, setGuests] = useState<GuestRosterEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [invName, setInvName] = useState('');
  const [invEmail, setInvEmail] = useState('');
  const [invRole, setInvRole] = useState<WorkspaceRole>('editor');
  const [invBusy, setInvBusy] = useState(false);
  const [acctName, setAcctName] = useState('');
  const [acctEmail, setAcctEmail] = useState('');
  const [acctBusy, setAcctBusy] = useState(false);
  const [lastInvite, setLastInvite] = useState<CreatedInvite | null>(null);
  const lastInviteUrl = lastInvite ? resolveInviteUrl(lastInvite.link, lastInvite.invitePath) : null;
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  // Removing a guest drops every grant they hold here and cannot be undone: it asks first, like member removal.
  const [confirmRemoveGuestId, setConfirmRemoveGuestId] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [accounts, setAccounts] = useState<AdminAccountItem[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [acctBusyId, setAcctBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmDeleteEmail, setConfirmDeleteEmail] = useState('');

  const loadAccounts = useCallback(async () => {
    if (!instanceAdmin) {
      setAccounts([]);
      return;
    }
    setAccountsLoading(true);
    try {
      const list = await api.listAdminAccounts();
      setAccounts(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load accounts.');
    } finally {
      setAccountsLoading(false);
    }
  }, [instanceAdmin]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const mList = await api.listMembers(workspaceId);
      setMembers(mList);
      if (canManage) {
        const iList = await api.listInvites(workspaceId);
        setInvites(iList);
        setGuests(await api.listGuests(workspaceId).then((r) => r.guests, () => null));
      } else {
        setInvites([]);
        setGuests(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load members.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, canManage]);

  useEffect(() => {
    load();
    loadAccounts();
  }, [load, loadAccounts]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const ownerCount = members.filter((m) => m.role === 'owner').length;
  const isSoleOwner = isOwner && ownerCount <= 1;

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInvBusy(true);
    try {
      const created = await api.createInvite(workspaceId, {
        email: invEmail.trim(),
        name: invName.trim() || undefined,
        role: invRole,
      });
      setLastInvite(created);
      setInvName('');
      setInvEmail('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create invite.');
    } finally {
      setInvBusy(false);
    }
  }

  async function handleAccountInvite(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setAcctBusy(true);
    try {
      const created = await api.createInvite(workspaceId, {
        email: acctEmail.trim(),
        name: acctName.trim() || undefined,
        kind: 'account',
      });
      setLastInvite(created);
      setAcctName('');
      setAcctEmail('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create invite.');
    } finally {
      setAcctBusy(false);
    }
  }

  async function handleRoleChange(userId: string, role: WorkspaceRole) {
    setError(null);
    setBusyId(userId);
    try {
      await api.updateMemberRole(workspaceId, userId, role);
      setMembers((cur) => cur.map((m) => (m.userId === userId ? { ...m, role } : m)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update role.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleRemove(userId: string) {
    setError(null);
    setBusyId(userId);
    try {
      await api.removeMember(workspaceId, userId);
      setConfirmRemoveId(null);
      setMembers((cur) => cur.filter((m) => m.userId !== userId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove member.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleRevokeInvite(inviteId: string) {
    setError(null);
    setBusyId(inviteId);
    try {
      await api.revokeInvite(workspaceId, inviteId);
      setInvites((cur) => cur.filter((i) => i.id !== inviteId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke invite.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleRemoveGuest(userId: string) {
    setError(null);
    setBusyId(userId);
    try {
      await api.removeGuest(workspaceId, userId);
      setGuests((cur) => (cur ? cur.filter((g) => g.userId !== userId) : cur));
      setConfirmRemoveGuestId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove guest.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleResendInvite(inviteId: string) {
    setError(null);
    setBusyId(inviteId);
    try {
      const res = await api.resendInvite(workspaceId, inviteId);
      if (!res.emailSent && res.emailReason) {
        setError(
          res.linkWithheld
            ? `The email was not sent (${res.emailReason}). Ask an instance admin: they can copy the invite link from the pending invites list.`
            : `Invite link is active, but email was not sent (${res.emailReason}). Copy the link instead.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resend invite.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleLeave() {
    setError(null);
    setBusyId('leave');
    try {
      await api.leaveWorkspace(workspaceId);
      onLeftWorkspace();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not leave workspace.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDisableAccount(id: string) {
    setError(null);
    setAcctBusyId(id);
    try {
      await api.disableAdminAccount(id);
      await loadAccounts();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not disable account.');
    } finally {
      setAcctBusyId(null);
    }
  }

  async function handleEnableAccount(id: string) {
    setError(null);
    setAcctBusyId(id);
    try {
      await api.enableAdminAccount(id);
      setConfirmDeleteId((cur) => (cur === id ? null : cur));
      await loadAccounts();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not enable account.');
    } finally {
      setAcctBusyId(null);
    }
  }

  async function handleDeleteAccount(id: string) {
    setError(null);
    setAcctBusyId(id);
    try {
      await api.deleteAdminAccount(id, confirmDeleteEmail.trim());
      setConfirmDeleteId(null);
      setConfirmDeleteEmail('');
      await Promise.all([load(), loadAccounts()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete account.');
    } finally {
      setAcctBusyId(null);
    }
  }

  async function copyText(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
    } catch {
      setError('Could not copy link to clipboard.');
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
        aria-labelledby="members-dialog-title"
      >
        <div className="modal-header">
          <div>
            <h2 id="members-dialog-title">Members</h2>
            <p className="muted small">{workspaceName}</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close members dialog">
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="modal-body">
          {error && (
            <div className="members-error" role="alert">
              {error}
            </div>
          )}

          {canManage && (
            <section className="members-section">
              <h3>Share this workspace</h3>
              <p className="muted small">They join this workspace only.</p>
              <form className="invite-form" onSubmit={handleInvite}>
                <input
                  type="text"
                  value={invName}
                  onChange={(e) => setInvName(e.target.value)}
                  placeholder="Name"
                  aria-label="Invitee name"
                />
                <input
                  type="email"
                  value={invEmail}
                  onChange={(e) => setInvEmail(e.target.value)}
                  placeholder="Email address"
                  aria-label="Invitee email"
                  required
                />
                <select
                  value={invRole}
                  onChange={(e) => setInvRole(e.target.value as WorkspaceRole)}
                  aria-label="Invite role"
                >
                  {ALL_ROLES.map((r) => {
                    const disabled = r === 'owner' && !isOwner;
                    return (
                      <option
                        key={r}
                        value={r}
                        disabled={disabled}
                        title={disabled ? 'Only workspace owners can assign owner role' : undefined}
                      >
                        {r[0].toUpperCase() + r.slice(1)}
                      </option>
                    );
                  })}
                </select>
                <button type="submit" className="btn-primary" disabled={invBusy}>
                  {invBusy ? 'Sending…' : 'Invite'}
                </button>
              </form>
            </section>
          )}

          {canManage && instanceAdmin && (
            <section className="members-section">
              <h3>Invite a new person with their own workspace</h3>
              <p className="muted small">
                They get their own account and workspace. They are not added to this one.
              </p>
              <form className="invite-form" onSubmit={handleAccountInvite}>
                <input
                  type="text"
                  value={acctName}
                  onChange={(e) => setAcctName(e.target.value)}
                  placeholder="Name"
                  aria-label="New person name"
                />
                <input
                  type="email"
                  value={acctEmail}
                  onChange={(e) => setAcctEmail(e.target.value)}
                  placeholder="Email address"
                  aria-label="New person email"
                  required
                />
                <button type="submit" className="btn-primary" disabled={acctBusy}>
                  {acctBusy ? 'Sending…' : 'Send invite'}
                </button>
              </form>
            </section>
          )}

          {instanceAdmin && (
            <section className="members-section">
              <h3>Accounts on this Jotbury</h3>
              {accountsLoading ? (
                <p className="muted small">Loading…</p>
              ) : (
                <table className="members-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Email</th>
                      <th>Status</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {accounts.map((acct) => {
                      const canAct = !acct.isInstanceAdmin && acct.id !== currentUserId;
                      const isConfirmingDelete = confirmDeleteId === acct.id;
                      return (
                        <Fragment key={acct.id}>
                          <tr>
                            <td>
                              {acct.name}
                              {acct.id === currentUserId && <span className="role-chip">You</span>}
                            </td>
                            <td className="muted">{acct.email}</td>
                            <td>{acct.disabled ? 'Disabled' : 'Active'}</td>
                            <td className="members-actions-cell">
                              {canAct && !acct.disabled && (
                                <button
                                  type="button"
                                  className="btn-ghost-sm"
                                  disabled={acctBusyId === acct.id}
                                  onClick={() => handleDisableAccount(acct.id)}
                                >
                                  Disable
                                </button>
                              )}
                              {canAct && acct.disabled && (
                                <>
                                  <button
                                    type="button"
                                    className="btn-ghost-sm"
                                    disabled={acctBusyId === acct.id}
                                    onClick={() => handleEnableAccount(acct.id)}
                                  >
                                    Enable
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-danger-sm"
                                    disabled={acctBusyId === acct.id}
                                    onClick={() => {
                                      setConfirmDeleteId(acct.id);
                                      setConfirmDeleteEmail('');
                                    }}
                                  >
                                    Delete forever
                                  </button>
                                </>
                              )}
                            </td>
                          </tr>
                          {canAct && acct.disabled && isConfirmingDelete && (
                            <tr>
                              <td colSpan={4}>
                                <div className="inline-confirm">
                                  <span className="muted small">
                                    This permanently deletes the account, their own workspace, its pages and uploaded images. It cannot be undone.
                                  </span>
                                  <input
                                    type="email"
                                    value={confirmDeleteEmail}
                                    onChange={(e) => setConfirmDeleteEmail(e.target.value)}
                                    placeholder={acct.email}
                                    aria-label={`Confirm email for ${acct.name}`}
                                  />
                                  <button
                                    type="button"
                                    className="btn-danger-sm"
                                    disabled={
                                      acctBusyId === acct.id ||
                                      confirmDeleteEmail.trim().toLowerCase() !== acct.email.toLowerCase()
                                    }
                                    onClick={() => handleDeleteAccount(acct.id)}
                                  >
                                    Delete forever
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-ghost-sm"
                                    onClick={() => {
                                      setConfirmDeleteId(null);
                                      setConfirmDeleteEmail('');
                                    }}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </section>
          )}

          {lastInvite && (
            <div className="invite-created-banner">
              <div className="invite-created-info">
                <strong>Invite created for {lastInvite.email}</strong>
                <span className="muted small">
                  {lastInvite.linkWithheld
                    ? lastInvite.emailSent
                      ? "Invite sent. The link goes only to the invitee's email; if they already use Jotbury they will also see it in their Inbox."
                      : 'The email could not be sent. Ask an instance admin: they can copy the invite link from the pending invites list.'
                    : lastInvite.emailSent
                      ? 'Email sent. You can also copy the invite link:'
                      : 'Mail is not configured or skipped. Share this link directly:'}
                </span>
                {lastInviteUrl && <code className="invite-link-code">{lastInviteUrl}</code>}
              </div>
              {lastInviteUrl && (
                <button type="button" className="btn-secondary" onClick={() => copyText('last-invite', lastInviteUrl)}>
                  <CopyIcon size={14} />
                  <span>{copiedId === 'last-invite' ? 'Copied' : 'Copy link'}</span>
                </button>
              )}
            </div>
          )}

          <section className="members-section">
            <h3>Workspace members ({members.length})</h3>
            {loading ? (
              <p className="muted small">Loading…</p>
            ) : (
              <table className="members-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th>Role</th>
                    {canManage && <th aria-label="Actions" />}
                  </tr>
                </thead>
                <tbody>
                  {members.map((m) => {
                    const targetIsOwner = m.role === 'owner';
                    const targetIsLastOwner = targetIsOwner && ownerCount <= 1;
                    const cannotEditTarget =
                      !canManage || (targetIsOwner && !isOwner) || targetIsLastOwner;
                    const roleTooltip = targetIsLastOwner
                      ? 'The last owner cannot be demoted'
                      : targetIsOwner && !isOwner
                        ? 'Admins cannot change an owner'
                        : undefined;
                    const canRemoveTarget =
                      canManage && !targetIsLastOwner && !(targetIsOwner && !isOwner) && m.userId !== currentUserId;

                    return (
                      <tr key={m.userId}>
                        <td>
                          {m.user.name}
                          {m.userId === currentUserId && <span className="role-chip">You</span>}
                        </td>
                        <td className="muted">{m.user.email}</td>
                        <td>
                          {canManage ? (
                            <select
                              value={m.role}
                              disabled={cannotEditTarget || busyId === m.userId}
                              title={roleTooltip}
                              aria-label={`Role for ${m.user.name}`}
                              onChange={(e) =>
                                handleRoleChange(m.userId, e.target.value as WorkspaceRole)
                              }
                            >
                              {ALL_ROLES.map((r) => {
                                const optDisabled = r === 'owner' && !isOwner;
                                return (
                                  <option
                                    key={r}
                                    value={r}
                                    disabled={optDisabled}
                                    title={optDisabled ? 'Only owners can grant owner' : undefined}
                                  >
                                    {r[0].toUpperCase() + r.slice(1)}
                                  </option>
                                );
                              })}
                            </select>
                          ) : (
                            <span className="role-chip">
                              {m.role[0].toUpperCase() + m.role.slice(1)}
                            </span>
                          )}
                        </td>
                        {canManage && (
                          <td className="members-actions-cell">
                            {canRemoveTarget ? (
                              confirmRemoveId === m.userId ? (
                                <span className="inline-confirm">
                                  <button
                                    type="button"
                                    className="btn-danger-sm"
                                    disabled={busyId === m.userId}
                                    onClick={() => handleRemove(m.userId)}
                                  >
                                    Confirm
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-ghost-sm"
                                    onClick={() => setConfirmRemoveId(null)}
                                  >
                                    Cancel
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="btn-ghost-sm"
                                  onClick={() => setConfirmRemoveId(m.userId)}
                                >
                                  Remove
                                </button>
                              )
                            ) : null}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>

          {canManage && (
            <section className="members-section">
              <h3>Pending invites ({invites.length})</h3>
              {invites.length === 0 ? (
                <p className="muted small">No pending invites.</p>
              ) : (
                <table className="members-table">
                  <thead>
                    <tr>
                      <th>Email</th>
                      <th>Role</th>
                      <th>Expires</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {invites.map((inv) => {
                      const url = resolveInviteUrl(inv.link, inv.invitePath);
                      return (
                        <tr key={inv.id}>
                          <td>
                            {inv.email}
                            {inv.name && <span className="muted small"> ({inv.name})</span>}
                          </td>
                          <td>
                            {inv.kind === 'account' ? (
                              <span className="role-chip">Own workspace</span>
                            ) : (
                              inv.role[0].toUpperCase() + inv.role.slice(1)
                            )}
                          </td>
                          <td className="muted small">
                            {inv.status === 'declined' ? 'Declined' : formatDate(inv.expiresAt)}
                          </td>
                          <td className="members-actions-cell">
                            {inv.status === 'declined' ? null : url ? (
                              <button
                                type="button"
                                className="btn-ghost-sm"
                                onClick={() => copyText(inv.id, url)}
                              >
                                {copiedId === inv.id ? 'Copied' : 'Copy link'}
                              </button>
                            ) : (
                              <span className="muted small">Emailed</span>
                            )}
                            {inv.status !== 'declined' && (
                              <button
                                type="button"
                                className="btn-ghost-sm"
                                disabled={busyId === inv.id}
                                onClick={() => handleResendInvite(inv.id)}
                              >
                                Resend
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-danger-sm"
                              disabled={busyId === inv.id}
                              onClick={() => handleRevokeInvite(inv.id)}
                            >
                              Revoke
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </section>
          )}

          {canManage && guests !== null && (
            <section className="members-section">
              <h3>Guests ({guests.length})</h3>
              <p className="muted small">People outside this workspace who can open only the pages shared with them.</p>
              {guests.length === 0 ? (
                <p className="muted small">No guests.</p>
              ) : (
                <table className="members-table">
                  <thead>
                    <tr>
                      <th>Guest</th>
                      <th>Pages</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {guests.map((g) => (
                      <tr key={g.userId}>
                        <td>
                          {g.name}
                          <span className="muted small"> ({g.email})</span>
                        </td>
                        <td>
                          {g.pages.map((p) => (
                            <div key={p.id}>
                              {p.title || 'Untitled'}
                              <span className="muted small"> ({guestRoleLabel(p.role)})</span>
                            </div>
                          ))}
                        </td>
                        <td className="members-actions-cell">
                          {confirmRemoveGuestId === g.userId ? (
                            <span className="inline-confirm">
                              <button
                                type="button"
                                className="btn-danger-sm"
                                disabled={busyId === g.userId}
                                onClick={() => handleRemoveGuest(g.userId)}
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                className="btn-ghost-sm"
                                onClick={() => setConfirmRemoveGuestId(null)}
                              >
                                Cancel
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn-ghost-sm"
                              onClick={() => setConfirmRemoveGuestId(g.userId)}
                            >
                              Remove
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          )}
        </div>

        <div className="modal-footer">
          {!isSoleOwner ? (
            confirmLeave ? (
              <span className="inline-confirm">
                <span className="muted small">Leave this workspace?</span>
                <button
                  type="button"
                  className="btn-danger-sm"
                  disabled={busyId === 'leave'}
                  onClick={handleLeave}
                >
                  Confirm leave
                </button>
                <button
                  type="button"
                  className="btn-ghost-sm"
                  onClick={() => setConfirmLeave(false)}
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="btn-ghost-sm"
                onClick={() => setConfirmLeave(true)}
              >
                Leave workspace
              </button>
            )
          ) : (
            <span className="muted small">Assign another owner before leaving this workspace.</span>
          )}
          <button type="button" className="btn-secondary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
