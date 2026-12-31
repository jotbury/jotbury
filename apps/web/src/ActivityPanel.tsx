import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type AuditItem,
  type WorkspaceMemberItem,
  type WorkspaceRole,
} from './api.ts';
import { ActivityIcon, CloseIcon, DownloadIcon } from './icons.tsx';

export interface AuditRowLike {
  action: string;
  actorUserId?: string | null;
  actorName?: string | null;
  actorKind?: string;
  targetType?: string | null;
  targetId?: string | null;
  meta?: Record<string, unknown> | null;
}

const ACTION_GROUPS: Array<{ label: string; options: Array<{ value: string; label: string }> }> = [
  {
    label: 'Pages',
    options: [
      { value: 'page.create', label: 'Page created' },
      { value: 'page.update', label: 'Page updated' },
      { value: 'page.move', label: 'Page moved' },
      { value: 'page.content_update', label: 'Page content edited' },
      { value: 'page.move_space', label: 'Page space changed' },
      { value: 'page.delete', label: 'Page moved to trash' },
      { value: 'page.restore', label: 'Page restored' },
      { value: 'page.delete_permanent', label: 'Page permanently deleted' },
      { value: 'version.restore', label: 'Version restored' },
    ],
  },
  {
    label: 'Sharing',
    options: [
      { value: 'share.create', label: 'Share link created' },
      { value: 'share.permission_change', label: 'Share permission changed' },
      { value: 'share.revoke', label: 'Share link revoked' },
    ],
  },
  {
    label: 'Members & invites',
    options: [
      { value: 'invite.create', label: 'Invite created' },
      { value: 'invite.resend', label: 'Invite resent' },
      { value: 'invite.revoke', label: 'Invite revoked' },
      { value: 'invite.accept', label: 'Invite accepted' },
      { value: 'member.add', label: 'Member joined' },
      { value: 'member.role.change', label: 'Member role changed' },
      { value: 'member.remove', label: 'Member removed' },
      { value: 'member.leave', label: 'Member left' },
    ],
  },
  {
    label: 'Teamspaces',
    options: [
      { value: 'teamspace.create', label: 'Teamspace created' },
      { value: 'teamspace.update', label: 'Teamspace updated' },
      { value: 'teamspace.delete', label: 'Teamspace deleted' },
      { value: 'teamspace.member_change', label: 'Teamspace members changed' },
    ],
  },
  {
    label: 'Images & workspace',
    options: [
      { value: 'image.upload', label: 'Image uploaded' },
      { value: 'image.delete', label: 'Image deleted' },
      { value: 'workspace.update', label: 'Workspace updated' },
    ],
  },
  {
    label: 'API tokens',
    options: [
      { value: 'token.create', label: 'API token created' },
      { value: 'token.revoke', label: 'API token revoked' },
    ],
  },
];

function resolveActorLabel(row: AuditRowLike, actorNameOverride?: string | null): string {
  const name = actorNameOverride ?? row.actorName;
  if (typeof name === 'string' && name.trim().length > 0) return name.trim();
  if (row.actorKind === 'connection' || row.actorKind === 'token') return 'Integration';
  if (row.actorKind === 'system') return 'System';
  return 'A member';
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function asStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
}

/**
 * Pure formatter turning an audit row into a human-readable sentence.
 * Uses only actor label, action, target type, and non-sensitive metadata fields.
 */
export function describeAudit(row: AuditRowLike, actorName?: string | null): string {
  const actor = resolveActorLabel(row, actorName);
  const meta = row.meta ?? {};

  switch (row.action) {
    case 'page.create': {
      const visibility = asString(meta.visibility);
      if (visibility === 'private') return `${actor} created a private page`;
      if (visibility === 'teamspace') return `${actor} created a page in a teamspace`;
      return `${actor} created a page`;
    }
    case 'page.update': {
      const fields = asStringList(meta.fields);
      if (fields.length > 0) return `${actor} updated page ${fields.join(' and ')}`;
      return `${actor} updated a page`;
    }
    case 'page.move':
      return `${actor} moved a page`;
    case 'page.delete':
    case 'page.trash': {
      const count = asNumber(meta.trashedCount);
      if (count && count > 1) return `${actor} moved ${count} pages to trash`;
      return `${actor} moved a page to trash`;
    }
    case 'page.restore': {
      const count = asNumber(meta.restoredCount);
      if (count && count > 1) return `${actor} restored ${count} pages from trash`;
      return `${actor} restored a page from trash`;
    }
    case 'page.delete_permanent': {
      const count = asNumber(meta.deletedCount);
      if (count && count > 1) return `${actor} permanently deleted ${count} pages`;
      return `${actor} permanently deleted a page`;
    }
    case 'page.content_update':
      return `${actor} edited page content`;
    case 'page.move_space': {
      const toVisibility = asString(meta.toVisibility);
      if (toVisibility) return `${actor} moved a page to ${toVisibility}`;
      return `${actor} moved a page to another space`;
    }
    case 'version.restore':
      return meta.asCopy === true
        ? `${actor} restored a page version as a copy`
        : `${actor} restored a page version`;
    case 'image.upload':
      return `${actor} uploaded an image`;
    case 'image.delete':
      return `${actor} deleted an image`;
    case 'share.create': {
      const perm = asString(meta.permission);
      return perm
        ? `${actor} enabled a public share link (${perm})`
        : `${actor} enabled a public share link`;
    }
    case 'share.permission_change': {
      const toPerm = asString(meta.toPermission);
      return toPerm
        ? `${actor} changed share link permission to ${toPerm}`
        : `${actor} changed share link permission`;
    }
    case 'share.revoke':
      return `${actor} revoked a public share link`;
    case 'invite.create': {
      const role = asString(meta.role);
      const domain = asString(meta.emailDomain);
      if (role && domain) return `${actor} invited a ${role} (${domain})`;
      if (role) return `${actor} invited a ${role}`;
      return `${actor} created an invite`;
    }
    case 'invite.revoke': {
      const domain = asString(meta.emailDomain);
      return domain ? `${actor} revoked an invite (${domain})` : `${actor} revoked an invite`;
    }
    case 'invite.resend': {
      const domain = asString(meta.emailDomain);
      return domain ? `${actor} resent an invite (${domain})` : `${actor} resent an invite`;
    }
    case 'invite.accept':
      return `${actor} accepted a workspace invite`;
    case 'member.add':
      return `${actor} joined the workspace`;
    case 'member.role.change':
    case 'member.role_change': {
      const toRole = asString(meta.toRole);
      return toRole
        ? `${actor} changed a member's role to ${toRole}`
        : `${actor} changed a member's role`;
    }
    case 'member.remove':
      return `${actor} removed a member from the workspace`;
    case 'member.leave':
      return `${actor} left the workspace`;
    case 'teamspace.create':
      return `${actor} created a teamspace`;
    case 'teamspace.update': {
      const fields = asStringList(meta.fields);
      if (fields.length > 0) return `${actor} updated teamspace ${fields.join(' and ')}`;
      return `${actor} updated a teamspace`;
    }
    case 'teamspace.delete':
      return `${actor} deleted a teamspace`;
    case 'teamspace.member_change': {
      const op = asString(meta.op);
      if (op === 'remove') return `${actor} removed a teamspace member`;
      return `${actor} updated teamspace membership`;
    }
    case 'workspace.update':
      return `${actor} updated workspace settings`;
    case 'token.create':
      return `${actor} created an API token`;
    case 'token.revoke':
      return `${actor} revoked an API token`;
    default: {
      const target = row.targetType ? ` on ${row.targetType}` : '';
      return `${actor} performed ${row.action}${target}`;
    }
  }
}

function avatarBucket(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash % 6;
}

function avatarInitial(label: string): string {
  const trimmed = label.trim();
  return trimmed ? trimmed[0].toUpperCase() : '?';
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function toFromIso(dateStr: string): string | undefined {
  if (!dateStr) return undefined;
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function toEndIso(dateStr: string): string | undefined {
  if (!dateStr) return undefined;
  const d = new Date(`${dateStr}T23:59:59.999Z`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export interface ActivityPanelProps {
  workspaceId: string;
  workspaceName: string;
  myRole: WorkspaceRole;
  onClose: () => void;
}

export function ActivityPanel({ workspaceId, workspaceName, myRole, onClose }: ActivityPanelProps) {
  const isOwner = myRole === 'owner';

  const [members, setMembers] = useState<WorkspaceMemberItem[]>([]);
  const [items, setItems] = useState<AuditItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [actorFilter, setActorFilter] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  useEffect(() => {
    api
      .listMembers(workspaceId)
      .then(setMembers)
      .catch(() => setMembers([]));
  }, [workspaceId]);

  const loadFirstPage = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listAudit(workspaceId, {
        limit: 50,
        actor: actorFilter || undefined,
        action: actionFilter || undefined,
        from: toFromIso(fromDate),
        to: toEndIso(toDate),
      });
      setItems(res.items);
      setNextCursor(res.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load workspace activity.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, actorFilter, actionFilter, fromDate, toDate]);

  useEffect(() => {
    void loadFirstPage();
  }, [loadFirstPage]);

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

  async function handleLoadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api.listAudit(workspaceId, {
        limit: 50,
        cursor: nextCursor,
        actor: actorFilter || undefined,
        action: actionFilter || undefined,
        from: toFromIso(fromDate),
        to: toEndIso(toDate),
      });
      setItems((prev) => [...prev, ...res.items]);
      setNextCursor(res.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load more activity.');
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleExportCsv() {
    if (exporting) return;
    setExporting(true);
    setError(null);
    try {
      const blob = await api.exportAuditCsv(workspaceId, {
        actor: actorFilter || undefined,
        action: actionFilter || undefined,
        from: toFromIso(fromDate),
        to: toEndIso(toDate),
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `jotbury-activity-${workspaceId.slice(0, 8)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not export CSV.');
    } finally {
      setExporting(false);
    }
  }

  const memberNameById = new Map(members.map((m) => [m.userId, m.user.name]));
  const hasActiveFilters = Boolean(actorFilter || actionFilter || fromDate || toDate);

  return (
    <div
      className="activity-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="activity-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="activity-dialog-title"
      >
        <div className="activity-header">
          <div>
            <h2 id="activity-dialog-title" className="activity-title">
              <ActivityIcon size={18} />
              <span>Workspace activity</span>
            </h2>
            <p className="activity-subtitle">
              Audit log for {workspaceName}.
            </p>
          </div>
          <div className="activity-header-actions">
            <button
              type="button"
              className="activity-export-btn"
              onClick={() => void handleExportCsv()}
              disabled={exporting}
            >
              <DownloadIcon size={15} />
              <span>{exporting ? 'Exporting…' : 'Export CSV'}</span>
            </button>
            <button
              type="button"
              className="activity-close-btn"
              onClick={onClose}
              aria-label="Close activity panel"
            >
              <CloseIcon size={16} />
            </button>
          </div>
        </div>

        <div className="activity-filters" role="region" aria-label="Filter activity">
          <label className="activity-filter-field">
            <span className="activity-filter-label">Actor</span>
            <select
              className="activity-select"
              value={actorFilter}
              onChange={(e) => setActorFilter(e.target.value)}
            >
              <option value="">All actors</option>
              {members.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.user.name}
                </option>
              ))}
            </select>
          </label>

          <label className="activity-filter-field">
            <span className="activity-filter-label">Action</span>
            <select
              className="activity-select"
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value)}
            >
              <option value="">All actions</option>
              {ACTION_GROUPS.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>

          <label className="activity-filter-field">
            <span className="activity-filter-label">From</span>
            <input
              type="date"
              className="activity-date-input"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
            />
          </label>

          <label className="activity-filter-field">
            <span className="activity-filter-label">To</span>
            <input
              type="date"
              className="activity-date-input"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
            />
          </label>

          {hasActiveFilters && (
            <button
              type="button"
              className="activity-clear-btn"
              onClick={() => {
                setActorFilter('');
                setActionFilter('');
                setFromDate('');
                setToDate('');
              }}
            >
              Clear filters
            </button>
          )}
        </div>

        <div className="activity-body">
          {error && (
            <div className="activity-error" role="alert">
              {error}
            </div>
          )}

          {loading ? (
            <p className="activity-empty">Loading activity…</p>
          ) : items.length === 0 ? (
            <p className="activity-empty">No activity matches the selected filters.</p>
          ) : (
            <ul className="activity-list">
              {items.map((row) => {
                const resolvedName =
                  row.actorName ??
                  (row.actorUserId ? memberNameById.get(row.actorUserId) ?? null : null);
                const actorLabel = resolveActorLabel(row, resolvedName);
                const seed = row.actorUserId ?? actorLabel;
                const sentence = describeAudit(row, resolvedName);
                return (
                  <li key={row.id} className="activity-row">
                    <span
                      className={`activity-avatar history-avatar-${avatarBucket(seed)}`}
                      aria-hidden="true"
                    >
                      {avatarInitial(actorLabel)}
                    </span>
                    <div className="activity-row-main">
                      <div className="activity-row-sentence">{sentence}</div>
                      <div className="activity-row-meta">
                        <time dateTime={row.createdAt} title={row.createdAt}>
                          {formatTimestamp(row.createdAt)}
                        </time>
                        <span className="activity-action-code">{row.action}</span>
                        {isOwner && row.ip && (
                          <span className="activity-ip" title="Client IP address">
                            {row.ip}
                          </span>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {!loading && nextCursor && (
            <div className="activity-more-wrap">
              <button
                type="button"
                className="activity-more-btn"
                onClick={() => void handleLoadMore()}
                disabled={loadingMore}
              >
                {loadingMore ? 'Loading…' : 'Load more'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
